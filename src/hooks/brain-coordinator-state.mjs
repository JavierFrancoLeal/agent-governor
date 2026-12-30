// Shared locked atomic state helper for Provider-Agnostic Dual-Brain hooks v3.1 (canonical state/<convId>.json).
// Uses atomic mkdir spin-lock to eliminate concurrent PostToolUse read-modify-write races.
// Supports both DSH and Codex as verified cross-family second brains while preserving legacy DSH fields.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { parseStructuredCouncilOutput, verifySymmetricEnvelope } from '../brain/symmetric.mjs';
import { evaluateSynthesisCoverage } from '../brain/council-coverage.mjs';
import { normalizeMinimaxReview } from '../brain/adapters.mjs';
import { TIER_RANK } from '../brain/task-router.mjs';

// The family of the workstream is the family of the resolved executor, not a stale
// primaryBrain default. Prefer an explicit role/executor family, then the adapter's
// declared family, then the legacy primaryBrain fallback.
function resolveWriterFamily(policy) {
  const families = policy?.families || {};
  const executorId = String(policy?.roles?.executor || policy?.primaryBrain || 'antigravity').trim().toLowerCase();
  const adapterFamily = policy?.adapters?.[executorId]?.family;
  return String(
    families[executorId] ||
    adapterFamily ||
    families[policy?.primaryBrain] ||
    families.antigravity ||
    'google',
  ).trim().toLowerCase();
}

