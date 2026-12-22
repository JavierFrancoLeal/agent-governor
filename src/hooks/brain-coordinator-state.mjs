// Shared locked atomic state helper for Provider-Agnostic Dual-Brain hooks v3.1 (canonical state/<convId>.json).
// Uses atomic mkdir spin-lock to eliminate concurrent PostToolUse read-modify-write races.
// Supports both DSH and Codex as verified cross-family second brains while preserving legacy DSH fields.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const STATE_DIR = path.resolve(process.env.AGENT_GOVERNOR_STATE_DIR || path.join(os.homedir(), '.agent-governor', 'state'));
export const POLICY_PATH = path.join(os.homedir(), '.agent-governor', 'policy.json');
export const BRAIN_DIR = path.resolve(process.env.AGENT_GOVERNOR_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
export const VALID_PROVIDERS = new Set(['dsh', 'codex', 'mistral-vibe', 'minimax']);
export const YIELD_ORIGINS = new Set(['dsh', 'codex', 'mistral-vibe', 'minimax', 'swarm-worker', 'brain-coordinator']);

export function shouldYieldForAuditor(env = process.env) {
  const origin = String(env?.DUAL_BRAIN_ORIGIN || '').trim().toLowerCase();
  if (YIELD_ORIGINS.has(origin)) return true;
  const depth = Number(env?.BRAIN_AUDITOR_DEPTH || 0);
  return Number.isFinite(depth) && depth >= 1;
}

export function statePathFor(convId) {
  const safeId = String(convId).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(STATE_DIR, `${safeId}.json`);
}

export function defaultProviderState() {
  return {
    lastStep: 0,
    lastProStep: 0,
    lastTier: '',
    lastDetail: '',
    failedCount: 0,
  };
}

export function defaultState() {
  return {
    lastMutationStep: 0,
    lastProMutationStep: 0,
    lastMutationSummary: '',
    lastMutationRoot: '',
    // Canonical provider-agnostic audit state (v3.1)
    lastSecondBrainStep: 0,
    lastSecondBrainProStep: 0,
    lastSecondBrainProvider: '',
    lastSecondBrainTier: '',
    lastSecondBrainDetail: '',
    lastProAuditRevision: '',
    lastProAuditRoot: '',
    secondBrainFailedCount: 0,
    byProvider: {
      dsh: defaultProviderState(),
      codex: defaultProviderState(),
      'mistral-vibe': defaultProviderState(),
      minimax: defaultProviderState(),
    },
    pendingBackgroundAudits: [],
    // Legacy DSH mirrors preserved for backward compatibility with existing tests & telemetry
    lastDshStep: 0,
    lastDshProStep: 0,
    lastDshOverlay: '',
    dshFailedCount: 0,
    // Casebook auto-trigger state (v3.2): arms on fix commits or audit-rework until ENGINEERING_POSTMORTEMS.md is updated
    lastFixIncidentStep: 0,
    lastFixIncidentSummary: '',
    lastCasebookTouchStep: 0,
    casebookPromptedStep: 0,
    hygienePromptedAtBytes: 0,
    bypassRequested: false,
    metrics: {
      codeMutations: 0,
      docMutations: 0,
      proAudits: 0,
      flashAudits: 0,
      dshAudits: 0,
      codexAudits: 0,
      mistralVibeAudits: 0,
      minimaxAudits: 0,
      overprovisionedProAudits: 0,
      postAuditReworks: 0,
      overprovisionedStreak: 0,
      reworkStreak: 0,
    },
  };
}

export function normalizeState(parsed) {
  const base = defaultState();
  if (!parsed || typeof parsed !== 'object') return base;
  const merged = { ...base, ...parsed };
  merged.metrics = { ...base.metrics, ...(parsed.metrics || {}) };
  const bp = parsed.byProvider && typeof parsed.byProvider === 'object' ? parsed.byProvider : {};
  merged.byProvider = Object.fromEntries(
    Object.entries({ ...base.byProvider, ...bp }).map(([id, entry]) => [id, { ...defaultProviderState(), ...entry }]),
  );
  merged.pendingBackgroundAudits = Array.isArray(parsed.pendingBackgroundAudits)
    ? parsed.pendingBackgroundAudits.filter(e => e && typeof e === 'object' && typeof e.taskId === 'string').slice(-20)
    : [];
  // Backfill legacy DSH-only state files into canonical provider-agnostic fields
  if (Number(merged.lastDshStep || 0) > Number(merged.byProvider.dsh.lastStep || 0)) {
    merged.byProvider.dsh.lastStep = Number(merged.lastDshStep || 0);
  }
  if (Number(merged.lastDshProStep || 0) > Number(merged.byProvider.dsh.lastProStep || 0)) {
    merged.byProvider.dsh.lastProStep = Number(merged.lastDshProStep || 0);
  }
  if (Number(merged.dshFailedCount || 0) > Number(merged.byProvider.dsh.failedCount || 0)) {
    merged.byProvider.dsh.failedCount = Number(merged.dshFailedCount || 0);
  }
  // Only backfill secondBrainFailedCount from legacy dshFailedCount when v3 field was absent
  if (parsed.secondBrainFailedCount === undefined) {
    merged.secondBrainFailedCount = Number(merged.dshFailedCount || 0);
  }
  const providerEntries = Object.values(merged.byProvider);
  merged.lastSecondBrainStep = Math.max(
    Number(merged.lastSecondBrainStep || 0),
    Number(merged.lastDshStep || 0),
    ...providerEntries.map(p => Number(p?.lastStep || 0)),
  );
  merged.lastSecondBrainProStep = Math.max(
    Number(merged.lastSecondBrainProStep || 0),
    Number(merged.lastDshProStep || 0),
    ...providerEntries.map(p => Number(p?.lastProStep || 0)),
  );
  return merged;
}

function readConfig(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Use built-in three-brain defaults when the policy is unavailable.
  }
  return null;
}

export function readActivePairConfig() {
  const policy = readConfig(POLICY_PATH) || {};
  const ids = policy?.activeAdapters ?? ['antigravity', 'codex', 'dsh'];
  const activeBrains = [...new Set(Array.isArray(ids) ? ids : [])].filter(id =>
    typeof id === 'string' && /^[a-z][a-z0-9._-]*$/i.test(id) && !Object.hasOwn(Object.prototype, id)
    && policy?.adapters?.[id]?.enabled !== false);
  const primaryBrain = String(policy.primaryBrain || policy.roles?.executor || 'antigravity').trim().toLowerCase();
  const verifiers = activeBrains.filter(id => id !== primaryBrain);
  const valid = new Set([...VALID_PROVIDERS, ...verifiers]);
  const provider = value => {
    const id = String(value || '').trim().toLowerCase();
    return valid.has(id) ? id : '';
  };
  const globalStrict = policy.strictProvider === true || Boolean(provider(policy.strictProvider));
  const secondBrain = provider(policy.strictProvider) || provider(policy.secondBrain)
    || provider(policy.roles?.auditor) || verifiers[0] || 'codex';
  const cfg = {
    activePair: String(policy.activePair || '').trim() || `${primaryBrain}+${secondBrain}`,
    secondBrain,
    strictProvider: Boolean(globalStrict),
    juryThirdBrain: provider(policy.juryThirdBrain) || verifiers.find(id => id !== secondBrain) || 'codex',
  };

  // A pin adds a required participant without reducing the minimum.
  const envStrict = String(process.env.DUAL_BRAIN_STRICT_PROVIDER || '').trim().toLowerCase();
  const envSecond = String(process.env.DUAL_BRAIN_SECOND_BRAIN || '').trim().toLowerCase();
  if (valid.has(envSecond) && !globalStrict) {
    cfg.secondBrain = envSecond;
    cfg.activePair = `${primaryBrain}+${envSecond}`;
  }
  if (valid.has(envStrict)) {
    cfg.secondBrain = envStrict;
    cfg.strictProvider = true;
    cfg.activePair = `${primaryBrain}+${envStrict}`;
  }
  cfg.primaryBrain = primaryBrain;
  cfg.activeBrains = activeBrains;
  cfg.verifiers = verifiers;
  cfg.auditor = provider(policy.roles?.auditor) || 'codex';
  cfg.council = policy.council || {};
  const defaults = {
    antigravity: 'google',
    codex: 'openai',
    dsh: 'deepseek',
    claude: 'anthropic',
    'mistral-vibe': 'mistral',
    minimax: 'minimax',
  };
  cfg.families = Object.fromEntries(['antigravity', primaryBrain, ...verifiers].map(id =>
    [id, String(policy.adapters?.[id]?.family ?? defaults[id] ?? '').trim().toLowerCase()]));
  const minimum = policy.quorum?.minIndependentVerifiers;
  cfg.minIndependentVerifiers = Number.isSafeInteger(minimum) ? Math.max(1, minimum) : 2;
  return cfg;
}