export const STATE_DIR = path.resolve(process.env.AGENT_GOVERNOR_STATE_DIR || path.join(os.homedir(), '.agent-governor', 'state'));
export const RECEIPTS_DIR = path.resolve(process.env.AGENT_GOVERNOR_RECEIPTS_DIR || path.join(os.homedir(), '.agent-governor', 'receipts'));
export const POLICY_PATH = path.join(os.homedir(), '.agent-governor', 'policy.json');
// A minimax vote only ever arrives as the explicit VERDICT line its adapter renders; review prose
// that merely ends in PASS must never be read as a vote for that family.
const EXPLICIT_POSITIVE_VERDICT_RE = /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:PASS|APPROVE|APPROVED|OK)\b/i;
// A council member only votes when the council's own classifier reads APPROVE in its structured
// output. Both consumers must agree with a council-generated envelope: a text verdict line, a match
// inside invalid JSON or any prose is UNPARSED for the council, so it can never be a vote here.
export function memberExplicitlyApproves(memberOut) {
  const text = String(memberOut || '');
  if (!text.trim()) return false;
  return parseStructuredCouncilOutput(text).verdict === 'APPROVE';
}
export const BRAIN_DIR = path.resolve(process.env.AGENT_GOVERNOR_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
// A Stratum-0 refusal is a structured status the Core writes, never a keyword in the audit text: an
// audit whose prose merely mentions STRATUM_0_ONLY must keep its verdict, and only the field may refuse
// the audit.
export function isStratum0OnlyOutput(text) {
  // The refusal is a field of a complete envelope, never a word inside a larger text: a quoted
  // fragment in an audit that carries a verdict must not be read as the state of the Core.
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{')) return false;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return parsed.mode === 'STRATUM_0_ONLY' || parsed.status === 'STRATUM_0_ONLY';
}

// The audited root is a field of the envelope, compared with the snapshot. A path that differs only
// by a symlink is the same worktree, so both sides are resolved before they are compared; a root
// that is not declared cannot be compared and is not a finding.
function sameAuditedRoot(a, b) {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  if (!x || !y) return false;
  if (x === y) return true;
  try {
    return fs.realpathSync(x) === fs.realpathSync(y);
  } catch {
    return path.resolve(x) === path.resolve(y);
  }
}

export const VALID_PROVIDERS = new Set(['dsh', 'codex', 'mistral-vibe', 'minimax']);
export const YIELD_ORIGINS = new Set(['dsh', 'codex', 'mistral-vibe', 'minimax', 'swarm-worker', 'brain-coordinator']);

export function shouldYieldForAuditor(env = process.env) {
  // Explicit role markers win: executors spawned by invokeAdapter carry READONLY=0 and
  // may also inherit DUAL_BRAIN_ORIGIN/BRAIN_AUDITOR_DEPTH; they must never self-exempt.
  const readOnly = String(env?.BRAIN_AUDITOR_READONLY ?? '').trim();
  if (readOnly === '0') return false;
  if (readOnly === '1') return true;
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

export const MAX_AUDIT_ROUNDS = 2;

export function defaultRoundCap() {
  return {
    maxRounds: MAX_AUDIT_ROUNDS,
    rejectedRounds: 0,
    frozen: false,
    lastRevision: '',
    lastVerdict: '',
    escalatedAt: '',
  };
}

export function isRoundCapFrozen(state) {
  return Boolean(state?.roundCap?.frozen);
}

export function recordAuditRound(state, { verdict = '', revision = '', nowIso = new Date().toISOString() } = {}) {
  if (!state || typeof state !== 'object') return defaultRoundCap();
  const cap = { ...defaultRoundCap(), ...(state.roundCap && typeof state.roundCap === 'object' ? state.roundCap : {}) };
  const maxRounds = Number.isSafeInteger(cap.maxRounds) && cap.maxRounds >= 1 ? cap.maxRounds : MAX_AUDIT_ROUNDS;
  cap.maxRounds = maxRounds;
  const v = String(verdict || '').trim().toUpperCase();
  if (v === 'PASS' || v === 'VOTE' || v === 'APPROVE' || v === 'APPROVED' || v === 'OK') {
    cap.rejectedRounds = 0;
    cap.frozen = false;
    cap.lastRevision = String(revision || '');
    cap.lastVerdict = 'PASS';
    cap.escalatedAt = '';
  } else if (v === 'REJECT' || v === 'BLOCK' || v === 'VETO' || v === 'FAIL' || v === 'REQUEST_CHANGES') {
    cap.rejectedRounds = (Number(cap.rejectedRounds) || 0) + 1;
    cap.lastRevision = String(revision || '');
    cap.lastVerdict = 'REJECT';
    if (cap.rejectedRounds >= maxRounds) {
      cap.frozen = true;
      if (!cap.escalatedAt) cap.escalatedAt = nowIso;
    }
  }
  state.roundCap = cap;
  return cap;
}

export function buildRoundCapEscalationCard(state) {
  const cap = { ...defaultRoundCap(), ...(state?.roundCap && typeof state.roundCap === 'object' ? state.roundCap : {}) };
  return {
    frozen: Boolean(cap.frozen),
    rejectedRounds: Number(cap.rejectedRounds) || 0,
    maxRounds: Number(cap.maxRounds) || MAX_AUDIT_ROUNDS,
    lastRevision: String(cap.lastRevision || ''),
    escalatedAt: String(cap.escalatedAt || ''),
    summary: `Round Cap reached (${Number(cap.rejectedRounds) || 0}/${Number(cap.maxRounds) || MAX_AUDIT_ROUNDS} rejected rounds): edits frozen pending human decision (5R).`,
    options: [
      { id: 'waive', label: 'Accept trade-off / waive finding', action: 'Record explicit human ruling and proceed with minimal scope.' },
      { id: 'narrow', label: 'Split / narrow scope', action: 'Commit clean subset first and defer remaining findings to a separate ticket.' },
      { id: 'switch', label: 'Switch executor or arbitrate', action: 'Run `agent-governor brain use-executor <adapter>` or `agent-governor brain arbitrate`.' },
    ],
  };
}

export function defaultState() {
  return {
    lastMutationStep: 0,
    lastProMutationStep: 0,
    lastMutationSummary: '',
    lastMutationRoot: '',
    roundCap: defaultRoundCap(),
    // Canonical provider-agnostic audit state (v3.1)
    lastSecondBrainStep: 0,
    lastSecondBrainProStep: 0,
    lastSecondBrainProvider: '',
    lastSecondBrainTier: '',
    lastSecondBrainDetail: '',
    lastProAuditRevision: '',
    lastProAuditRoot: '',
    lastAuditOrigin: '',
    lastUncreditableAudit: null,
    // The decision of the last outcome is a closed enum: vote, veto, failure, uncreditable,
    // out-of-scope or ignored. An envelope shape the table does not know is telemetry, never a vote.
    lastAuditDecision: '',
    lastAuditDecisionReason: '',
    lastUnknownEnvelopeShape: null,
    secondBrainFailedCount: 0,
    byProvider: {
      dsh: defaultProviderState(),
      codex: defaultProviderState(),
      'mistral-vibe': defaultProviderState(),
      minimax: defaultProviderState(),
    },
    pendingBackgroundAudits: [],
    // Persisted risk-derived audit obligation & digest-bound atomic receipts (Pillars A & D)
    auditObligation: null,
    turnMutatedFiles: [],
    turnStratum0Passed: false,
    turnAmbiguousMutation: false,
    pendingAuditRequests: [],
    auditReceipts: [],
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
      uncreditableAudits: 0,
      unknownEnvelopeShapes: 0,
      runCodeAudits: 0,
      directAudits: 0,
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
  merged.roundCap = { ...defaultRoundCap(), ...(parsed.roundCap && typeof parsed.roundCap === 'object' ? parsed.roundCap : {}) };
  const bp = parsed.byProvider && typeof parsed.byProvider === 'object' ? parsed.byProvider : {};
  merged.byProvider = Object.fromEntries(
    Object.entries({ ...base.byProvider, ...bp }).map(([id, entry]) => [id, { ...defaultProviderState(), ...entry }]),
  );
  merged.pendingBackgroundAudits = Array.isArray(parsed.pendingBackgroundAudits)
    ? parsed.pendingBackgroundAudits.filter(e => e && typeof e === 'object' && typeof e.taskId === 'string').slice(-20)
    : [];
  merged.auditObligation = parsed.auditObligation && typeof parsed.auditObligation === 'object' && !Array.isArray(parsed.auditObligation)
    ? parsed.auditObligation
    : null;
  merged.turnMutatedFiles = Array.isArray(parsed.turnMutatedFiles)
    ? parsed.turnMutatedFiles.filter((f) => typeof f === 'string' && f.trim()).slice(-100)
    : [];
  merged.turnStratum0Passed = Boolean(parsed.turnStratum0Passed);
  merged.turnAmbiguousMutation = Boolean(parsed.turnAmbiguousMutation);
  merged.pendingAuditRequests = Array.isArray(parsed.pendingAuditRequests)
    ? parsed.pendingAuditRequests.filter(e => e && typeof e === 'object' && typeof e.audit_id === 'string').slice(-40)
    : [];
  merged.auditReceipts = Array.isArray(parsed.auditReceipts)
    ? parsed.auditReceipts.filter(e => e && typeof e === 'object' && typeof e.audit_id === 'string').slice(-40)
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
  const primaryBrain = String(policy.roles?.executor || policy.primaryBrain || 'antigravity').trim().toLowerCase();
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
  cfg.roles = policy.roles || {};
  cfg.adapters = policy.adapters || {};
  cfg.activeBrains = activeBrains;
  cfg.verifiers = verifiers;
  cfg.auditor = provider(policy.roles?.auditor) || 'codex';
  cfg.council = policy.council || {};
  cfg.fanOut = policy.fanOut || policy.fanout || null;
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
  const writerFamily = resolveWriterFamily(cfg);
  const verified = new Set();
  let pinned = !strictProvider;
  let lastAuditStep = 0;
  let lastProAuditStep = 0;
  const writerFam = String(writerFamily || '').trim().toLowerCase();
  for (const id of cfg.verifiers) {
    const vote = state.byProvider?.[id];
    if (!target || !vote) continue;
    // The family that counts is the one the vote recorded: an envelope that declares a family
    // decides its own family, so two envelopes that declare the same family can never satisfy a
    // two-family quorum. A vote that recorded no family falls back to the family of policy.
    const family = String(vote.family || cfg.families[id] || '').trim().toLowerCase();
    if (!family || family === writerFam) continue;
    if (sameAuditedRoot(vote.lastRoot, target.root) && vote.lastFamily === family && (!strictProvider || id === strictProvider)) {
      lastAuditStep = Math.max(lastAuditStep, vote.lastStep || 0);
    }
    if (!sameAuditedRoot(vote.lastProAuditRoot, target.root) || vote.lastProAuditRevision !== target.rev ||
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
      // When Antigravity truncates long background task results in transcript.jsonl,
      // the preview may still include "Command exited with code 0." while omitting the verdict;
      // ONLY trust Antigravity's anchored truncation header pointing to THIS task's own step number (F-01).
      const expectedStepNum = String(taskNum || '').replace(/^task-/, '');
      const truncMatch = /^\s*The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/[^\r\n]+\/\.system_generated\/steps\/(\d+)\/output\.txt\b/.exec(afterMarker);
      const stepRef = truncMatch && truncMatch[1] === expectedStepNum ? truncMatch : null;
      if (stepRef || !exitMatch) {
        const stepNum = stepRef ? stepRef[1] : expectedStepNum;
        if (/^\d+$/.test(stepNum)) {
          const stepsDir = safeConvSubdir(convId, '.system_generated', 'steps');
          const stepOut = safeConvSubdir(convId, '.system_generated', 'steps', stepNum, 'output.txt');
          if (stepsDir && stepOut && fs.existsSync(stepOut)) {
            try {
              const st = fs.lstatSync(stepOut);
              if (st.isFile() && !st.isSymbolicLink() && fs.realpathSync(stepOut).startsWith(fs.realpathSync(stepsDir) + path.sep)) {
                stepOutputText = fs.readFileSync(stepOut, 'utf8');
                if (!exitMatch) exitMatch = /Command exited with code (\d+)\./.exec(stepOutputText);
              }
            } catch {
              stepOutputText = '';
            }
          }
        }
      }
      const stripCommandBanner = (txt) => {
        const s = String(txt || '');
        const idx = s.indexOf('Command output:\n');
        return idx >= 0 ? s.slice(idx + 'Command output:\n'.length) : s;
      };
      const stepBody = stepOutputText.trim() ? stripCommandBanner(stepOutputText) : '';
      let logBody = '';
      const validLog = validateTaskLogPath(convId, logPath, taskNum);
      if (validLog && fs.existsSync(validLog)) {
        try {
          logBody = fs.readFileSync(validLog, 'utf8');
        } catch {
          logBody = '';
        }
      }
      if (!exitMatch || exitMatch[1] !== '0') {
        // F-02: consult complete task-<N>.log on non-zero exit too so error JSON envelopes attribute to the real auditor.
        const errBody = stepBody.trim() || logBody.trim() || stripCommandBanner(afterMarker);
        return {
          done: true,
          ok: false,
          exitCode: exitMatch ? Number(exitMatch[1]) : -1,
          outputText: errBody.trim(),
        };
      }
      let fullOutput = logBody;
      // Prefer the explicitly referenced steps/<N>/output.txt body (even if a noisy partial
      // task-<N>.log happens to be longer), or fall back to it when task-<N>.log is empty/shorter.
      if (stepBody.trim() && (Boolean(stepRef) || !fullOutput.trim() || stepBody.length >= fullOutput.length)) {
        fullOutput = stepBody;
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

export function recordPendingCouncilCoverage(state, coverage, envelopeSha256 = '', fallbackKey = 'unsealed') {
  if (!state || typeof state !== 'object' || !coverage || coverage.pass !== false) return false;
  if (!state.pendingCouncilCoverages || typeof state.pendingCouncilCoverages !== 'object' || Array.isArray(state.pendingCouncilCoverages)) {
    state.pendingCouncilCoverages = {};
  }
  // Preserve any pre-existing legacy pendingCouncilCoverage before inserting a new entry.
  if (state.pendingCouncilCoverage && state.pendingCouncilCoverage.pass === false) {
    const legacySha = typeof state.pendingCouncilCoverage.envelopeSha256 === 'string' &&
      /^[a-f0-9]{64}$/i.test(state.pendingCouncilCoverage.envelopeSha256.trim())
      ? state.pendingCouncilCoverage.envelopeSha256.trim().toLowerCase()
      : '';
    if (legacySha && !Object.hasOwn(state.pendingCouncilCoverages, legacySha)) {
      state.pendingCouncilCoverages[legacySha] = { ...state.pendingCouncilCoverage, envelopeSha256: legacySha };
    }
  }
  const sha = typeof envelopeSha256 === 'string' && /^[a-f0-9]{64}$/i.test(envelopeSha256.trim())
    ? envelopeSha256.trim().toLowerCase()
    : '';
  const parseErrorCount = Array.isArray(coverage.parseErrors) ? coverage.parseErrors.length : Number(coverage.parseErrorCount || 0);
  const unaccountedCount = Number(coverage.unaccountedCount || 0);
  const entry = {
    envelopeSha256: sha,
    pass: false,
    reason: coverage.reason || 'UNACCOUNTED_REQUIRED_CLAIMS',
    requiredCount: Number(coverage.requiredCount || 0),
    unaccountedCount,
    parseErrorCount,
    unaccountedIds: Array.isArray(coverage.unaccounted)
      ? coverage.unaccounted.map((u) => u.claimId).slice(0, 20)
      : (Array.isArray(coverage.unaccountedIds) ? coverage.unaccountedIds.slice(0, 20) : []),
    recordedAt: new Date().toISOString(),
  };
  // F02: keep EVERY sealed envelope with unaccounted P0/P1 claims in blocking pendingCouncilCoverages
  // (resolvable via verify-coverage, plus --ack-parse-errors when parse errors coexist).
  // Route only unsealed outputs or parse-error-only (0 unaccounted P0/P1) entries to warnings.
  // Unsealed envelopes are never credited as votes by the tracker, so warnings here cannot
  // be used to pass quorum; blocking them forever would instead deadlock the turn with no
  // verifiable hash to clear.
  if (!sha || (unaccountedCount === 0 && parseErrorCount > 0)) {
    if (!Array.isArray(state.unsealedCouncilCoverageWarnings)) state.unsealedCouncilCoverageWarnings = [];
    state.unsealedCouncilCoverageWarnings = [
      ...state.unsealedCouncilCoverageWarnings,
      { ...entry, key: sha || `unsealed:${String(fallbackKey || 'unknown')}` },
    ].slice(-20);
    return true;
  }
  if (parseErrorCount > 0) {
    if (!Array.isArray(state.unsealedCouncilCoverageWarnings)) state.unsealedCouncilCoverageWarnings = [];
    state.unsealedCouncilCoverageWarnings = [
      ...state.unsealedCouncilCoverageWarnings,
      { ...entry, key: sha },
    ].slice(-20);
  }
  state.pendingCouncilCoverages[sha] = entry;
  state.pendingCouncilCoverage = Object.values(state.pendingCouncilCoverages)[0] || null;
  return true;
}

export function clearPendingCouncilCoverage(state, envelopeSha256 = '') {
  if (!state || typeof state !== 'object') return false;
  const sha = typeof envelopeSha256 === 'string' && /^[a-f0-9]{64}$/i.test(envelopeSha256.trim())
    ? envelopeSha256.trim().toLowerCase()
    : '';
  // Fail-closed: never clear pending coverage with an empty or non-64-hex hash.
  if (!sha) return false;
  let cleared = false;
  if (state.pendingCouncilCoverages && typeof state.pendingCouncilCoverages === 'object' && !Array.isArray(state.pendingCouncilCoverages)) {
    if (Object.hasOwn(state.pendingCouncilCoverages, sha)) {
      delete state.pendingCouncilCoverages[sha];
      cleared = true;
    }
    state.pendingCouncilCoverage = Object.values(state.pendingCouncilCoverages)[0] || null;
  } else if (state.pendingCouncilCoverage && String(state.pendingCouncilCoverage.envelopeSha256 || '').toLowerCase() === sha) {
    state.pendingCouncilCoverage = null;
    cleared = true;
  }
  return cleared;
}

export function evaluateCouncilOutput(councilMeta, output, policy) {
  let results;
  let verdictText = String(output || '').trim();
  let blocked = false;
  let failed = false;
  let synthesisCoverage = null;
  let envelopeSha256 = '';
  if (!verdictText) return { ok: false, blocked: false, audits: [], reason: 'no-identifiable-output', synthesisCoverage, envelopeSha256 };
  if (verdictText.startsWith('{')) {
    let envelope;
    try { envelope = JSON.parse(verdictText); } catch { return { ok: false, blocked: false, audits: [], reason: 'unparseable-output', synthesisCoverage, envelopeSha256 }; }
    failed =
      Boolean(envelope.error) ||
      envelope.mode === 'STRATUM_0_ONLY' ||
      envelope.status === 'STRATUM_0_ONLY' ||
      (typeof envelope.status === 'string' && envelope.status !== 'ok');
    if (Array.isArray(envelope.results)) {
      results = envelope.results;
      const seal = verifySymmetricEnvelope(envelope);
      envelopeSha256 = seal.ok ? String(envelope.envelopeSha256 || '') : '';
      // Parity with the synchronous tracker path: an unsealed/tampered envelope cannot
      // credit votes; keep coverage telemetry so the unusable council remains visible.
      if (!seal.ok) failed = true;
      // Evaluate M-SYNTH-01 even when another member failed (mixed partial council).
      synthesisCoverage = evaluateSynthesisCoverage(envelope, envelope.dispositions || {});
      // A member that cannot answer the request is not a failure of the council: the votes the
      // other members produced must survive.
      failed ||= results.some(r => !r || (r.error && r.status !== 'unsupported') || r.status === 'failed');
      blocked = envelope.deviationMatrix?.verdictCounts?.BLOCK > 0;
      verdictText = [envelope.verdict, ...results.map(r => JSON.stringify(r?.output ?? r?.verdict))].join('\n');
    }
  }
  // Only the structured envelope decides: a failed/Stratum-0 council envelope is never a veto or a vote.
  if (failed) {
    return { ok: false, blocked: false, audits: [], reason: 'council-failed', synthesisCoverage, envelopeSha256 };
  }
  blocked ||= /\b(?:BLOCK|REJECT|FAIL|REQUEST_CHANGES)\b/i.test(verdictText);
  if (blocked) return { ok: true, blocked: true, audits: [], synthesisCoverage, envelopeSha256 };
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
    const requestedTier = councilMeta?.tierOverride ?? policy.council?.memberTiers?.[provider]
      ?? (provider === 'dsh' ? 'reflex' : 'standard');
    const actualRawTier = String(result.tier ?? requestedTier ?? 'standard').trim().toLowerCase().replace(/^auto:/, '');
    const rawTier = councilMeta?.forceReflex || /reflex|flash/i.test(String(result.model || '')) ? 'reflex' : actualRawTier;
    const tier = proTierRe.test(requestedTier) && proTierRe.test(result.tier ?? requestedTier) &&
      !/reflex|flash/i.test(String(result.model || '')) ? 'pro' : 'reflex';
    const effectiveTier = councilMeta?.forceReflex ? 'reflex' : tier;
    if (!memberExplicitlyApproves(memberOut)) {
      // The member produced no approval the council itself recognises: it is neither a vote nor a
      // failure, and it stays visible in telemetry.
      audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family, uncreditableReason: 'no-explicit-verdict' });
      continue;
    }
    audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family });
  }
  return { ok: true, blocked: false, audits, synthesisCoverage, envelopeSha256 };
}

export function applyAuditOutcome(state, policy, audit, outputInfo, ctx) {
  const { hasError = false, stepIdx = 0, snap = null, prevProMut = Number(state.lastProMutationStep || 0), prevProAudit = Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0)) } = ctx || {};
  if (!audit || !audit.provider || Object.hasOwn(Object.prototype, audit.provider)) return;
  if (!state.byProvider) {
    state.byProvider = {
      dsh: defaultProviderState(),
      codex: defaultProviderState(),
      'mistral-vibe': defaultProviderState(),
      minimax: defaultProviderState(),
    };
  }
  // Every exit records the decision it took, so telemetry can tell the classes apart without
  // re-deriving them from the audit text.
  const noteDecision = (decision, reason = '') => {
    state.lastAuditDecision = decision;
    state.lastAuditDecisionReason = String(reason || '');
  };

  // The minimax family's verdict channel is the structured review.result its adapter renders. A direct
  // mcode exec review call reaches the ledger with its raw output, so the same normaliser decides here:
  // prose can neither become a vote nor a veto. A Core envelope keeps its own channel, because the
  // adapter that produced it already normalised the review.
  const rawOut = String(outputInfo?.text || '');
  const minimaxChannel =
    !audit.isBrainAudit &&
    rawOut.trim() !== '' &&
    (/^(?:minimax|mcode)$/i.test(String(audit.provider || '')) ||
      String(policy?.families?.[audit.provider] || '').toLowerCase() === 'minimax');
  const trimmedOut = (minimaxChannel ? normalizeMinimaxReview(rawOut) : rawOut).trim();
  let parsedJsonAudit = null;
  if (trimmedOut.startsWith('{')) {
    try {
      parsedJsonAudit = JSON.parse(trimmedOut);
    } catch {}
  }

  // P2: telemetry must tell a run_code (PTC) audit apart from a direct bash audit. The origin is
  // counted before every early return, so a decision that never reaches a vote is still one audit.
  const auditOrigin = ctx?.origin === 'run_code' ? 'run_code' : 'direct';
  state.lastAuditOrigin = auditOrigin;
  if (!state.metrics) state.metrics = { ...defaultState().metrics };
  if (auditOrigin === 'run_code') {
    state.metrics.runCodeAudits = (state.metrics.runCodeAudits || 0) + 1;
  } else {
    state.metrics.directAudits = (state.metrics.directAudits || 0) + 1;
  }

  // The fields of a Core envelope are the only channel for identity, scope, provenance and
  // transport state. Record malformed data now. A confirmed transport failure
  // still counts, but a malformed response cannot deliver a vote or veto.
  const envelope = audit.isBrainAudit && parsedJsonAudit && typeof parsedJsonAudit === 'object' && !Array.isArray(parsedJsonAudit)
    ? parsedJsonAudit
    : null;
  let malformed = false;
  if (envelope) {
    const ENVELOPE_FIELD_TYPES = {
      workspace_type: 'string',
      manifest_digest: 'string',
      baseline_path: 'string',
      plain_diff: 'object',
      auditor: 'string',
      selfAudit: 'boolean',
      failover: 'boolean',
      failoverFrom: 'string',
      family: 'string',
      tier: 'string',
      model: 'string',
      status: 'string',
      verdict: 'string',
      isolation: 'string',
      root: 'string',
      revision: 'string',
      audit: 'string',
    };
    for (const [field, type] of Object.entries(ENVELOPE_FIELD_TYPES)) {
      if (!Object.hasOwn(envelope, field)) continue;
      const val = envelope[field];
      const matchesType = type === 'object' ? (val !== null && typeof val === 'object' && !Array.isArray(val)) : (typeof val === type);
      if (matchesType) continue;
      state.metrics.unknownEnvelopeShapes = (state.metrics.unknownEnvelopeShapes || 0) + 1;
      state.lastUnknownEnvelopeShape = {
        field,
        value: JSON.stringify(envelope[field]).slice(0, 80),
        stepIdx: Number(ctx?.stepIdx) || 0,
        at: new Date().toISOString(),
      };
      malformed = true;
      break;
    }
  }

  // An audit that names a revision other than the candidate's is out of scope: it can neither vote
  // nor veto, and it must never void a vote another family cast on the candidate.
  const reportedRevision =
    parsedJsonAudit && typeof parsedJsonAudit.revision === 'string' ? parsedJsonAudit.revision.trim() : '';
  if (snap && reportedRevision && reportedRevision !== snap.rev) {
    recordUncreditableAudit(state, audit, { origin: ctx?.origin, reason: 'stale-revision', stepIdx, originCounted: true });
    noteDecision('out-of-scope', 'stale-revision');
    return;
  }
  // The audited root is a field of the envelope too: an audit that names another worktree is out
  // of scope, whatever revision it names.
  const reportedRoot =
    parsedJsonAudit && typeof parsedJsonAudit.root === 'string' ? parsedJsonAudit.root.trim() : '';
  if (snap && reportedRoot && !sameAuditedRoot(reportedRoot, snap.root)) {
    recordUncreditableAudit(state, audit, { origin: ctx?.origin, reason: 'stale-root', stepIdx, originCounted: true });
    noteDecision('out-of-scope', 'stale-root');
    return;
  }

  // A failed call is telemetry for its actual provider. Never attribute it to
  // the requested provider if the envelope names a different one. Unknown
  // names affect the aggregate only and must not create arbitrary state keys.
  const named = Boolean(envelope && Object.hasOwn(envelope, 'auditor'));
  const reported = typeof envelope?.auditor === 'string' ? envelope.auditor.trim() : '';
  const safeName = Boolean(reported) && !Object.hasOwn(Object.prototype, reported);
  const eligible = safeName && Array.isArray(policy?.verifiers) && policy.verifiers.includes(reported);
  const transportFailed = hasError || (typeof envelope?.status === 'string' && envelope.status.trim().toLowerCase() !== 'ok');
  if (transportFailed) {
    const failedProvider = named ? reported : audit.provider;
    const known = safeName && (reported === policy?.primaryBrain || Object.hasOwn(policy?.families || {}, reported));
    if (!named || eligible || known) {
      const failedState = state.byProvider[failedProvider] ||= defaultProviderState();
      failedState.failedCount = (failedState.failedCount || 0) + 1;
      if (failedProvider === 'dsh') state.dshFailedCount = failedState.failedCount;
    }
    state.secondBrainFailedCount = (state.secondBrainFailedCount || 0) + 1;
    noteDecision('failure', hasError ? 'transport-error' : 'envelope-status');
    return;
  }

  if (malformed) {
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin, reason: 'malformed-envelope', stepIdx, originCounted: true,
    });
    return;
  }

  // Legacy responses may omit the auditor. A named but ineligible auditor
  // cannot borrow the requested provider's authority.
  if (named && !eligible) {
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin, reason: 'ineligible-auditor', stepIdx, originCounted: true,
    });
    return;
  }

  // The Core already decided this verdict is not an independent verifier (the auditor family is
  // the executor family, or the family that owns the checkpoint): never credit it and never count
  // it as an auditor failure.
  if (envelope && envelope.selfAudit === true) {
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin,
      reason: 'self-audit',
      stepIdx: ctx?.stepIdx,
      originCounted: true,
    });
    return;
  }

  // Provenance is a field of the envelope: the auditor, the family and the tier that really ran.
  // An envelope that names another auditor than the one that was queued is attributed to the
  // auditor it names, at the tier it declares, so a failover can neither fabricate a 2/2
  // independent quorum nor inherit the tier of the command that was queued. An envelope that names
  // another auditor without declaring the tier it ran at is not credited at all. The tier and the
  // family the envelope declares decide for the auditor it names as well: a declared reflex tier
  // can never inherit the pro tier of the command that was queued, and two envelopes that declare
  // the same family can never satisfy a two-family quorum.
  let effectiveFamily = String(audit?.family || policy?.families?.[audit.provider] || '').trim().toLowerCase();
  if (envelope) {
    const reported = typeof envelope.auditor === 'string' ? envelope.auditor.trim() : '';
    const namesOther = Boolean(
      reported &&
      reported !== audit.provider &&
      !Object.hasOwn(Object.prototype, reported) &&
      Array.isArray(policy?.verifiers) &&
      policy.verifiers.includes(reported),
    );
    const envelopeTier = typeof envelope.tier === 'string' ? envelope.tier.trim() : '';
    const envelopeModel = typeof envelope.model === 'string' ? envelope.model.trim() : '';
    const tierKnown = /^(?:auto:)?(?:reflex|standard|frontier)$/i.test(envelopeTier);
    const declaredTier = !tierKnown
      ? ''
      : (/^(?:auto:)?(?:standard|frontier)$/i.test(envelopeTier) && !/reflex|flash/i.test(envelopeModel) ? 'pro' : 'reflex');
    if (namesOther && !declaredTier) {
      recordUncreditableAudit(state, { ...audit, provider: reported }, {
        origin: ctx?.origin,
        reason: 'failover-provenance-unknown',
        stepIdx: ctx?.stepIdx,
        originCounted: true,
      });
      noteDecision('uncreditable', 'failover-provenance-unknown');
      return;
    }
    if (namesOther) audit = { ...audit, provider: reported };
    if (declaredTier) audit = { ...audit, tier: declaredTier };
    const declaredFamily = typeof envelope.family === 'string' ? envelope.family.trim().toLowerCase() : '';
    effectiveFamily = declaredFamily || String(policy?.families?.[audit.provider] || '').trim().toLowerCase();
  }

  const pState = state.byProvider[audit.provider] || defaultProviderState();
  state.byProvider[audit.provider] = pState;

  const auditTextForVerdict =
    parsedJsonAudit && typeof parsedJsonAudit.audit === 'string' ? parsedJsonAudit.audit.trim() : trimmedOut;
  const jsonRawVerdict =
    parsedJsonAudit && typeof parsedJsonAudit.verdict === 'string' ? parsedJsonAudit.verdict.trim().toUpperCase() : '';
  const jsonBlockingVerdict = /^(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES|CHANGES_REQUESTED|NEEDS_CHANGES|NEED_CHANGES)$/.test(jsonRawVerdict);
  const jsonRefusalVerdict = /^(?:NO\s+EVALUADO|UNPARSED|SKIPPED|INCOMPLETE|UNKNOWN|ERROR|N\/A|CONCERN)$/.test(jsonRawVerdict);
  const jsonPositiveVerdict =
    Boolean(jsonRawVerdict) && /^(?:PASS|APPROVE|APPROVED|OK)$/.test(jsonRawVerdict);
  // When the Core envelope carries a verdict field, that field is the only verdict channel: a
  // second parser over the same prose is what lets the ledger and the tracker disagree.
  const verdictFieldAuthoritative = Boolean(
    audit.isBrainAudit && parsedJsonAudit && Object.hasOwn(parsedJsonAudit, 'verdict'),
  );
  const jsonVerdictKnown = jsonBlockingVerdict || jsonRefusalVerdict || jsonPositiveVerdict;
  if (verdictFieldAuthoritative && !jsonVerdictKnown) {
    // A shape the table does not know is telemetry, never a vote and never a veto.
    if (!state.metrics) state.metrics = { ...defaultState().metrics };
    state.metrics.unknownEnvelopeShapes = (state.metrics.unknownEnvelopeShapes || 0) + 1;
    state.lastUnknownEnvelopeShape = {
      field: 'verdict',
      value: String(parsedJsonAudit.verdict ?? '').slice(0, 80),
      stepIdx: Number(ctx?.stepIdx) || 0,
      at: new Date().toISOString(),
    };
  }
  const proseVerdictAllowed = !verdictFieldAuthoritative;
  // A veto must come from the output of the auditor, never from the state of the transport: a
  // failed call is a provider failure and it never voids a vote.
  const hasBlockingVerdict = !hasError && (Boolean(audit.blocked) ||
    jsonBlockingVerdict ||
    (proseVerdictAllowed &&
      /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)\b/i.test(auditTextForVerdict)));
  const hasRefusalVerdict =
    jsonRefusalVerdict ||
    (verdictFieldAuthoritative && !jsonVerdictKnown) ||
    (proseVerdictAllowed &&
      /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:NO\s+EVALUADO|UNPARSED|SKIPPED|INCOMPLETE|UNKNOWN|ERROR|N\/A|CONCERN)\b/i.test(auditTextForVerdict));
  const isStructuredCouncilVote = audit.detail === 'council --symmetric';
  const requiresExplicitVerdictLine =
    /^(?:minimax|mcode)$/i.test(String(audit.provider || '')) ||
    String(policy?.families?.[audit.provider] || '').toLowerCase() === 'minimax';
  const explicitPositiveVerdict = proseVerdictAllowed && EXPLICIT_POSITIVE_VERDICT_RE.test(auditTextForVerdict);
  const barePositiveVerdict =
    proseVerdictAllowed &&
    /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})(?:PASS|APPROVE|APPROVED)\b\s*$/i.test(auditTextForVerdict);
  const hasPositiveVerdict =
    isStructuredCouncilVote ||
    jsonPositiveVerdict ||
    explicitPositiveVerdict ||
    (!requiresExplicitVerdictLine && barePositiveVerdict);
  const hasMissingOutput = !isStructuredCouncilVote && !outputInfo?.provided;
  const hasUnparsedOutput =
    Boolean(outputInfo?.provided) && !isStructuredCouncilVote && (hasRefusalVerdict || !hasPositiveVerdict);
  // A field verdict is the only verdict channel of a Core envelope: an empty audit text can never
  // turn a verdict the envelope declares into a transport failure.
  const verdictFieldDecides = verdictFieldAuthoritative && jsonVerdictKnown;
  const hasExplicitEmptyOutput = !verdictFieldDecides && (
    (Boolean(outputInfo?.provided) && trimmedOut.length === 0) ||
    (parsedJsonAudit !== null && typeof parsedJsonAudit.audit === 'string' && parsedJsonAudit.audit.trim().length === 0));

  // An uncreditable refusal (an inconclusive or unstructured review) is not a provider failure: the
  // family answered and produced no vote. Counting it would punish a family for a refusal and skew
  // the reliability priors, so it stays visible as uncreditable instead.
  const isUncreditableRefusal =
    hasUnparsedOutput && !hasError && !hasBlockingVerdict && !hasExplicitEmptyOutput && !hasMissingOutput;
  if (isUncreditableRefusal) {
    recordUncreditableAudit(state, audit, { origin: ctx?.origin, reason: 'unparsed-output', stepIdx, originCounted: true });
    noteDecision('uncreditable', 'unparsed-output');
    return;
  }

  if (hasError || hasBlockingVerdict || hasExplicitEmptyOutput || hasMissingOutput || hasUnparsedOutput) {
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
    // A veto is scoped by the revision it names: a late veto of the candidate still voids the votes
    // cast on it, whatever order the results arrive in. Only an audit whose target could not be
    // resolved keeps the out-of-order guard, because it cannot be scoped.
    const scopedVeto = Boolean(snap && snap.rev);
    if (hasBlockingVerdict && (scopedVeto || !isStaleOutOfOrderFailure)) {
      // Only an explicit veto voids a vote, and it voids the votes cast on the revision it rejected:
      // a vote another family cast on a different revision is about different content and survives.
      // An audit whose target could not be resolved cannot be scoped, so it keeps the fail-closed reset.
      if (snap && snap.rev) {
        if (sameAuditedRoot(state.lastProAuditRoot, snap.root) && state.lastProAuditRevision === snap.rev) {
          state.lastProAuditRevision = '';
          state.lastSecondBrainProStep = 0;
        }
        for (const [id, ps] of Object.entries(state.byProvider || {})) {
          if (!ps || typeof ps !== 'object') continue;
          const matchesPro = sameAuditedRoot(ps.lastProAuditRoot, snap.root) && ps.lastProAuditRevision === snap.rev;
          const matchesOtherProRev = sameAuditedRoot(ps.lastProAuditRoot, snap.root) && Boolean(ps.lastProAuditRevision) && ps.lastProAuditRevision !== snap.rev;
          const matchesRoot = sameAuditedRoot(ps.lastRoot, snap.root);
          const matchesLastVote = matchesRoot && (ps.lastRevision ? ps.lastRevision === snap.rev : !matchesOtherProRev);
          if (matchesPro) {
            ps.lastProStep = 0;
            // The legacy mirrors are restored into byProvider.dsh on read, so both must be voided with the vote.
            if (id === 'dsh') {
              state.lastDshProStep = 0;
            }
          }
            if (matchesLastVote) {
              ps.lastStep = 0;
              if (id === 'dsh') state.lastDshStep = 0;
            }
          }
          // F01/F02 (I11): A scoped veto invalidates only receipts for that exact candidate revision.
          if (Array.isArray(state.auditReceipts)) {
            state.auditReceipts = state.auditReceipts.filter((r) => {
              if (!r || typeof r !== 'object') return false;
              const sameCandidate = sameAuditedRoot(r.workspace_id, snap.root) && r.evidence_digest === snap.rev;
              const samePromptOb =
                state.auditObligation?.source === 'prompt' &&
                (!state.auditObligation.workspace_root || sameAuditedRoot(state.auditObligation.workspace_root, snap.root)) &&
                (!state.auditObligation.workspace_revision || state.auditObligation.workspace_revision === snap.rev) &&
                r.obligation_id &&
                r.obligation_id === state.auditObligation.obligation_id;
              return !sameCandidate && !samePromptOb;
            });
          }
        } else {
          state.lastProAuditRevision = '';
          state.lastSecondBrainProStep = 0;
          state.lastSecondBrainStep = 0;
          state.lastDshProStep = 0;
          state.lastDshStep = 0;
          state.auditReceipts = [];
          for (const ps of Object.values(state.byProvider || {})) {
            if (ps && typeof ps === 'object') {
              ps.lastProStep = 0;
              ps.lastStep = 0;
            }
          }
        }
      recordAuditRound(state, { verdict: 'veto', revision: snap?.rev || '' });
    }
    noteDecision(hasBlockingVerdict ? 'veto' : 'failure', hasBlockingVerdict ? 'blocking-verdict' : 'transport-or-missing-output');
    return;
  }

  if (!snap || !policy.verifiers.includes(audit.provider)) {
    noteDecision('ignored', 'no-snapshot-or-not-a-verifier');
    return;
  }
  if (ctx?.denyPositiveCredit) {
    // F01: veto/transport-failure paths above ran normally; block only positive quorum credit.
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin,
      reason: String(ctx.denyPositiveCreditReason || 'fanout-cap-exceeded'),
      stepIdx,
      originCounted: true,
    });
    return;
  }
  recordAuditRound(state, { verdict: 'vote', revision: snap?.rev || '' });
  noteDecision('vote', '');
  // Pillar A+D bridge: record a digest-bound receipt when a verified cross-family vote is credited
  // by brain audit / council so following the Stop Gate's recommended commands satisfies auditObligation.
  if (effectiveFamily && snap?.root && snap?.rev) {
    if (!Array.isArray(state.auditReceipts)) state.auditReceipts = [];
    const envTierRaw = typeof envelope?.tier === 'string' ? envelope.tier.trim().toLowerCase().replace(/^auto:/, '') : '';
    const rawAuditTier = typeof audit.rawTier === 'string' ? audit.rawTier.trim().toLowerCase().replace(/^auto:/, '') : '';
    // F05 (I16): If effective classification downgraded this audit to reflex (e.g. flash model), never elevate receipt to frontier.
    const receiptTier =
      audit.tier === 'reflex'
        ? 'reflex'
        : envTierRaw === 'frontier' || envTierRaw === 'standard' || envTierRaw === 'reflex'
          ? envTierRaw
          : rawAuditTier === 'frontier' || rawAuditTier === 'standard' || rawAuditTier === 'reflex'
            ? rawAuditTier
            : (audit.tier === 'pro' ? 'frontier' : 'reflex');
    const activeOb = state.auditObligation;
    // F01/F05 (I5/I11/I17): Only bind to a prompt obligation when BOTH workspace_root AND workspace_revision match.
    const matchesPromptRoot = Boolean(
      activeOb &&
      activeOb.source === 'prompt' &&
      Number(state.lastMutationStep || 0) === 0 &&
      (!activeOb.workspace_root || sameAuditedRoot(snap.root, activeOb.workspace_root)) &&
      (!activeOb.workspace_revision || activeOb.workspace_revision === snap.rev),
    );
    const receiptDigest = matchesPromptRoot ? String(activeOb.evidence_digest || snap.rev) : String(snap.rev);
    const syntheticId = `vote-${audit.provider}-${stepIdx}-${receiptDigest.slice(0, 12)}`;
    const voteReceipt = {
      audit_id: syntheticId,
      obligation_id: matchesPromptRoot ? (activeOb?.obligation_id || '') : '',
      workspace_id: snap.root,
      evidence_digest: receiptDigest,
      tier: receiptTier,
      adapter: audit.provider,
      family: effectiveFamily,
      verdict: 'PASS',
      finished_at: new Date().toISOString(),
    };
    const prevIdx = state.auditReceipts.findIndex((r) => r && r.audit_id === syntheticId);
    if (prevIdx >= 0) state.auditReceipts[prevIdx] = voteReceipt;
    else state.auditReceipts = [...state.auditReceipts, voteReceipt].slice(-40);
  }
  pState.failedCount = 0;
  state.secondBrainFailedCount = 0;
  // Never overwrite a newer audit root/revision with an older out-of-order completion.
  if (stepIdx >= Number(pState.lastStep || 0)) {
    pState.lastRoot = snap.root;
    pState.lastRevision = snap.rev;
    pState.lastFamily = effectiveFamily;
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
  } else if (audit.provider === 'minimax') {
    state.metrics.minimaxAudits = (state.metrics.minimaxAudits || 0) + 1;
  }

  if (audit.tier === 'pro') {
    const auditFamily = effectiveFamily;
    const writerFamily = resolveWriterFamily(policy);
    const verifiedBefore = new Set();
    for (const id of policy.verifiers) {
      const vote = state.byProvider?.[id];
      if (!vote) continue;
      // The family that counts is the one the vote recorded, which is the family the envelope
      // declared when it declared one: two envelopes of the same family are one family.
      const fam = String(vote.family || policy.families[id] || '').trim().toLowerCase();
      if (!fam || fam === writerFamily) continue;
      if (
        sameAuditedRoot(vote.lastProAuditRoot, snap.root) &&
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
      pState.family = effectiveFamily;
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

// P2: an audit whose output cannot be attributed to the audited command (a PTC/run_code call
// with an aggregated or unidentified result) is neither credited nor counted as an auditor
// failure. Recording it keeps "not creditable" distinguishable from "auditor failed".
export function recordUncreditableAudit(state, audit, ctx = {}) {
  if (!state || typeof state !== 'object' || !audit || typeof audit !== 'object') return;
  const origin = ctx.origin === 'run_code' ? 'run_code' : 'direct';
  if (!state.metrics) state.metrics = { ...defaultState().metrics };
  state.metrics.uncreditableAudits = (state.metrics.uncreditableAudits || 0) + 1;
  // An outcome decided inside applyAuditOutcome was already counted once by origin there: counting it
  // again would report two audits for a single call.
  if (!ctx.originCounted) {
    if (origin === 'run_code') {
      state.metrics.runCodeAudits = (state.metrics.runCodeAudits || 0) + 1;
    } else {
      state.metrics.directAudits = (state.metrics.directAudits || 0) + 1;
    }
    state.lastAuditOrigin = origin;
  }
  state.lastUncreditableAudit = {
    provider: String(audit.provider || ''),
    tier: String(audit.tier || ''),
    detail: String(audit.detail || ''),
    origin,
    reason: String(ctx.reason || ''),
    stepIdx: Number(ctx.stepIdx) || 0,
    at: new Date().toISOString(),
  };
  state.lastAuditDecision = 'uncreditable';
  state.lastAuditDecisionReason = String(ctx.reason || '');
}

function normalizedCouncilKey(entry) {
  if (!entry?.audit?.council) return '';
  const meta = entry.audit.councilMeta || {};
  const members = Array.isArray(meta.requestedMembers)
    ? [...new Set(meta.requestedMembers.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))].sort()
    : [];
  return JSON.stringify({
    members,
    tier: String(entry.audit.tier || '').trim().toLowerCase(),
    tierOverride: String(meta.tierOverride || '').trim().toLowerCase(),
    forceReflex: Boolean(meta.forceReflex),
  });
}

export function enqueuePendingBackgroundAudit(state, entry) {
  if (!Array.isArray(state.pendingBackgroundAudits)) state.pendingBackgroundAudits = [];
  const existing = state.pendingBackgroundAudits.find(e => e && e.taskId === entry.taskId);
  if (existing) {
    // A task id identifies one background task. A second entry for the same task with another audited
    // target or auditor would make the reconciliation apply one task's result to another operation's
    // snapshot, so it is refused and stays visible instead of replacing the first entry.
    // Two councils omit provider/tier: compare canonical councilMeta and fail closed when missing.
    const bothCouncil = Boolean(existing.audit?.council) && Boolean(entry.audit?.council);
    const sameCouncil =
      bothCouncil &&
      Boolean(existing.audit?.councilMeta) &&
      Boolean(entry.audit?.councilMeta) &&
      normalizedCouncilKey(existing) === normalizedCouncilKey(entry);
    const sameSingle =
      !existing.audit?.council &&
      !entry.audit?.council &&
      Boolean(existing.audit?.provider) &&
      Boolean(existing.audit?.tier) &&
      existing.audit?.provider === entry.audit?.provider &&
      existing.audit?.tier === entry.audit?.tier;
    const sameIdentity =
      existing.target?.root === entry.target?.root &&
      existing.target?.rev === entry.target?.rev &&
      (bothCouncil ? sameCouncil : sameSingle);
    if (!sameIdentity) {
      recordUncreditableAudit(state, entry.audit || {}, {
        origin: entry.auditOrigin,
        reason: 'task-id-collision',
        stepIdx: Number(entry.stepIdx || 0),
      });
      // A refused entry is a decision like any other: telemetry must be able to tell it apart
      // without re-deriving it from the audit text.
      state.lastAuditDecision = 'uncreditable';
      state.lastAuditDecisionReason = 'task-id-collision';
      return false;
    }
    return true;
  }
  state.pendingBackgroundAudits = [...state.pendingBackgroundAudits, entry].slice(-MAX_PENDING_BG_AUDITS);
  return true;
}

// The auditor a finished background task names in its own result. A result that names MiniMax is
// this brain's own verdict and is never credited from the reconciliation path.
function auditorNamedInOutput(text, policy) {
  const m = /"auditor"\s*:\s*"([^"]+)"/i.exec(String(text || ''));
  const named = m ? String(m[1]).trim() : '';
  if (!named || Object.hasOwn(Object.prototype, named)) return '';
  if (/^(?:minimax|mcode)$/i.test(named)) return '';
  if (!Array.isArray(policy?.verifiers) || !policy.verifiers.includes(named)) return '';
  return named;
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
    if (entry.outputAttribution && entry.outputAttribution !== 'attributable') {
      // A banner that could not be attributed may still name its auditor once the task finishes (both
      // on ok votes and on transport failures, F-01). A self-audit is never credited, and an output
      // that names no auditor stays uncreditable.
      const named = String(entry.outputAttributionReason || '') !== 'self-audit'
        ? auditorNamedInOutput(res.outputText, policy)
        : '';
      // The tier and the audited target of the queued entry belong to the command that produced the
      // banner. A result that names a different auditor would inherit both, so it is never credited.
      const queuedProvider = String(entry.audit?.provider || '');
      const namedMismatch = Boolean(named) && Boolean(queuedProvider) && named !== queuedProvider;
      if (named && !namedMismatch) {
        entry.audit = { ...(entry.audit || {}), provider: named, isBrainAudit: true };
      } else {
        // The banner could not be attributed when it was queued: the result must never be credited,
        // but it must stay visible in telemetry.
        const label = entry.audit?.council
          ? { provider: 'council', tier: 'pro', detail: 'council --symmetric' }
          : {
              provider: entry.audit?.provider || 'council',
              tier: entry.audit?.tier || 'pro',
              detail: entry.audit?.detail,
              isBrainAudit: Boolean(entry.audit?.isBrainAudit),
            };
        recordUncreditableAudit(state, label, {
          origin: entry.auditOrigin,
          reason: namedMismatch ? 'unattributable-auditor-mismatch' : String(entry.outputAttributionReason || 'unattributable'),
          stepIdx: Number(entry.stepIdx || 0),
        });
        continue;
      }
    }
    const outInfo = { provided: true, text: res.outputText || '' };
    const snap = entry.target || null;
    const stepIdx = Number(entry.stepIdx || 0);
    const prevProMut = Number(entry.prevProMut ?? state.lastProMutationStep ?? 0);
    const prevProAudit = Number(entry.prevProAudit ?? Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0)));

    if (entry.audit?.council) {
      if (!res.ok) {
        // Still extract M-SYNTH-01 coverage when a background council exits nonzero (e.g. --enforce-coverage).
        if (res.outputText && String(res.outputText).trim()) {
          const failedEval = evaluateCouncilOutput(entry.audit.councilMeta, res.outputText, policy);
          if (failedEval.synthesisCoverage && !failedEval.synthesisCoverage.pass) {
            recordPendingCouncilCoverage(state, failedEval.synthesisCoverage, failedEval.envelopeSha256, `bg:${entry.taskId}`);
          }
        }
        applyAuditOutcome(state, policy, { provider: 'council', tier: 'pro' }, outInfo, {
          hasError: true, stepIdx, snap, prevProMut, prevProAudit, origin: entry.auditOrigin,
        });
      } else {
        const evaluated = evaluateCouncilOutput(entry.audit.councilMeta, res.outputText, policy);
        if (evaluated.synthesisCoverage && !evaluated.synthesisCoverage.pass) {
          recordPendingCouncilCoverage(state, evaluated.synthesisCoverage, evaluated.envelopeSha256, `bg:${entry.taskId}`);
        }
        const councilAudit = { provider: 'council', tier: 'pro', detail: 'council --symmetric' };
        if (evaluated.blocked) {
          applyAuditOutcome(state, policy, { ...councilAudit, blocked: true }, outInfo, {
            hasError: false, stepIdx, snap, prevProMut, prevProAudit, origin: entry.auditOrigin,
          });
        } else if (!evaluated.ok) {
          // An unusable council envelope must stay visible: it is neither a vote nor a failure.
          recordUncreditableAudit(state, councilAudit, {
            origin: entry.auditOrigin, reason: evaluated.reason || 'unusable-council-output', stepIdx,
          });
        } else {
          if (evaluated.audits.length === 0) {
            recordUncreditableAudit(state, councilAudit, {
              origin: entry.auditOrigin, reason: 'no-identifiable-output', stepIdx,
            });
          }
          for (const a of evaluated.audits) {
            if (a.uncreditableReason) {
              recordUncreditableAudit(state, a, {
                origin: entry.auditOrigin, reason: a.uncreditableReason, stepIdx,
              });
              continue;
            }
            applyAuditOutcome(state, policy, a, outInfo, {
              hasError: false,
              stepIdx,
              snap,
              prevProMut,
              prevProAudit,
              origin: entry.auditOrigin,
              denyPositiveCredit: Boolean(entry.denyPositiveCredit),
              denyPositiveCreditReason: String(entry.denyPositiveCreditReason || ''),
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
    const stratum0Fallback = Boolean(effectiveAudit.isBrainAudit && isStratum0OnlyOutput(res.outputText));
    applyAuditOutcome(state, policy, effectiveAudit, outInfo, {
      hasError: !res.ok || stratum0Fallback,
      stepIdx,
      snap,
      prevProMut,
      prevProAudit,
      origin: entry.auditOrigin,
      denyPositiveCredit: Boolean(entry.denyPositiveCredit),
      denyPositiveCreditReason: String(entry.denyPositiveCreditReason || ''),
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

function sanitizeAuditId(rawId) {
  const s = String(rawId || '').trim();
  if (!s || /[/\\\0]/.test(s) || s === '.' || s === '..' || !/^[A-Za-z0-9._-]{3,128}$/.test(s)) {
    throw new Error(`Invalid audit_id: ${s}`);
  }
  return s;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
}

/**
 * Pillar D: Persist an async audit request BEFORE launch so background tasks (>10s)
 * cannot be credited by exit-0 or transcript scraping alone.
 */
export function persistAuditRequest(state, {
  audit_id,
  workspace_id,
  evidence_digest,
  tier = 'frontier',
  adapter = '',
  family = '',
  receiptDir = RECEIPTS_DIR,
} = {}) {
  const safeId = sanitizeAuditId(audit_id);
  const req = {
    audit_id: safeId,
    workspace_id: String(workspace_id || '').trim(),
    evidence_digest: String(evidence_digest || '').trim(),
    tier: String(tier || 'frontier').trim().toLowerCase(),
    adapter: String(adapter || '').trim(),
    family: String(family || '').trim().toLowerCase(),
    status: 'in_progress',
    requested_at: new Date().toISOString(),
  };
  if (state && typeof state === 'object') {
    if (!Array.isArray(state.pendingAuditRequests)) state.pendingAuditRequests = [];
    const existing = state.pendingAuditRequests.find((r) => r && r.audit_id === safeId);
    if (existing) {
      const sameReq =
        sameAuditedRoot(existing.workspace_id, req.workspace_id) &&
        existing.evidence_digest === req.evidence_digest &&
        existing.adapter === req.adapter &&
        existing.tier === req.tier;
      if (!sameReq) {
        return { ...existing, refused: true, reason: 'audit-id-collision' };
      }
      return existing;
    }
    state.pendingAuditRequests = [...state.pendingAuditRequests, req].slice(-40);
  }
  if (receiptDir) {
    // F03 (I5/I10): Remove any stale receipt file for this audit_id before launching a new request.
    try { fs.unlinkSync(path.join(receiptDir, `${safeId}.receipt.json`)); } catch {}
    writeJsonAtomic(path.join(receiptDir, `${safeId}.request.json`), req);
  }
  return req;
}

/**
 * Pillar D: Write an atomic digest-bound receipt upon audit completion.
 */
export function writeAtomicAuditReceipt(receipt, { receiptDir = RECEIPTS_DIR } = {}) {
  if (!receipt || typeof receipt !== 'object') {
    throw new Error('Receipt must be an object');
  }
  const safeId = sanitizeAuditId(receipt.audit_id);
  const normalized = {
    audit_id: safeId,
    workspace_id: String(receipt.workspace_id || '').trim(),
    evidence_digest: String(receipt.evidence_digest || '').trim(),
    tier: String(receipt.tier || '').trim().toLowerCase(),
    adapter: String(receipt.adapter || '').trim(),
    family: String(receipt.family || '').trim().toLowerCase(),
    verdict: String(receipt.verdict || '').trim().toUpperCase(),
    finished_at: String(receipt.finished_at || new Date().toISOString()),
  };
  if (!normalized.workspace_id || !normalized.evidence_digest || !normalized.adapter || !normalized.family || !normalized.verdict) {
    throw new Error('Receipt missing required fields (workspace_id, evidence_digest, adapter, family, verdict)');
  }
  const receiptPath = path.join(receiptDir, `${safeId}.receipt.json`);
  writeJsonAtomic(receiptPath, normalized);
  return { receiptPath, receipt: normalized };
}

/**
 * Pillar D: Reconcile persisted async audit requests strictly against atomic digest-bound receipts.
 * - `in_progress` requests (no atomic receipt yet) are NEVER credited.
 * - Any 1-byte workspace change after snapshot invalidates the receipt (`toctou-digest-mismatch`).
 * - Workspace mismatch, corrupt JSON, or non-positive verdicts fail closed.
 */
export function reconcileAuditReceipts(state, policy, currentSnap, { receiptDir = RECEIPTS_DIR } = {}) {
  const credited = [];
  const rejected = [];
  const stillPending = [];
  if (!state || typeof state !== 'object' || !Array.isArray(state.pendingAuditRequests) || state.pendingAuditRequests.length === 0) {
    return { credited, rejected, pending: stillPending };
  }
  if (!Array.isArray(state.auditReceipts)) state.auditReceipts = [];
  const writerFamily = resolveWriterFamily(policy);

  for (const req of state.pendingAuditRequests) {
    if (!req || typeof req.audit_id !== 'string') continue;
    let safeId;
    try {
      safeId = sanitizeAuditId(req.audit_id);
    } catch {
      rejected.push({ audit_id: String(req.audit_id || ''), reason: 'invalid-audit-id' });
      continue;
    }
    const receiptPath = path.join(receiptDir, `${safeId}.receipt.json`);
    if (!fs.existsSync(receiptPath)) {
      // Still in_progress — NEVER credit on exit-0 or transcript scraping alone.
      stillPending.push(req);
      continue;
    }
    let receipt = null;
    try {
      const st = fs.lstatSync(receiptPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        rejected.push({ audit_id: safeId, reason: 'invalid-receipt-file' });
        continue;
      }
      receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    } catch {
      rejected.push({ audit_id: safeId, reason: 'corrupt-receipt' });
      continue;
    }

    if (!receipt || typeof receipt !== 'object' || receipt.audit_id !== safeId) {
      rejected.push({ audit_id: safeId, reason: 'audit-id-mismatch' });
      continue;
    }
    if (
      !sameAuditedRoot(receipt.workspace_id, req.workspace_id) ||
      (currentSnap?.root && !sameAuditedRoot(receipt.workspace_id, currentSnap.root))
    ) {
      rejected.push({ audit_id: safeId, reason: 'workspace-mismatch' });
      continue;
    }
    // TOCTOU protection: receipt digest MUST match both request snapshot AND current workspace digest.
    const currentDigest = String(currentSnap?.rev || '').trim();
    if (
      !receipt.evidence_digest ||
      receipt.evidence_digest !== req.evidence_digest ||
      (currentDigest && receipt.evidence_digest !== currentDigest)
    ) {
      rejected.push({ audit_id: safeId, reason: 'toctou-digest-mismatch' });
      continue;
    }

    const fam = String(receipt.family || policy?.families?.[receipt.adapter] || '').trim().toLowerCase();
    if (!fam || fam === writerFamily) {
      rejected.push({ audit_id: safeId, reason: 'self-or-missing-family' });
      continue;
    }

    const verdict = String(receipt.verdict || '').trim().toUpperCase();
    if (/^(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES)$/.test(verdict)) {
      rejected.push({ audit_id: safeId, reason: 'blocking-verdict' });
      const vetoDigest = currentDigest || receipt.evidence_digest;
      state.auditReceipts = state.auditReceipts.filter((r) => {
        if (!r || typeof r !== 'object') return false;
        const sameCandidate = sameAuditedRoot(r.workspace_id, receipt.workspace_id) && r.evidence_digest === vetoDigest;
        // F02 (I11): Also invalidate prompt-obligation receipts bound to this workspace_revision on async veto.
        const samePromptOb =
          state.auditObligation?.source === 'prompt' &&
          (!state.auditObligation.workspace_root || sameAuditedRoot(state.auditObligation.workspace_root, receipt.workspace_id)) &&
          (!state.auditObligation.workspace_revision || state.auditObligation.workspace_revision === vetoDigest) &&
          r.obligation_id &&
          r.obligation_id === state.auditObligation.obligation_id;
        return !sameCandidate && !samePromptOb;
      });
      // F04 (I10/I18): Avoid double-counting rejectedRounds when the transcript channel already recorded this veto.
      if (!state.roundCap || state.roundCap.lastRevision !== vetoDigest || state.roundCap.lastVerdict !== 'REJECT') {
        recordAuditRound(state, { verdict: 'veto', revision: vetoDigest });
      }
      continue;
    }
    if (!/^(?:PASS|APPROVE|APPROVED|OK)$/.test(verdict)) {
      rejected.push({ audit_id: safeId, reason: 'non-positive-verdict' });
      continue;
    }

    // F03 (I16): A receipt (especially after failover) MUST declare its own valid tier; never inherit req.tier.
    const declaredReceiptTier = String(receipt.tier || '').trim().toLowerCase().replace(/^auto:/, '');
    if (!declaredReceiptTier || TIER_RANK[declaredReceiptTier] === undefined) {
      rejected.push({ audit_id: safeId, reason: 'failover-provenance-unknown' });
      continue;
    }
    const normTier = declaredReceiptTier;
    const accepted = {
      audit_id: safeId,
      workspace_id: receipt.workspace_id,
      evidence_digest: receipt.evidence_digest,
      tier: normTier,
      adapter: String(receipt.adapter || req.adapter || ''),
      family: fam,
      verdict,
      finished_at: String(receipt.finished_at || new Date().toISOString()),
    };

    const existingIdx = state.auditReceipts.findIndex((r) => r && r.audit_id === safeId);
    if (existingIdx >= 0) {
      state.auditReceipts[existingIdx] = accepted;
    } else {
      state.auditReceipts = [...state.auditReceipts, accepted].slice(-40);
    }
    credited.push(accepted);
  }

  state.pendingAuditRequests = stillPending;
  return { credited, rejected, pending: stillPending };
}

/**
 * Pillar A: Evaluate whether the persisted `state.auditObligation` is satisfied
 * by digest-bound atomic receipts (or matching verified provider votes) meeting the tier floor.
 */
export function evaluateAuditObligationSatisfaction(state, policy, currentSnap) {
  const ob = state?.auditObligation;
  if (!ob || typeof ob !== 'object' || !ob.tier || ob.tier === 'none') {
    return { active: false, satisfied: true, requiredTier: 'none', minFamilies: 0, verifiedFamilies: [], count: 0, obligation: null };
  }
  const reqTier = String(ob.tier).trim().toLowerCase();
  const reqRank = TIER_RANK[reqTier] ?? 2;
  const minFamilies = Math.max(1, Number(ob.min_families || policy?.minIndependentVerifiers || 2));
  const writerFamily = resolveWriterFamily(policy);
  const hasMutations = Number(state.lastMutationStep || 0) > 0 || Number(state.lastProMutationStep || 0) > 0 || ob.source === 'mutation';
  // F04 (I6): Unresolvable currentSnap on a mutating obligation MUST fail closed (never reuse stale digest).
  if (hasMutations && (!currentSnap || !currentSnap.root || !currentSnap.rev)) {
    return {
      active: true,
      satisfied: false,
      reason: 'unresolvable-snapshot',
      requiredTier: reqTier,
      minFamilies,
      verifiedFamilies: [],
      count: 0,
      obligation: ob,
    };
  }
  // F02/F05 (I5/I11/I17): If obligation is bound to a specific workspace_root, currentSnap (when present) must match it.
  const requiredRoot = String(ob.workspace_root || (hasMutations ? currentSnap?.root : '') || '').trim();
  if (requiredRoot && currentSnap?.root && !sameAuditedRoot(currentSnap.root, requiredRoot)) {
    return {
      active: true,
      satisfied: false,
      reason: 'obligation-workspace-mismatch',
      requiredTier: reqTier,
      minFamilies,
      verifiedFamilies: [],
      count: 0,
      obligation: ob,
    };
  }
  // F04 (I6/I11): If obligation is bound to a workspace_revision (including structural prompt obligations),
  // fail closed when currentSnap is missing or its revision no longer matches.
  if (ob.workspace_revision && (!currentSnap || !currentSnap.rev || currentSnap.rev !== ob.workspace_revision)) {
    return {
      active: true,
      satisfied: false,
      reason: 'obligation-revision-stale-or-unresolvable',
      requiredTier: reqTier,
      minFamilies,
      verifiedFamilies: [],
      count: 0,
      obligation: ob,
    };
  }
  const expectedDigest = hasMutations ? String(currentSnap.rev) : String(ob.evidence_digest || '');

  const verifiedFamilies = new Set();
  for (const r of Array.isArray(state.auditReceipts) ? state.auditReceipts : []) {
    if (!r || typeof r !== 'object') continue;
    const verdict = String(r.verdict || '').trim().toUpperCase();
    if (!/^(?:PASS|APPROVE|APPROVED|OK)$/.test(verdict)) continue;
    const fam = String(r.family || policy?.families?.[r.adapter] || '').trim().toLowerCase();
    if (!fam || fam === writerFamily) continue;
    const rRank = TIER_RANK[String(r.tier || '').trim().toLowerCase()];
    if (rRank === undefined || rRank < reqRank) continue;
    if (expectedDigest && String(r.evidence_digest || '') !== expectedDigest) continue;
    if (requiredRoot && (!r.workspace_id || !sameAuditedRoot(r.workspace_id, requiredRoot))) continue;
    verifiedFamilies.add(fam);
  }

  const list = [...verifiedFamilies];
  return {
    active: true,
    satisfied: list.length >= minFamilies,
    requiredTier: reqTier,
    minFamilies,
    verifiedFamilies: list,
    count: list.length,
    obligation: ob,
  };
}