// Re-evaluate policy and each individual snapshot. Pre-migration records lack
// provenance and must be refreshed before they can authorize an operation.
export function getEffectiveAuditView(state, cfg, target, since) {
  const strictProvider = cfg.strictProvider ? cfg.secondBrain : '';
  const writerFamily = cfg.families[cfg.primaryBrain] || cfg.families.antigravity || 'google';
  const verified = new Set();
  let pinned = !strictProvider;
  let lastAuditStep = 0;
  let lastProAuditStep = 0;
  for (const id of cfg.verifiers) {
    const family = cfg.families[id];
    const vote = state.byProvider?.[id];
    if (!family || family === writerFamily || !target || !vote) continue;
    if (vote.lastRoot === target.root && vote.lastFamily === family && (!strictProvider || id === strictProvider)) {
      lastAuditStep = Math.max(lastAuditStep, vote.lastStep || 0);
    }
    if (vote.lastProAuditRoot !== target.root || vote.lastProAuditRevision !== target.rev ||
        vote.family !== family || !(vote.lastProStep > since)) continue;
    verified.add(family);
    if (id === strictProvider) pinned = true;
    lastProAuditStep = Math.max(lastProAuditStep, vote.lastProStep);
  }
  return { strictProvider, lastAuditStep, lastProAuditStep, count: verified.size,
    satisfied: pinned && verified.size >= cfg.minIndependentVerifiers };
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function acquireLock(lockDir, timeoutMs = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > 5000) {
            fs.rmdirSync(lockDir);
            continue;
          }
        } catch {
          // Lock vanished between stat and rmdir
        }
        sleepSync(8);
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseLock(lockDir) {
  try {
    fs.rmdirSync(lockDir);
  } catch {
    // ignore
  }
}

export function readStateStrict(convId) {
  const file = statePathFor(convId);
  if (!fs.existsSync(file)) return { exists: false, corrupt: false, state: defaultState() };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { exists: true, corrupt: true, state: defaultState() };
    }
    return { exists: true, corrupt: false, state: normalizeState(parsed) };
  } catch {
    return { exists: true, corrupt: true, state: defaultState() };
  }
}

export function updateStateLocked(convId, mutatorFn) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = statePathFor(convId);
  const lockDir = `${file}.lock`;
  const locked = acquireLock(lockDir, 1000);
  if (!locked) {
    return { state: readStateStrict(convId).state, result: false, lockTimedOut: true };
  }
  try {
    let state = defaultState();
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = normalizeState(parsed);
        }
      } catch {
        // Reinitialize corrupt file on next locked write
      }
    }
    const result = mutatorFn(state);
    if (result !== false) {
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    }
    return { state, result };
  } finally {
    if (locked) releaseLock(lockDir);
  }
}

const BG_TASK_BANNER_RE = /^Tool is running as a background task with task id:/m;
const BG_TASK_ID_RE = /^Tool is running as a background task with task id:\s*([^\s\r\n]+)/m;
const BG_TASK_LOG_RE = /^Task logs are available at:\s*file:\/\/([^\r\n]+)/m;
const MAX_PENDING_BG_AUDITS = 20;
const PENDING_BG_TTL_MS = 60 * 60 * 1000;

function safeConvSubdir(convId, ...parts) {
  const safeId = String(convId || '').trim();
  if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..')) return '';
  const root = path.resolve(BRAIN_DIR, safeId);
  if (!root.startsWith(BRAIN_DIR + path.sep)) return '';
  return path.resolve(root, ...parts);
}

function validateTaskLogPath(convId, rawLogPath, expectedTaskNum = '') {
  const tasksDir = safeConvSubdir(convId, '.system_generated', 'tasks');
  if (!tasksDir || !rawLogPath) return '';
  if (expectedTaskNum && !/^task-\d+$/.test(expectedTaskNum)) return '';
  try {
    const resolved = path.resolve(decodeURIComponent(rawLogPath.trim()));
    if (!resolved.startsWith(tasksDir + path.sep)) return '';
    if (expectedTaskNum && path.basename(resolved) !== `${expectedTaskNum}.log`) return '';
    if (fs.existsSync(resolved)) {
      const lst = fs.lstatSync(resolved);
      if (!lst.isFile() || lst.isSymbolicLink()) return '';
      const realTasksDir = fs.realpathSync(tasksDir);
      const realResolved = fs.realpathSync(resolved);
      if (!realResolved.startsWith(realTasksDir + path.sep)) return '';
    }
    return resolved;
  } catch {
    return '';
  }
}

export function isBackgroundTaskOutput(outputText) {
  return BG_TASK_BANNER_RE.test(String(outputText || ''));
}

export function extractBackgroundTaskRef(convId, outputText) {
  const text = String(outputText || '');
  const idMatch = BG_TASK_ID_RE.exec(text);
  if (!idMatch) return null;
  const taskId = idMatch[1].trim();
  if (!taskId.startsWith(`${convId}/task-`) || !/^[A-Za-z0-9._-]+\/task-\d+$/.test(taskId)) {
    return null;
  }
  const logMatch = BG_TASK_LOG_RE.exec(text);
  const taskNum = taskId.slice(taskId.lastIndexOf('/') + 1);
  const fallbackLog = safeConvSubdir(convId, '.system_generated', 'tasks', `${taskNum}.log`);
  const logPath = validateTaskLogPath(convId, logMatch ? logMatch[1] : '', taskNum) || fallbackLog;
  const transcriptPath = safeConvSubdir(convId, '.system_generated', 'logs', 'transcript.jsonl');
  let transcriptOffset = 0;
  if (transcriptPath) {
    try {
      transcriptOffset = fs.statSync(transcriptPath).size;
    } catch {
      transcriptOffset = 0;
    }
  }
  return { taskId, logPath, transcriptOffset };
}

function readFileTailFromOffset(filePath, offset) {
  let fd = -1;
  try {
    const st = fs.statSync(filePath);
    const start = Math.max(0, Math.min(Number(offset || 0), st.size));
    const len = st.size - start;
    if (len <= 0) return '';
    // Cap single read to 4 MB for safety
    const cappedStart = len > 4 * 1024 * 1024 ? st.size - 4 * 1024 * 1024 : start;
    const readLen = st.size - cappedStart;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, readLen, cappedStart);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function inspectTranscriptForTask(convId, taskId, logPath, fromOffset = 0) {
  const logsDir = safeConvSubdir(convId, '.system_generated', 'logs');
  const transcriptPath = safeConvSubdir(convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!logsDir || !transcriptPath || !fs.existsSync(transcriptPath)) return { done: false };
  try {
    const lst = fs.lstatSync(transcriptPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return { done: false };
    if (!fs.realpathSync(transcriptPath).startsWith(fs.realpathSync(logsDir) + path.sep)) return { done: false };
  } catch {
    return { done: false };
  }
  const chunk = readFileTailFromOffset(transcriptPath, Math.max(0, Number(fromOffset || 0)));
  if (!chunk || !chunk.includes(taskId)) return { done: false };

  const lines = chunk.split('\n');
  const senderNeedle = `sender=${taskId}`;
  const finishedNeedle = `Task id "${taskId}" finished with result:`;
  const canceledNeedle = `Task id "${taskId}" was canceled with result:`;
  const taskNum = taskId.slice(taskId.lastIndexOf('/') + 1);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes(taskId)) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type !== 'SYSTEM_MESSAGE' || obj?.source !== 'SYSTEM') continue;
    const content = String(obj.content || '');
    if (!content.includes(senderNeedle)) continue;

    if (content.includes(canceledNeedle)) {
      return { done: true, ok: false, canceled: true, outputText: '' };
    }
    if (content.includes(finishedNeedle)) {
      const afterMarker = content.slice(content.indexOf(finishedNeedle) + finishedNeedle.length);
      let exitMatch = /Command exited with code (\d+)\./.exec(afterMarker);
      let stepOutputText = '';
      if (!exitMatch) {
        // When Antigravity truncates long background task results in transcript.jsonl,
        // the exit banner and full output live in .system_generated/steps/<stepNum>/output.txt.
        const stepRef = /\/\.system_generated\/steps\/(\d+)\/output\.txt\b/.exec(afterMarker);
        const stepNum = stepRef ? stepRef[1] : String(taskNum || '').replace(/^task-/, '');
        if (/^\d+$/.test(stepNum)) {
          const stepsDir = safeConvSubdir(convId, '.system_generated', 'steps');
          const stepOut = safeConvSubdir(convId, '.system_generated', 'steps', stepNum, 'output.txt');
          if (stepsDir && stepOut && fs.existsSync(stepOut)) {
            try {
              const st = fs.lstatSync(stepOut);
              if (st.isFile() && !st.isSymbolicLink() && fs.realpathSync(stepOut).startsWith(fs.realpathSync(stepsDir) + path.sep)) {
                stepOutputText = fs.readFileSync(stepOut, 'utf8');
                exitMatch = /Command exited with code (\d+)\./.exec(stepOutputText);
              }
            } catch {
              stepOutputText = '';
            }
          }
        }
      }
      if (!exitMatch || exitMatch[1] !== '0') {
        return {
          done: true,
          ok: false,
          exitCode: exitMatch ? Number(exitMatch[1]) : -1,
          outputText: (stepOutputText || afterMarker).trim(),
        };
      }
      let fullOutput = '';
      const validLog = validateTaskLogPath(convId, logPath, taskNum);
      if (validLog && fs.existsSync(validLog)) {
        try {
          fullOutput = fs.readFileSync(validLog, 'utf8');
        } catch {
          fullOutput = '';
        }
      }
      if (!fullOutput.trim() && stepOutputText.trim()) {
        fullOutput = stepOutputText;
      }
      if (!fullOutput.trim()) {
        const outIdx = afterMarker.indexOf('Command output:\n');
        fullOutput = outIdx >= 0 ? afterMarker.slice(outIdx + 'Command output:\n'.length) : '';
        const logFooterIdx = fullOutput.lastIndexOf('\nLog: file://');
        if (logFooterIdx >= 0) fullOutput = fullOutput.slice(0, logFooterIdx);
      }
      return { done: true, ok: true, exitCode: 0, outputText: fullOutput };
    }
  }
  return { done: false };
}

function extractCodexBannerModelFromText(text) {
  if (!text) return '';
  const headerOnly = String(text).split(/^\s*user\s*$/m)[0] || '';
  const m = /^\s*model:\s*([A-Za-z0-9._-]+)\s*$/m.exec(headerOnly);
  return m ? m[1].trim() : '';
}

function evaluateCouncilOutput(councilMeta, output, policy) {
  let results;
  let verdictText = String(output || '').trim();
  let blocked = false;
  let failed = false;
  if (verdictText.startsWith('{')) {
    let envelope;
    try { envelope = JSON.parse(verdictText); } catch { return { ok: false, blocked: false, audits: [] }; }
    failed = Boolean(envelope.error) || envelope.status === 'STRATUM_0_ONLY';
    if (Array.isArray(envelope.results)) {
      results = envelope.results;
      failed ||= results.some(r => !r || r.error || r.status === 'failed');
      blocked = envelope.deviationMatrix?.verdictCounts?.BLOCK > 0;
      verdictText = [envelope.verdict, ...results.map(r => JSON.stringify(r?.output ?? r?.verdict))].join('\n');
    }
  }
  blocked ||= /\b(?:BLOCK|REJECT|FAIL|REQUEST_CHANGES)\b/i.test(verdictText);
  if (blocked) return { ok: true, blocked: true, audits: [] };
  if (failed || /\b(?:error|failed|STRATUM_0_ONLY)\b/i.test(verdictText)) return { ok: false, blocked: false, audits: [] };
  const requested = Array.isArray(councilMeta?.requestedMembers)
    ? councilMeta.requestedMembers
    : (policy.council?.defaultMembers || policy.verifiers);
  const audits = [];
  const proTierRe = /^(?:auto:)?(?:standard|frontier)$/i;
  for (const provider of policy.verifiers) {
    if (!requested.includes(provider)) continue;
    const matching = results?.filter(r => r.adapter === provider);
    if (matching?.length !== 1 || matching[0].status !== 'ok') continue;
    const result = matching[0];
    const memberOut = [result.verdict, result.output].filter(v => v !== undefined && v !== null && String(v).trim()).map(String).join('\n');
    if (!memberOut) continue;
    if (/\b(?:CONCERN|UNPARSED|NO\s+EVALUADO|SKIPPED)\b/i.test(memberOut)) continue;
    const requestedTier = councilMeta?.tierOverride ?? policy.council?.memberTiers?.[provider]
      ?? (provider === 'dsh' ? 'reflex' : 'standard');
    const tier = proTierRe.test(requestedTier) && proTierRe.test(result.tier ?? requestedTier) &&
      !/reflex|flash/i.test(String(result.model || '')) ? 'pro' : 'reflex';
    audits.push({ provider, tier: councilMeta?.forceReflex ? 'reflex' : tier, detail: 'council --symmetric' });
  }
  return { ok: true, blocked: false, audits };
}

export function applyAuditOutcome(state, policy, audit, outputInfo, ctx) {
  const { hasError = false, stepIdx = 0, snap = null, prevProMut = Number(state.lastProMutationStep || 0), prevProAudit = Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0)) } = ctx || {};
  if (!audit || !audit.provider || Object.hasOwn(Object.prototype, audit.provider)) return;
  if (!state.byProvider) {
    state.byProvider = {
      dsh: defaultProviderState(),
      codex: defaultProviderState(),
      'mistral-vibe': defaultProviderState(),
    };
  }

  const trimmedOut = String(outputInfo?.text || '').trim();
  let parsedJsonAudit = null;
  if (trimmedOut.startsWith('{')) {
    try {
      parsedJsonAudit = JSON.parse(trimmedOut);
    } catch {}
  }

  // Failover attribution guard (P0): when a trusted brain-coordinator audit JSON reports an
  // effective auditor different from the requested one (explicit failover OR an auditor that
  // already holds a vote in this cycle), attribute the vote to the effective auditor so failover
  // to the same family can NEVER fabricate a 2/2 independent quorum.
  if (audit.isBrainAudit && parsedJsonAudit && typeof parsedJsonAudit.auditor === 'string') {
    const reported = parsedJsonAudit.auditor.trim();
    if (
      reported &&
      reported !== audit.provider &&
      !Object.hasOwn(Object.prototype, reported) &&
      Array.isArray(policy?.verifiers) &&
      policy.verifiers.includes(reported)
    ) {
      const explicitFailover = Boolean(
        parsedJsonAudit.failover === true ||
        parsedJsonAudit.failoverFrom ||
        parsedJsonAudit.fallbackFrom,
      );
      const alreadyVoted = Number(state.byProvider[reported]?.lastProStep || 0) > prevProMut;
      if (explicitFailover || alreadyVoted) {
        audit = { ...audit, provider: reported };
      }
    }
  }

  const pState = state.byProvider[audit.provider] || defaultProviderState();
  state.byProvider[audit.provider] = pState;

  const auditTextForVerdict =
    parsedJsonAudit && typeof parsedJsonAudit.audit === 'string' ? parsedJsonAudit.audit.trim() : trimmedOut;
  const jsonRawVerdict =
    parsedJsonAudit && typeof parsedJsonAudit.verdict === 'string' ? parsedJsonAudit.verdict.trim().toUpperCase() : '';
  const jsonBlockingVerdict = /^(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)$/.test(jsonRawVerdict);
  const jsonRefusalVerdict = /^(?:NO\s+EVALUADO|UNPARSED|SKIPPED|INCOMPLETE|UNKNOWN|ERROR|N\/A|CONCERN)$/.test(jsonRawVerdict);
  const hasBlockingVerdict = Boolean(audit.blocked) ||
    jsonBlockingVerdict ||
    /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)\b/i.test(auditTextForVerdict);
  const hasRefusalVerdict =
    jsonRefusalVerdict ||
    /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:NO\s+EVALUADO|UNPARSED|SKIPPED|INCOMPLETE|UNKNOWN|ERROR|N\/A|CONCERN)\b/i.test(auditTextForVerdict);
  const isStructuredCouncilVote = audit.detail === 'council --symmetric';
  const jsonPositiveVerdict =
    Boolean(jsonRawVerdict) && /^(?:PASS|APPROVE|APPROVED|OK)$/.test(jsonRawVerdict);
  const hasPositiveVerdict =
    isStructuredCouncilVote ||
    jsonPositiveVerdict ||
    /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})(?:VERDICT:\s*(?:PASS|APPROVE|APPROVED|OK)\b|(?:PASS|APPROVE|APPROVED)\b\s*$)/i.test(auditTextForVerdict);
  const hasMissingOutput = !isStructuredCouncilVote && !outputInfo?.provided;
  const hasUnparsedOutput =
    Boolean(outputInfo?.provided) && !isStructuredCouncilVote && (hasRefusalVerdict || !hasPositiveVerdict);
  const hasExplicitEmptyOutput =
    (Boolean(outputInfo?.provided) && trimmedOut.length === 0) ||
    (parsedJsonAudit !== null && typeof parsedJsonAudit.audit === 'string' && parsedJsonAudit.audit.trim().length === 0);
  const hasStaleRevision = Boolean(
    snap &&
    parsedJsonAudit &&
    typeof parsedJsonAudit.revision === 'string' &&
    parsedJsonAudit.revision &&
    parsedJsonAudit.revision !== snap.rev,
  );

  if (hasError || hasBlockingVerdict || hasExplicitEmptyOutput || hasMissingOutput || hasStaleRevision || hasUnparsedOutput) {
    if (hasBlockingVerdict) {
      pState.failedCount = 0;
      state.secondBrainFailedCount = 0;
      if (audit.provider === 'dsh') state.dshFailedCount = 0;
    } else {
      pState.failedCount = (pState.failedCount || 0) + 1;
      state.secondBrainFailedCount = (state.secondBrainFailedCount || 0) + 1;
      if (audit.provider === 'dsh') {
        state.dshFailedCount = pState.failedCount;
      }
    }
    if (hasBlockingVerdict) {
      state.lastFixIncidentStep = Math.max(Number(state.lastFixIncidentStep || 0), stepIdx);
      state.lastFixIncidentSummary = `audit REJECT/BLOCK (${audit.provider}, step ${stepIdx})`;
    }
    const isStaleOutOfOrderFailure =
      stepIdx > 0 && stepIdx < Number(state.lastSecondBrainProStep || 0);
    if (!isStaleOutOfOrderFailure && (hasBlockingVerdict || (hasExplicitEmptyOutput && !hasError) || hasStaleRevision)) {
      state.lastProAuditRevision = '';
      state.lastSecondBrainProStep = 0;
      state.lastSecondBrainStep = 0;
      state.lastDshProStep = 0;
      state.lastDshStep = 0;
      if (state.byProvider && typeof state.byProvider === 'object') {
        for (const ps of Object.values(state.byProvider)) {
          if (ps && typeof ps === 'object') {
            ps.lastProStep = 0;
            ps.lastStep = 0;
          }
        }
      }
    }
    return;
  }

  if (!snap || !policy.verifiers.includes(audit.provider)) return;
  pState.failedCount = 0;
  state.secondBrainFailedCount = 0;
  // Never overwrite a newer audit root/revision with an older out-of-order completion.
  if (stepIdx >= Number(pState.lastStep || 0)) {
    pState.lastRoot = snap.root;
    pState.lastFamily = policy.families[audit.provider];
    pState.lastStep = stepIdx;
    pState.lastTier = audit.tier;
    pState.lastDetail = audit.detail;
  }

  if (stepIdx >= Number(state.lastSecondBrainStep || 0)) {
    state.lastSecondBrainStep = stepIdx;
    state.lastSecondBrainProvider = audit.provider;
    state.lastSecondBrainTier = audit.tier;
    state.lastSecondBrainDetail = audit.detail;
  }

  if (audit.provider === 'dsh') {
    state.lastDshStep = Math.max(Number(state.lastDshStep || 0), stepIdx);
    state.dshFailedCount = 0;
    state.lastDshOverlay = audit.overlay || '';
    state.metrics.dshAudits = (state.metrics.dshAudits || 0) + 1;
  } else if (audit.provider === 'codex') {
    state.metrics.codexAudits = (state.metrics.codexAudits || 0) + 1;
  } else if (audit.provider === 'mistral-vibe') {
    state.metrics.mistralVibeAudits = (state.metrics.mistralVibeAudits || 0) + 1;
  }

  if (audit.tier === 'pro') {
    const auditFamily = policy.families[audit.provider];
    const writerFamily = policy.families[policy.primaryBrain] || policy.families.antigravity || 'google';
    const verifiedBefore = new Set();
    for (const id of policy.verifiers) {
      const fam = policy.families[id];
      const vote = state.byProvider?.[id];
      if (!fam || fam === writerFamily || !vote) continue;
      if (
        vote.lastProAuditRoot === snap.root &&
        vote.lastProAuditRevision === snap.rev &&
        vote.family === fam &&
        Number(vote.lastProStep || 0) > prevProMut
      ) {
        verifiedBefore.add(fam);
      }
    }
    const addsRequiredFamily =
      prevProMut > 0 &&
      Boolean(auditFamily && auditFamily !== writerFamily) &&
      !verifiedBefore.has(auditFamily) &&
      verifiedBefore.size < policy.minIndependentVerifiers;
    if (!addsRequiredFamily && prevProMut <= prevProAudit) {
      state.metrics.overprovisionedProAudits += 1;
      state.metrics.overprovisionedStreak = (state.metrics.overprovisionedStreak || 0) + 1;
    } else {
      state.metrics.overprovisionedStreak = 0;
    }
    state.metrics.proAudits += 1;
    if (stepIdx >= Number(pState.lastProStep || 0)) {
      pState.family = policy.families[audit.provider];
      pState.lastProAuditRoot = snap.root;
      pState.lastProAuditRevision = snap.rev;
      pState.lastProStep = stepIdx;
    }
    if (stepIdx >= Number(state.lastSecondBrainProStep || 0)) {
      state.lastSecondBrainProStep = stepIdx;
      if (snap) {
        state.lastProAuditRoot = snap.root;
        state.lastProAuditRevision = snap.rev;
      }
    }
    if (audit.provider === 'dsh') {
      state.lastDshProStep = Math.max(Number(state.lastDshProStep || 0), stepIdx);
    }
  } else {
    state.metrics.flashAudits += 1;
    state.metrics.overprovisionedStreak = 0;
  }
}

export function enqueuePendingBackgroundAudit(state, entry) {
  if (!Array.isArray(state.pendingBackgroundAudits)) state.pendingBackgroundAudits = [];
  const filtered = state.pendingBackgroundAudits.filter(e => e && e.taskId !== entry.taskId);
  filtered.push(entry);
  state.pendingBackgroundAudits = filtered.slice(-MAX_PENDING_BG_AUDITS);
}

export function reconcilePendingBackgroundAudits(convId, state, policy) {
  if (!convId || !Array.isArray(state.pendingBackgroundAudits) || state.pendingBackgroundAudits.length === 0) {
    return false;
  }
  const now = Date.now();
  const remaining = [];
  let changed = false;

  for (const entry of state.pendingBackgroundAudits) {
    if (!entry || typeof entry.taskId !== 'string') {
      changed = true;
      continue;
    }
    const createdMs = Date.parse(entry.createdAt || '');
    if (Number.isFinite(createdMs) && now - createdMs > PENDING_BG_TTL_MS) {
      changed = true;
      continue;
    }
    const res = inspectTranscriptForTask(convId, entry.taskId, entry.logPath, entry.transcriptOffset);
    if (!res.done) {
      remaining.push(entry);
      continue;
    }
    changed = true;
    const outInfo = { provided: true, text: res.outputText || '' };
    const snap = entry.target || null;
    const stepIdx = Number(entry.stepIdx || 0);
    const prevProMut = Number(entry.prevProMut ?? state.lastProMutationStep ?? 0);
    const prevProAudit = Number(entry.prevProAudit ?? Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0)));

    if (entry.audit?.council) {
      if (!res.ok) {
        applyAuditOutcome(state, policy, { provider: 'council', tier: 'pro' }, outInfo, {
          hasError: true, stepIdx, snap, prevProMut, prevProAudit,
        });
      } else {
        const evaluated = evaluateCouncilOutput(entry.audit.councilMeta, res.outputText, policy);
        if (evaluated.blocked) {
          applyAuditOutcome(state, policy, { provider: 'council', tier: 'pro', blocked: true }, outInfo, {
            hasError: false, stepIdx, snap, prevProMut, prevProAudit,
          });
        } else if (evaluated.ok) {
          for (const a of evaluated.audits) {
            applyAuditOutcome(state, policy, a, outInfo, {
              hasError: false, stepIdx, snap, prevProMut, prevProAudit,
            });
          }
        }
      }
      continue;
    }

    const effectiveAudit = { ...entry.audit };
    if (res.ok && effectiveAudit.provider === 'codex') {
      const bannerModel = extractCodexBannerModelFromText(res.outputText);
      if (/luna|reflex|flash/i.test(bannerModel)) {
        effectiveAudit.tier = 'reflex';
      }
    }
    const stratum0Fallback = Boolean(effectiveAudit.isBrainAudit && /STRATUM_0_ONLY/.test(res.outputText || ''));
    applyAuditOutcome(state, policy, effectiveAudit, outInfo, {
      hasError: !res.ok || stratum0Fallback,
      stepIdx,
      snap,
      prevProMut,
      prevProAudit,
    });
  }

  state.pendingBackgroundAudits = remaining;
  return changed;
}

export function reconcileAndReadState(convId, policy) {
  const initial = readStateStrict(convId);
  if (!initial.exists || initial.corrupt) return initial;
  if (!Array.isArray(initial.state.pendingBackgroundAudits) || initial.state.pendingBackgroundAudits.length === 0) {
    return initial;
  }
  const locked = updateStateLocked(convId, (s) => reconcilePendingBackgroundAudits(convId, s, policy));
  return { exists: true, corrupt: false, state: locked.state };
}
