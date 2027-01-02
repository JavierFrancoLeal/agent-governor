// Pluggable execution adapters for Brain Coordinator.
// Resolves models dynamically via models.mjs (auto:reflex | auto:standard | auto:frontier)
// and reads DSH overlays from ~/.brain-coordinator/overlays/ (decoupled from ~/.gemini/config/).
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readlinkSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inferFamilyFromModel, resolveModelForAdapter, resolveVibeFromCatalog } from './models.mjs';
import { classifyAdapterError, detectCreditExhaustion, resolveGovernorHome } from './health.mjs';
import { loadRecordedQuotas, resolveHostStatePaths } from './host-state.mjs';
import { completeQuotaCall, markQuotaExhausted, reserveQuotaCall } from './quota-governor.mjs';
import { resolveBinaryByBin } from './drivers/index.mjs';

const activeSubprocesses = new Set();

// Terminate every adapter process tree currently owned by this CLI process. Used by
// brain audit's SIGINT/SIGTERM handler so the exclusive audit lock is not released while
// a detached child auditor is still consuming quota or reading the worktree.
export function terminateActiveSubprocesses(signal = 'SIGKILL') {
  for (const child of [...activeSubprocesses]) {
    if (process.platform !== 'win32' && Number.isSafeInteger(child.pid) && child.pid > 1) {
      try { process.kill(-child.pid, signal); continue; } catch {}
    }
    try { child.kill(signal); } catch {}
  }
}

// Horizontal Adapter Contract v2: explicit capability matrix so any caller or UI can probe
// runtime limits and tool-calling shape without hardcoding vendor assumptions.
export const ADAPTER_CAPABILITIES = Object.freeze({
  antigravity: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: true, supportsDiffReview: false, maxTurns: 0, timeoutSec: 600 }),
  codex: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: true, supportsDiffReview: false, maxTurns: 0, timeoutSec: 600 }),
  dsh: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: true, supportsDiffReview: false, maxTurns: 0, timeoutSec: 600 }),
  claude: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: true, supportsDiffReview: false, maxTurns: 0, timeoutSec: 600 }),
  vibe: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: true, supportsDiffReview: false, maxTurns: 10, timeoutSec: 90 }),
  mcode: Object.freeze({ supportsNoPtc: true, supportsStructuredJson: true, supportsFileRead: true, supportsDiffReview: true, maxTurns: 0, timeoutSec: 600 }),
  kimi: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: false, supportsDiffReview: true, maxTurns: 0, timeoutSec: 240 }),
  ember: Object.freeze({ supportsNoPtc: false, supportsStructuredJson: false, supportsFileRead: false, supportsDiffReview: false, maxTurns: 1, timeoutSec: 120 }),
});

export function getAdapterContract(appOrSpec) {
  const key = typeof appOrSpec === 'string'
    ? appOrSpec.trim().toLowerCase()
    : String(appOrSpec?.app || '').trim().toLowerCase();
  const base = ADAPTER_CAPABILITIES[key] || {
    supportsNoPtc: false,
    supportsStructuredJson: false,
    supportsFileRead: false,
    supportsDiffReview: false,
    maxTurns: 0,
    timeoutSec: 600,
  };
  return { app: key || 'unknown', ...base };
}

// Parse `beta.ptc` from MiniMax's config.yaml with zero external dependencies.
// Handles both block-style (`beta:\n  ptc: true`) and flow-style (`beta: { ptc: true }`).
export function readMinimaxBetaPtc(configPath = process.env.MINIMAX_CONFIG_PATH || join(homedir(), '.minimax', 'config.yaml')) {
  try {
    if (!existsSync(configPath)) return null;
    const lines = readFileSync(configPath, 'utf8').split(/\r?\n/);
    let betaIndent = -1;
    for (const raw of lines) {
      const stripped = raw.replace(/\s+#.*$/, '');
      if (!stripped.trim() || stripped.trimStart().startsWith('#')) continue;
      const indent = stripped.length - stripped.trimStart().length;
      const flow = stripped.match(/^\s*beta\s*:\s*\{([^}]*)\}\s*$/i);
      if (flow) {
        const pm = flow[1].match(/(?:^|,)\s*["']?ptc["']?\s*:\s*(true|false)\s*(?:,|$)/i);
        if (pm) return pm[1].toLowerCase() === 'true';
        continue;
      }
      if (/^\s*beta\s*:\s*$/.test(stripped)) {
        betaIndent = indent;
        continue;
      }
      if (betaIndent >= 0) {
        if (indent <= betaIndent) {
          betaIndent = -1;
          continue;
        }
        const m = stripped.match(/^\s+["']?ptc["']?\s*:\s*(true|false)\s*$/i);
        if (m) return m[1].toLowerCase() === 'true';
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function detectMinimaxPtcConflict({
  configPath = process.env.MINIMAX_CONFIG_PATH || join(homedir(), '.minimax', 'config.yaml'),
  env = process.env,
} = {}) {
  const strictNoPtc = env?.MINIMAX_STRICT_NO_PTC !== '0';
  const betaPtc = readMinimaxBetaPtc(configPath);
  const conflict = Boolean(strictNoPtc && betaPtc === true);
  return {
    conflict,
    strictNoPtc,
    betaPtc,
    configPath,
    message: conflict
      ? `[PREFLIGHT FAIL-FAST — PTC CONFLICT] ${configPath} sets beta.ptc: true while MINIMAX_STRICT_NO_PTC !== '0'. ` +
        `MiniMax Desktop will hide direct tools (bash/read/edit/write/task_output) and the hook will deny every run_code call. ` +
        `Fix: set beta.ptc: false in ${configPath} or launch CLI via mcode --no-ptc.`
      : '',
  };
}

const UNPERFORMED_REVIEW_RE = /^\s*review could not be performed\s*[:.—-]/i;
const UNPERFORMED_REASON_RE = /(?:every read-only investigation path was denied|no file content,\s*git diff,\s*or test output could be inspected|could not inspect any (?:file|diff|change))/i;

function isUnperformedReviewSummary(summary) {
  const s = String(summary || '');
  return UNPERFORMED_REVIEW_RE.test(s) && UNPERFORMED_REASON_RE.test(s);
}

function collectRepoDiffForMinimax(root, maxBytes = 120_000) {
  const probe = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (probe.error) {
    return { status: '', diff: '', truncated: true, untrackedCount: 0 };
  }
  if (probe.status !== 0 || String(probe.stdout || '').trim() !== 'true') {
    // Plain (non-git) workspace: there is no git diff to collect; the audit prompt already
    // carries the plain_diff payload, so this is not a truncated git diff.
    return { status: '', diff: '', truncated: false, untrackedCount: 0 };
  }
  let gitError = null;
  const runGit = (gitArgs) => {
    const res = spawnSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (res.error || res.status !== 0) {
      gitError = gitError || res.error?.message || `git ${gitArgs[0]} exited ${res.status}`;
      return '';
    }
    return res.status === 0 ? String(res.stdout || '') : '';
  };
  const status = runGit(['status', '--short']).trim();
  // Include both staged (HEAD→index) and unstaged (index→worktree) changes: `git diff HEAD`
  // alone omits a staged change whose worktree copy was reverted and would audit a partial diff.
  const stagedDiff = runGit(['diff', '--cached']);
  const unstagedDiff = runGit(['diff']);
  const diff = [stagedDiff, unstagedDiff].filter((part) => part.trim()).join('\n');

  // Include untracked files so brand-new modules are never blind spots in diff-file fallback (P1-3).
  const untrackedRaw = runGit(['ls-files', '--others', '--exclude-standard', '-z']);
  const untrackedFiles = untrackedRaw.split('\0').filter((s) => s.length > 0);
  const chunks = diff ? [diff] : [];
  let used = diff.length;
  let truncatedBySkip = false;
  for (const rel of untrackedFiles) {
    if (used >= maxBytes) {
      truncatedBySkip = true;
      break;
    }
      const abs = join(root, rel);
      try {
        const st = lstatSync(abs);
        // Never follow untracked symlinks (P1-2 exfiltration guard) or read huge files into memory.
        if (st.isSymbolicLink() || !st.isFile()) {
          let linkTarget = '';
          if (st.isSymbolicLink()) {
            try { linkTarget = ` -> ${readlinkSync(abs)}`; } catch { linkTarget = ' -> <unreadable>'; }
          }
          const note = `\n# untracked ${st.isSymbolicLink() ? 'symlink' : 'non-regular file'} (not followed): ${rel}${linkTarget}\n`;
          if (used + note.length > maxBytes) truncatedBySkip = true;
          else { chunks.push(note); used += note.length; }
          continue;
        }
        if (st.size > maxBytes * 2) {
          truncatedBySkip = true;
          continue;
        }
      const content = readFileSync(abs, 'utf8');
      const header = `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n`;
      const room = Math.max(0, maxBytes - used - header.length);
      const added = content.split(/\r?\n/).map((l) => `+${l}`).join('\n');
      if (added.length > room) truncatedBySkip = true;
      const slice = added.length > room ? added.slice(0, room) + '\n+... [file truncated]' : added;
      const block = header + slice + '\n';
      chunks.push(block);
      used += block.length;
    } catch {
      truncatedBySkip = true;
    }
  }
  const combined = chunks.join('');
  const truncated = Boolean(gitError) || truncatedBySkip || combined.length > maxBytes;
  const body = combined.length > maxBytes ? combined.slice(0, maxBytes) + '\n... [diff truncated]\n' : combined;
  return { status, diff: body, truncated, untrackedCount: untrackedFiles.length };
}

const MINIMAX_REVIEW_OUTPUT_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  required: ['type', 'verdict', 'summary', 'findings'],
  properties: {
    type: { type: 'string', const: 'review.result' },
    verdict: { type: 'string', enum: ['pass', 'changes_requested', 'inconclusive'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string' },
          blocking: { type: 'boolean' },
          title: { type: 'string' },
          location: { type: 'string' },
          detail: { type: 'string' },
        },
      },
    },
  },
});

const MINIMAX_COUNCIL_OUTPUT_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'horizon_risks', 'claims', 'assumptions'],
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'CONCERN', 'BLOCK'] },
    horizon_risks: { type: 'array', items: { type: 'string' } },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'number' },
          severity: { type: 'string' },
          falsifiable_check: { type: 'string' },
        },
      },
    },
    assumptions: { type: 'array', items: { type: 'string' } },
  },
});

export function buildMinimaxDiffReviewPrompt({ root, status = '', diff = '', prompt = '' } = {}) {
  return [
    String(prompt || 'Independent cross-family read-only audit (CLEAN-ROOM SILO). Inspect the diff.').trim(),
    '',
    'NOTE: `mcode exec review` does not expose `--no-ptc` and PTC is disabled.',
    'Review the unified git diff provided below directly without calling `run_code`.',
    'Return ONLY a single JSON object matching the review.result schema:',
    '{"type":"review.result","verdict":"pass"|"changes_requested"|"inconclusive","summary":"...","findings":[]}',
    'Do NOT write free-text VERDICT lines inside summary.',
    '',
    `Repository: ${root}`,
    status ? `Git status:\n${status}` : 'Git status: (clean or unavailable)',
    '',
    'Unified diff:',
    '```diff',
    diff || '(no uncommitted diff)',
    '```',
  ].join('\n');
}

function localBin(name) {
  const resolved = resolveBinaryByBin(name, { homeDir: homedir(), env: process.env });
  if (resolved) return resolved;
  const res = spawnSync('which', [name], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : '';
}

export function parseAgyUsageOutput(text) {
  const windows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.split('\t').map((part) => part.trim());
    if (parts.length < 3 || !parts[0] || !parts[1]) continue;
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(parts[2]);
    windows.push({
      scope: parts[0],
      window: parts[1],
      remainingPct: pctMatch ? Number(pctMatch[1]) : null,
      resetAt: parts[3] || null,
    });
  }
  return {
    windows,
    exhausted: windows.some((entry) => entry.remainingPct !== null && entry.remainingPct <= 0),
  };
}

export function probeAdapterQuota(adapterId, spec) {
  const app = String(spec?.app || '').toLowerCase();
  if (app !== 'antigravity') {
    return {
      source: 'unavailable',
      ok: true,
      windows: [],
      exhausted: false,
      note: `${String(adapterId || app || 'adapter')} CLI does not expose a real quota probe`,
    };
  }
  const bin = localBin('agy');
  if (!bin) {
    return { source: 'agy-usage', ok: false, windows: [], exhausted: false, error: 'agy binary not found' };
  }
  const res = spawnSync(bin, ['usage'], {
    encoding: 'utf8',
    timeout: 8000,
    maxBuffer: 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    return {
      source: 'agy-usage',
      ok: false,
      windows: [],
      exhausted: false,
      error: res.error?.message || `agy usage exited ${res.status}`,
    };
  }
  const parsed = parseAgyUsageOutput(res.stdout);
  return { source: 'agy-usage', ok: true, windows: parsed.windows, exhausted: parsed.exhausted };
}

// P4: `mcode exec review` builds its own reviewer prompt and ignores an appended instruction
// (verified: the review text never carried the requested verdict line), and a global
// --append-system-prompt makes the review fail with "code review result in an invalid format".
// The flag is therefore never passed. The verdict comes from the structured review.result that
// --output-format json returns, and deriveMinimaxVerdict only normalises what is already there: it
// is never produced by a second agent run (untrusted review text must not reach a process that
// could act on it), and the ledger already treats [P0]/[P1] as blocking, so the tracker must never
// see a PASS for a text that carries a blocking finding.
// Only a verdict line the adapter itself rendered can carry a verdict. Free text is never scanned: an
// inconclusive review that mentions an already fixed [P1], or a summary that prints its own FINDINGS
// heading, must not become a veto, and prose that merely ends in PASS must not become a vote.
// Blocking findings are decided on the structured review.result, never on rendered text.
// A line may start with any Unicode space, not only ASCII: the Core reads a verdict out of a line
// that begins with a non-breaking space, so the stripper must be at least as wide as the reader.
const POSITIVE_VERDICT_LINE = /^[^\S\n]*(?:#{1,6}[^\S\n]*|[-*+][^\S\n]*)?\*{0,2}(?:VERDICT|VEREDICTO)\*{0,2}[^\S\n]*:[^\S\n]*\*{0,2}[^\S\n]*(?:PASS|APPROVE|APPROVED|OK)\b/im;
const NEGATIVE_VERDICT_LINE = /^[^\S\n]*(?:#{1,6}[^\S\n]*|[-*+][^\S\n]*)?\*{0,2}(?:VERDICT|VEREDICTO)\*{0,2}[^\S\n]*:[^\S\n]*\*{0,2}[^\S\n]*(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES|CHANGES_REQUESTED)\b/im;
// Every line shape the Core can read a verdict out of: an explicit VERDICT/VEREDICTO line (any
// value, so neither a vote nor a veto can be smuggled) and a bare verdict token line, which the
// tracker accepts as a positive vote when it ends the text.
const CORE_READABLE_VERDICT_LINE =
  /^[^\S\n]*(?:#{1,6}[^\S\n]*|[-*+][^\S\n]*)?\*{0,2}(?:(?:VERDICT|VEREDICTO)\*{0,2}[^\S\n]*:[^\n]*|(?:PASS|APPROVE|APPROVED|OK|REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES|CHANGES_REQUESTED)\b[^\S\n]*\*{0,2}[^\S\n]*)$/gim;
// No approval phrase is recognised. Reading an approval out of free text produced false
// positives ("Not approved", "no blocking issues could be ruled out"), and a false positive here
// is a vote the ledger would count.

export function deriveMinimaxVerdict(reviewText) {
  const text = String(reviewText || '');
  if (!text.trim()) return text;
  // An explicit rejection line is final: normalizeMinimaxReview renders exactly one verdict line,
  // so nothing else may contradict it.
  if (NEGATIVE_VERDICT_LINE.test(text)) return text;
  // Never invent a vote and never invent a veto: text with no positive line is left exactly as the
  // adapter rendered it (including an explicit UNPARSED line, which the Core records as unparsed).
  if (!POSITIVE_VERDICT_LINE.test(text)) return text;
  // A positive line is final: the adapter already rejected any structured review whose findings carry
  // a blocking marker, and rendered text — including a FINDINGS heading the summary may print — is
  // never a verdict.
  return text;
}

// P4: `mcode exec review` never writes a verdict line into its text, but with --output-format json
// it returns a structured review.result carrying its own verdict field. That structured verdict is
// the auditor's own judgement, so it is rendered as the final VERDICT line the Core parses. Any
// other shape — prose, an envelope without a verdict, an unrecognised verdict — is rendered as
// VERDICT: UNPARSED, so the Core can never read a vote or a veto out of it.
export function normalizeMinimaxReview(raw) {
  const text = String(raw || '');
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const result = parsed && typeof parsed === 'object'
    ? (parsed.output && typeof parsed.output === 'object' ? parsed.output : parsed)
    : null;
  // Only the structured review.result can carry a verdict. Anything else is inconclusive.
  const structured = Boolean(result) && result.type === 'review.result' && typeof result.verdict === 'string';

  const findings = structured && Array.isArray(result.findings) ? result.findings : [];
  const blocking = findings.some((f) => {
    if (!f || typeof f !== 'object') return false;
    if (f.blocking === true) return true;
    // Any severity-shaped field counts: a finding may carry the level in severity, priority or
    // level, and reading only the first one let a P1 through as "high".
    // A marker inside any string field counts too: a finding whose title still carries [P1] is a
    // blocking finding the structured verdict must not be able to override.
    return Object.values(f).some((v) => typeof v === 'string' && (/^\s*P[01]\s*$/i.test(v) || /\[\s*P[01]\s*\]/i.test(v)));
  });
  const verdictText = structured ? String(result.verdict || '').trim() : '';
  const positive = /^(?:pass|approve|approved|ok)$/i.test(verdictText);
  const negative = /^(?:changes_requested|change_requested|request_changes|needs_changes|needs_change|reject|rejected|fail|failed|block|blocked)$/i.test(verdictText);
  const summary = structured ? String(result.summary || '').trim() : '';
  // Guard against false-green reviews: when MINIMAX_STRICT_NO_PTC=1 blocks run_code inside
  // `mcode exec review`, the reviewer can still emit verdict="pass" while opening its summary by
  // admitting the review could not be performed. Anchor to start of summary so a PASS that merely
  // quotes that message (e.g., discussing a regression test) stays PASS.
  const unperformed = /^\s*review could not be performed\s*[:.—-]/i.test(summary) &&
    /(?:every read-only investigation path was denied|no file content,\s*git diff,\s*or test output could be inspected|could not inspect any (?:file|diff|change))/i.test(summary);
  // An unrecognised or inconclusive verdict is never a veto and never a vote: it is rendered as
  // UNPARSED, so the Core records a refusal instead of erasing the votes other families already
  // cast for this candidate.
  // A blocking finding may only turn a positive verdict into a rejection: an inconclusive review
  // that reports a preliminary finding must never become a veto.
  const verdict = !structured ? 'UNPARSED' : (negative ? 'REJECT' : (positive ? (unperformed ? 'UNPARSED' : (blocking ? 'REJECT' : 'PASS')) : 'UNPARSED'));

  const parts = [];
  if (summary) parts.push(summary);
  if (findings.length) parts.push('FINDINGS:\n' + JSON.stringify(findings, null, 2));
  const body = parts.length ? parts.join('\n\n') : text;
  // The Core reads a verdict out of the review body and the ledger prefers a rejection over an
  // approval, so a verdict line quoted in the summary would override the structured verdict. Every
  // readable verdict line is removed and only the normalised one is rendered.
  const cleanBody = body.replace(CORE_READABLE_VERDICT_LINE, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  return (cleanBody ? cleanBody + '\n\n' : '') + 'VERDICT: ' + verdict;
}

function resolveDshOverlay(filename) {
  const candidates = [
    join(resolveGovernorHome(), 'overlays', filename),
    join(homedir(), '.brain-coordinator', 'overlays', filename),
    join(homedir(), '.dsh', 'overlays', filename),
    join(homedir(), '.gemini/config/skills/dsh-supervisor/overlays', filename),
  ];
  return candidates.find(p => existsSync(p)) || '';
}

function readDshOverlayModel(overlayPath) {
  if (!overlayPath || !existsSync(overlayPath)) return '';
  try {
    const raw = readFileSync(overlayPath, 'utf8');
    const re = /^\s*(?:["']model["']|model)\s*:\s*("(?:\\.|[^"\\\r\n])*"|'(?:''|[^'\r\n])*'|[^#\r\n]+)/gm;
    let last = '';
    for (let m = re.exec(raw); m; m = re.exec(raw)) {
      let val = m[1].trim();
      if (val.startsWith('"') && val.endsWith('"')) {
        try { val = JSON.parse(val); } catch { val = val.slice(1, -1); }
      } else if (val.startsWith("'") && val.endsWith("'")) {
        val = val.slice(1, -1).replace(/''/g, "'");
      }
      val = String(val).trim();
      if (val) last = val;
    }
    return last;
  } catch {
    return '';
  }
}

export function runSubprocess(bin, args, { cwd, input, env = {}, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const MAX_BUFFER = 16 * 1024 * 1024;
    const isWindows = process.platform === 'win32';
    const rawDepth = String(process.env.BRAIN_AUDITOR_DEPTH ?? '').trim();
    const baseDepth = rawDepth === '' ? 0 : Number(rawDepth);
    const childReadOnly = String(env?.BRAIN_AUDITOR_READONLY ?? process.env.BRAIN_AUDITOR_READONLY ?? '').trim();
    // Auditor recursion depth belongs to read-only children only. Executors are allowed
    // (and required by the Stop Guard) to request an independent audit; inheriting the
    // auditor depth would make invokeAdapter reject that audit as nested recursion.
    const nextDepth = childReadOnly === '0'
      ? 0
      : (Number.isFinite(baseDepth) && baseDepth >= 0 ? baseDepth + 1 : 1);
    const child = spawn(bin, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env, BRAIN_AUDITOR_DEPTH: String(nextDepth) },
      // A dedicated process group lets timeout/overflow kill the whole adapter tree, not
      // only the immediate child. Descendants of a failed auditor must never keep running
      // while a fallback adapter is granted authority.
      detached: !isWindows,
    });
    activeSubprocesses.add(child);

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let killTimer = null;
    let exitFlushTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (exitFlushTimer) clearTimeout(exitFlushTimer);
      activeSubprocesses.delete(child);
    };

    const signalProcessTree = (signal) => {
      let signalled = false;
      if (!isWindows && Number.isSafeInteger(child.pid) && child.pid > 1) {
        try {
          process.kill(-child.pid, signal);
          signalled = true;
        } catch {}
      }
      if (!signalled) {
        try { child.kill(signal); } catch {}
      }
    };

    const terminateChild = () => {
      signalProcessTree('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          signalProcessTree('SIGKILL');
        }, 2000);
        killTimer.unref?.();
      }
    };

    const fail = (msg, forcedClass = '') => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = new Error(msg);
      err.errorClass = forcedClass || classifyAdapterError(msg);
      err.quotaExhausted = err.errorClass === 'QUOTA_EXHAUSTED';
      err.modelUnavailable = err.errorClass === 'MODEL_DEPRECATED';
      err.failoverEligible = ['QUOTA_EXHAUSTED', 'RATE_LIMIT', 'OUTAGE_5XX', 'TIMEOUT', 'AUTH_ERROR', 'CORRUPT_OUTPUT'].includes(err.errorClass);
      reject(err);
    };

    const finish = (code, signal) => {
      if (settled) return;
      cleanup();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (timedOut) {
        fail(`Adapter process timed out after ${timeoutMs}ms`, 'TIMEOUT');
        return;
      }
      if (overflowed) {
        fail(`Adapter stdout exceeded maxBuffer (${MAX_BUFFER} bytes)`, 'CORRUPT_OUTPUT');
        return;
      }
      if (code !== 0) {
        const msg = stderr || stdout || `Adapter process exited with code ${code ?? signal}`;
        fail(msg);
        return;
      }
      if (!stdout) {
        fail('Empty adapter response', 'CORRUPT_OUTPUT');
        return;
      }
      settled = true;
      resolve(stdout);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) {
        overflowed = true;
        terminateChild();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_BUFFER) stderrChunks.push(chunk);
    });

    child.on('error', err => fail(err.message));

    // Guard against orphaned grandchildren holding stdout/stderr pipes open after child exits.
    child.on('exit', (code, signal) => {
      if (settled) return;
      // The immediate child is gone. Do not let a descendant from its process group
      // survive while we close the pipes and let runWithFallback proceed.
      signalProcessTree('SIGKILL');
      exitFlushTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(code, signal);
      }, 250);
      exitFlushTimer.unref?.();
    });

    child.on('close', (code, signal) => finish(code, signal));

    child.stdin.on('error', () => {});
    if (input !== undefined && input !== null) {
      child.stdin.end(String(input), 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

export function isAdapterAvailable(adapterId, spec) {
  if (!spec) return false;
  switch (spec.app) {
    case 'codex':
      return Boolean(localBin('codex'));
    case 'dsh':
      return Boolean(localBin('dsh'));
    case 'antigravity':
      return Boolean(localBin('agy'));
    case 'claude':
      return Boolean(localBin('claude'));
    case 'vibe':
      return Boolean(localBin('vibe'));
    case 'mcode':
      return Boolean(localBin('mcode'));
    case 'kimi':
      return Boolean(localBin(spec.bin || 'kimi'));
    case 'ollama':
      return Boolean(spec.baseUrl || process.env.OLLAMA_HOST || localBin('ollama'));
    case 'mlx':
      return Boolean(spec.baseUrl || process.env.MLX_BASE_URL);
    case 'openai-compat':
      return Boolean(spec.baseUrl);
    case 'generic-cli':
      return Boolean(spec.bin && localBin(spec.bin));
    case 'ember':
      return Boolean(process.env.OPENROUTER_API_KEY || process.env.EMBER_API_KEY);
    default:
      return false;
  }
}

export function buildVibeAuditPrompt({ prompt = '', vibeStatus = '', vibeDiff = '' } = {}) {
  const promptStr = String(prompt || '');
  const hasEmbeddedDiff = Boolean(String(vibeDiff || '').trim()) || promptStr.includes('"head_commit_diff"');
  const vibePromptParts = [
    hasEmbeddedDiff
      ? '[CLEAN-ROOM SILO: Do NOT call bash or any tools unless strictly necessary — the complete git status and unified diff are embedded verbatim below. Answer directly with concrete file:line findings and end with VERDICT: PASS or VERDICT: REJECT.]'
      : '[READ-ONLY TOOL NOTE: shell/bash is disabled in this silo. Inspect files directly using read_file only — do NOT call bash.]',
    '',
    promptStr,
    ...(vibeStatus ? ['', `Git status:\n${vibeStatus}`] : []),
    ...(String(vibeDiff || '').trim() ? ['', 'Unified diff:', '```diff', vibeDiff, '```'] : []),
  ];
  return vibePromptParts.join('\n');
}

export function buildAgyAuditPrompt({ prompt = '', agyStatus = '', agyDiff = '' } = {}) {
  const promptStr = String(prompt || '');
  const hasEmbeddedDiff = Boolean(String(agyDiff || '').trim()) || promptStr.includes('"head_commit_diff"');
  const agyPromptParts = [
    hasEmbeddedDiff
      ? '[CLEAN-ROOM SILO: Do NOT call shell, bash, or any tools — the complete git status and unified diff are embedded verbatim below. Answer directly with concrete file:line findings and end with VERDICT: PASS or VERDICT: REJECT.]'
      : '[READ-ONLY TOOL NOTE: do NOT call shell or bash tools; answer from the provided context.]',
    '',
    promptStr,
    ...(agyStatus ? ['', `Git status:\n${agyStatus}`] : []),
    ...(String(agyDiff || '').trim() ? ['', 'Unified diff:', '```diff', agyDiff, '```'] : []),
  ];
  return agyPromptParts.join('\n');
}

export function vibeThinkingFor(spec, tier = 'standard') {
  const family = String(spec?.family || '').toLowerCase();
  if (family === 'zai') {
    return String(tier || '').toLowerCase() === 'frontier' ? 'high' : 'low';
  }
  return String(tier || '').toLowerCase() === 'reflex' ? 'low' : '';
}

async function invokeAdapterCore(adapterId, spec, { mode, root, prompt, tier = 'frontier', writerToken = '' }) {
  if (!spec) throw new Error(`Unknown adapter spec: ${adapterId}`);
  const callerReadOnly = String(process.env.BRAIN_AUDITOR_READONLY ?? '').trim();
  const rawDepth = callerReadOnly === '0' ? '' : String(process.env.BRAIN_AUDITOR_DEPTH ?? '').trim();
  const currentDepth = rawDepth === '' ? 0 : Number(rawDepth);
  if (mode !== 'execute' && (rawDepth !== '' && (!Number.isFinite(currentDepth) || currentDepth >= 1))) {
    throw new Error(`RECURSIVE_AUDITOR_BLOCKED: nested read-only auditor invocation forbidden (depth=${rawDepth})`);
  }
  if (mode === 'execute' && callerReadOnly === '1') {
    const err = new Error('AUDITOR_WRITE_FORBIDDEN: read-only auditor invocation cannot execute writes');
    err.errorClass = 'UNSUPPORTED_REQUEST';
    err.notProviderFailure = true;
    err.failoverEligible = true;
    throw err;
  }
  if (mode === 'execute' && !spec.capabilities?.write) {
    throw new Error(`Adapter ${adapterId} is read-only and cannot execute writes`);
  }

  const resolved = resolveModelForAdapter(spec, tier);
  spec.actualModel = resolved.model || '';
  spec.actualTier = resolved.tier || tier;
  spec.actualEffort = resolved.effort || '';
  spec.effectiveFamily = inferFamilyFromModel(spec.actualModel, spec.family || '');

  if (spec.app === 'codex') {
    const bin = localBin('codex');
    if (!bin) throw new Error('codex binary not found');
    const effort = resolved.tier === 'reflex' ? 'low' : resolved.tier === 'standard' ? 'medium' : 'high';
    const sandbox = mode === 'execute' ? 'workspace-write' : 'read-only';
    const buildArgs = model => [
      'exec',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '-s',
      sandbox,
      '--ephemeral',
      ...(model ? ['-m', model] : []),
      '-c',
      `model_reasoning_effort=${effort}`,
      '-C',
      root,
      '-',
    ];
    const execOpts = {
      cwd: root,
      input: prompt,
      env: {
        DUAL_BRAIN_ORIGIN: 'brain-coordinator',
        BRAIN_AUDITOR_READONLY: mode === 'execute' ? '0' : '1',
        ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
      },
    };
    try {
      return await runSubprocess(bin, buildArgs(resolved.model), execOpts);
    } catch (err) {
      // Model-level fallback: if a cached slug became invalid/deprecated, retry using account default (omit -m).
      if (err.modelUnavailable && resolved.model) {
        const out = await runSubprocess(bin, buildArgs(null), execOpts);
        spec.actualModel = '';
        spec.actualTier = resolved.tier || tier;
        spec.actualEffort = effort;
        spec.effectiveFamily = 'openai';
        return out;
      }
      throw err;
    }
  }

  if (spec.app === 'dsh') {
    const bin = localBin('dsh');
    if (!bin) throw new Error('dsh binary not found');
    const explicitPin = Boolean(resolved.source === 'explicit-policy' && resolved.model && String(resolved.model).endsWith('.yml'));
    const overlayName =
      resolved.model && String(resolved.model).endsWith('.yml')
        ? String(resolved.model)
        : resolved.tier === 'reflex'
          ? 'flash.yml'
          : 'pro.yml';
    const overlay = resolveDshOverlay(overlayName);
    if (explicitPin && !overlay) {
      throw new Error(`Pinned DSH overlay not found: ${overlayName}`);
    }
    const perm = mode === 'execute' ? 'workspace-write' : 'read-only';
    const args = ['--profile', 'headless'];
    if (overlay) {
      args.push('--patch', overlay);
      spec.actualModel = readDshOverlayModel(overlay) || overlayName;
    } else {
      spec.actualModel = 'headless-default';
    }
    spec.effectiveFamily = inferFamilyFromModel(spec.actualModel, spec.family || 'deepseek');
    // In read-only audit/council mode, apply the Stratum-0 Cordis overlay (preferring
    // audit-pure-diff.yml when the full diff fits untruncated so deepseek-v4-pro finishes in 1
    // single turn instead of 13+ read loops; falling back to audit-readonly.yml when truncated or
    // empty) and embed git status + diff so DSH never spawns subagents or 100+ bash probes.
    let dshInput = prompt;
    if (mode !== 'execute') {
      const { status: dshStatus, diff: dshDiff, truncated: dshTruncated } = collectRepoDiffForMinimax(root);
      const usePureDiff = Boolean(dshDiff.trim() && !dshTruncated);
      const readonlyOverlay =
        (usePureDiff ? resolveDshOverlay('audit-pure-diff.yml') : null) ||
        resolveDshOverlay('audit-readonly.yml');
      if (readonlyOverlay) {
        args.push('--patch', readonlyOverlay);
        const readonlyModel = readDshOverlayModel(readonlyOverlay);
        if (readonlyModel) {
          spec.actualModel = readonlyModel;
          spec.effectiveFamily = inferFamilyFromModel(spec.actualModel, spec.family || 'deepseek');
        }
      }
      if (dshDiff.trim()) {
        const diffLabel = usePureDiff
          ? 'All tools are disabled; the git status and unified diff (unstaged/HEAD) are embedded below — answer directly in a single turn'
          : dshTruncated
            ? 'The git status and a truncated unified diff (120KB cap) are embedded below; use read/grep for any truncated or untracked files'
            : 'The git status and unified diff (unstaged/HEAD) are embedded below; use read/grep only if you need surrounding context';
        dshInput = [
          `[CLEAN-ROOM SILO: bash and subagents are disabled. ${diffLabel}, then return concise file:line findings and end with VERDICT: PASS or VERDICT: REJECT.]`,
          '',
          String(prompt || ''),
          ...(dshStatus ? ['', `Git status:\n${dshStatus}`] : []),
          '',
          dshTruncated ? 'Unified diff (truncated):' : 'Unified diff:',
          '```diff',
          dshDiff,
          '```',
        ].join('\n');
      }
    }
    args.push('--permission-mode', perm, '--approval-policy', 'never', '--add-dir', root, '-');
    return runSubprocess(bin, args, {
      cwd: root,
      input: dshInput,
      timeoutMs: mode !== 'execute' ? 300_000 : undefined,
      env: {
        DUAL_BRAIN_ORIGIN: 'brain-coordinator',
        BRAIN_AUDITOR_READONLY: mode === 'execute' ? '0' : '1',
        ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
      },
    });
  }

  if (spec.app === 'antigravity') {
    const bin = localBin('agy');
    if (!bin) throw new Error('agy binary not found');
    const agyMode = mode === 'execute' ? 'accept-edits' : 'plan';
    let agyPrompt = prompt;
    if (mode !== 'execute') {
      const { status: agyStatus, diff: agyDiff } = collectRepoDiffForMinimax(root, 900_000);
      agyPrompt = buildAgyAuditPrompt({ prompt, agyStatus, agyDiff });
    }
    const args = ['-p', agyPrompt, '--mode', agyMode];
    if (resolved.model) args.push('--model', resolved.model);
    return runSubprocess(bin, args, {
      cwd: root,
      env: {
        DUAL_BRAIN_ORIGIN: 'dsh',
        BRAIN_AGY_MODE: agyMode,
        BRAIN_AUDITOR_READONLY: mode === 'execute' ? '0' : '1',
        ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
      },
    });
  }

  if (spec.app === 'claude') {
    const bin = localBin('claude');
    if (!bin) throw new Error('claude binary not found');
    const args = mode !== 'execute' ? ['--permission-mode', 'plan', '-p', prompt] : ['-p', prompt];
    if (resolved.model) args.push('--model', resolved.model);
    return runSubprocess(bin, args, {
      cwd: root,
      env: {
        DUAL_BRAIN_ORIGIN: 'brain-coordinator',
        BRAIN_AUDITOR_READONLY: mode === 'execute' ? '0' : '1',
        ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
      },
    });
  }

  if (spec.app === 'vibe') {
    const bin = localBin('vibe');
    if (!bin) throw new Error('vibe binary not found');
    if (mode === 'execute') {
      throw new Error(`${adapterId} adapter is read-only in Brain Coordinator`);
    }
    const tmpPrompt = join(tmpdir(), `ag-vibe-prompt-${process.pid}-${randomUUID()}.txt`);
    const { status: vibeStatus, diff: vibeDiff } = collectRepoDiffForMinimax(root, 900_000);
    writeFileSync(
      tmpPrompt,
      buildVibeAuditPrompt({ prompt, vibeStatus, vibeDiff }),
      { encoding: 'utf8', mode: 0o600 },
    );
    const buildVibeArgs = (model) => {
      const a = [
        '--output',
        'text',
        '--approval-policy',
        'smart-approve',
        '--enabled-tools',
        'read_file',
        '--disabled-tools',
        'bash',
        '--disabled-tools',
        'file_system.bash',
        '--disabled-tools',
        'git_bash',
        '--disabled-tools',
        'powershell',
        '--disabled-tools',
        'write_file',
        '--disabled-tools',
        'edit',
        '--disabled-tools',
        'agents.spawn',
        '--disabled-tools',
        'web_fetch',
        '--disabled-tools',
        'web_search',
        '--max-turns',
        '10',
        '--time-limit',
        '90',
        '--workdir',
        root,
        '--prompt-file',
        tmpPrompt,
      ];
      const thinking = vibeThinkingFor(spec, resolved.tier);
      if (thinking) a.push('--thinking', thinking);
      if (model) a.push('--model', model);
      return a;
    };
    const vibeExecOpts = {
      cwd: root,
      timeoutMs: 110_000,
      env: {
        DUAL_BRAIN_ORIGIN: adapterId || 'mistral-vibe',
        BRAIN_AUDITOR_READONLY: '1',
      },
    };
    try {
      return await runSubprocess(bin, buildVibeArgs(resolved.model), vibeExecOpts);
    } catch (err) {
      // Self-healing fallback in council mode only (never silently swap models in audit mode,
      // preserving I16 exact model/tier attribution on audit verdicts).
      const zaiFamily = String(spec.family || '').toLowerCase() === 'zai';
      const familyModelRe = zaiFamily ? /^(?:zai|glm)/i : /^mistral-/i;
      const sameFamily = !resolved.model || familyModelRe.test(String(resolved.model));
      const msg = String(err?.message || '');
      if (mode === 'council' && sameFamily) {
        const availMatch = /Unknown model:[^\n]*?\.\s*Available:\s*([^\n]+)/i.exec(msg);
        if (availMatch) {
          const liveMistral = availMatch[1]
            .split(',')
            .map((s) => s.trim())
            .filter((id) => familyModelRe.test(id))
            .map((id) => ({ id }));
          const fallbackModel = resolveVibeFromCatalog(liveMistral, resolved.tier, { family: zaiFamily ? 'zai' : 'mistral' });
          if (fallbackModel && fallbackModel !== resolved.model) {
            try {
              return await runSubprocess(bin, buildVibeArgs(fallbackModel), vibeExecOpts);
            } catch (retryErr) {
              const retryMsg = String(retryErr?.message || '');
              const freeFallback = resolveVibeFromCatalog(liveMistral, 'reflex', { family: zaiFamily ? 'zai' : 'mistral' });
              if (/requires a plan upgrade|\[forbidden\]/i.test(retryMsg) && freeFallback && freeFallback !== fallbackModel) {
                return await runSubprocess(bin, buildVibeArgs(freeFallback), vibeExecOpts);
              }
              throw retryErr;
            }
          }
        }
        const freeDefault = zaiFamily ? 'zai-glm-5-3-flash' : 'mistral-5-0-nano';
        if (/requires a plan upgrade|\[forbidden\]/i.test(msg) && resolved.model !== freeDefault) {
          return await runSubprocess(bin, buildVibeArgs(freeDefault), vibeExecOpts);
        }
      }
      throw err;
    } finally {
      try { unlinkSync(tmpPrompt); } catch {}
    }
  }

  // The minimax verdict is derived at module level by deriveMinimaxVerdict(): no second agent
  // run ever sees the untrusted review text.

  if (spec.app === 'mcode') {
    const bin = localBin('mcode');
    if (!bin) throw new Error('mcode binary not found');
    const model = resolved.model || (resolved.tier === 'reflex' ? 'minimax/MiniMax-M3.1-Flash' : 'minimax/MiniMax-M4');
    const effort = resolved.tier === 'reflex' ? 'low' : resolved.tier === 'standard' ? 'medium' : 'high';
    const isCouncil = mode === 'council';
    const isAudit = mode !== 'execute' && !isCouncil;
    const strictNoPtc = process.env.MINIMAX_STRICT_NO_PTC !== '0';
    if (isCouncil) {
      // Blind First-Principles Co-Design mode: run `mcode exec --no-ptc` inside an isolated
      // empty clean-room directory so MiniMax-M4 can participate in architecture ideation
      // without touching any workspace file.
      const siloDir = mkdtempSync(join(tmpdir(), 'ag-minimax-council-'));
      try {
        const councilArgs = [
          'exec', '--no-ptc', '--cwd', siloDir,
          '--mode', 'lightweight',
          '--output-format', 'json',
          '--output-schema', MINIMAX_COUNCIL_OUTPUT_SCHEMA,
          '--permission', 'smart',
          '--max-steps', '2',
          '--model', model,
        ];
        if (!/MiniMax-M3(?:$|[^.])/i.test(model)) councilArgs.push('--effort', effort);
        councilArgs.push('--input', '-');
        return await runSubprocess(bin, councilArgs, {
          cwd: siloDir,
          input: String(prompt || ''),
          timeoutMs: Math.max(60_000, Number(process.env.MINIMAX_COUNCIL_TIMEOUT_MS) || 360_000),
          env: {
            DUAL_BRAIN_ORIGIN: 'minimax',
            BRAIN_AUDITOR_READONLY: '1',
          },
        });
      } finally {
        try { rmSync(siloDir, { recursive: true, force: true }); } catch {}
      }
    }
    const runDiffFileFallback = async (auditPrompt) => {
      const { status, diff, truncated } = collectRepoDiffForMinimax(root, 500_000);
      if (truncated) {
        const err = new Error('MINIMAX_DIFF_TRUNCATED: unified diff was incomplete or exceeded limit; refusing incomplete audit');
        err.errorClass = 'UNSUPPORTED_REQUEST';
        err.failoverEligible = true;
        err.notProviderFailure = true;
        throw err;
      }
      // Run the fallback auditor in an isolated empty clean-room directory so direct tools
      // enabled by `--no-ptc` cannot mutate the audited repository (P1-1).
      // Enforce clause I2: request structured `review.result` JSON and ALWAYS pass through
      // normalizeMinimaxReview() so prose or quoted VERDICT lines become UNPARSED, never votes/vetoes.
      const siloDir = mkdtempSync(join(tmpdir(), 'ag-minimax-silo-'));
      try {
        const fallbackArgs = [
          'exec', '--no-ptc', '--cwd', siloDir,
          '--output-format', 'json',
          '--output-schema', MINIMAX_REVIEW_OUTPUT_SCHEMA,
          '--permission', 'smart', '--model', model,
        ];
        if (!/MiniMax-M3(?:$|[^.])/i.test(model)) fallbackArgs.push('--effort', effort);
        fallbackArgs.push('--input', '-');
        const fallbackOut = await runSubprocess(bin, fallbackArgs, {
          cwd: siloDir,
          input: buildMinimaxDiffReviewPrompt({ root, status, diff, prompt: auditPrompt }),
          env: {
            DUAL_BRAIN_ORIGIN: 'minimax',
            BRAIN_AUDITOR_READONLY: '1',
          },
        });
        return deriveMinimaxVerdict(normalizeMinimaxReview(fallbackOut));
      } finally {
        try { rmSync(siloDir, { recursive: true, force: true }); } catch {}
      }
    };
    // Security: NEVER pass `--permission off` or `full` (both disable permission checks in mcode).
    // Execute mode passes `--no-ptc` when MINIMAX_STRICT_NO_PTC !== '0' so direct tools stay active.
    const args = isAudit
      ? ['exec', 'review', '--cwd', root, '--output-format', 'json', '--permission', 'smart', '--model', model]
      : ['exec', ...(strictNoPtc ? ['--no-ptc'] : []), '--cwd', root, '--output-format', 'text', '--permission', 'smart', '--model', model];
    if (!/MiniMax-M3(?:$|[^.])/i.test(model)) {
      args.push('--effort', effort);
      spec.actualEffort = effort;
    } else {
      spec.actualEffort = '';
    }
    if (isAudit) {
      // `mcode exec review` reviews the diff and never receives this prompt, so it can only answer
      // an audit request. A council question or an arbitration would come back as a generic diff
      // review that the Core would publish as this family's verdict: refuse instead of guessing.
      const asked = String(prompt || '').trim();
      if (!/^Independent (?:cross-family )?read-only audit\b/.test(asked)) {
        const err = new Error(
          'MINIMAX_PROMPT_UNSUPPORTED: mcode exec review only reviews the diff, so it cannot answer this request; name another family.',
        );
        err.errorClass = classifyAdapterError(err.message);
        err.failoverEligible = true;
        // The incompatibility belongs to the requested operation, not to the provider: recording a
        // health failure here would open its circuit and exclude it from the next compatible audit.
        err.notProviderFailure = true;
        throw err;
      }
      // Explicit horizontal fallback (#loop-001): `mcode exec review` does not expose `--no-ptc`,
      // so callers may bypass straight to `mcode exec --no-ptc` with the unified diff in stdin.
      if (process.env.MINIMAX_REVIEW_DIFF_FALLBACK === '1') {
        return runDiffFileFallback(asked);
      }
      // The review builds its own prompt, and a global --append-system-prompt makes it fail with
      // "code review result in an invalid format", so the capsule prompt is never passed: the
      // verdict comes from the structured review.result that --output-format json returns.
      // MiniMax Code hooks may not inherit BRAIN_AUDITOR_READONLY from this subprocess and can
      // therefore take writer.lock in the reviewed repo. Point the review at a disposable copy
      // so any hook lock/write lands there and the live worktree stays clean.
      const reviewBase = mkdtempSync(join(tmpdir(), 'ag-minimax-review-'));
      const reviewRoot = join(reviewBase, 'repo');
      try {
        try {
          // A linked worktree/submodule has a `.git` FILE that points at the live gitDir;
          // copying that pointer would make reviewer hooks lock the live repository again.
          // Only a self-contained .git directory can be safely copied into a disposable silo.
          if (!lstatSync(join(root, '.git')).isDirectory()) return runDiffFileFallback(asked);
          const coordDir = join(root, '.git', 'brain-coordinator');
          cpSync(root, reviewRoot, {
            recursive: true,
            verbatimSymlinks: true,
            filter: (src) => src !== coordDir && !src.startsWith(coordDir + sep),
          });
        } catch {
          return runDiffFileFallback(asked);
        }
        const reviewArgs = args.map((value) => (value === root ? reviewRoot : value));
        const review = await runSubprocess(bin, reviewArgs, {
          cwd: reviewRoot,
          env: {
            DUAL_BRAIN_ORIGIN: 'minimax',
            BRAIN_AUDITOR_READONLY: '1',
          },
        });
        if (strictNoPtc) {
          try {
            const parsed = JSON.parse(String(review || ''));
            const result = parsed && typeof parsed === 'object'
              ? (parsed.output && typeof parsed.output === 'object' ? parsed.output : parsed)
              : null;
            if (result && result.type === 'review.result' && isUnperformedReviewSummary(result.summary)) {
              return runDiffFileFallback(asked);
            }
          } catch {
            // leave to normalizeMinimaxReview
          }
        }
        return deriveMinimaxVerdict(normalizeMinimaxReview(review));
      } finally {
        try { rmSync(reviewBase, { recursive: true, force: true }); } catch {}
      }
    }
    args.push('--input', '-');
    return runSubprocess(bin, args, {
      cwd: root,
      input: prompt,
      env: {
        DUAL_BRAIN_ORIGIN: 'minimax',
        BRAIN_AUDITOR_READONLY: '0',
        ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
      },
    });
  }

  if (spec.app === 'ollama' || spec.app === 'mlx' || spec.app === 'openai-compat') {
    if (mode !== 'council') {
      const err = new Error(`LOCAL_HTTP_MODE_UNSUPPORTED: ${spec.app} supports blind council ideation only (no filesystem/test tools for ${mode})`);
      err.errorClass = 'UNSUPPORTED_REQUEST';
      err.failoverEligible = true;
      err.notProviderFailure = true;
      throw err;
    }
    const defaultUrl = spec.app === 'ollama'
      ? (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434')
      : spec.app === 'mlx'
        ? (process.env.MLX_BASE_URL || 'http://127.0.0.1:8080')
        : '';
    const rawBase = String(spec.baseUrl || defaultUrl).replace(/\/+$/, '');
    let parsedUrl;
    try {
      parsedUrl = new URL(rawBase);
    } catch {
      throw new Error(`INVALID_LOCAL_RUNTIME_URL: ${rawBase}`);
    }
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedUrl.hostname.toLowerCase());
    if (!isLoopback) {
      throw new Error(`LOCAL_FIRST_VIOLATION: ${spec.app} strictly enforces loopback-only hosts (refused "${parsedUrl.hostname}")`);
    }
    const endpoint = `${rawBase.replace(/\/v1$/i, '')}/v1/chat/completions`;
    const modelName = resolved.model || (spec.app === 'ollama' ? 'llama3.3' : 'default');
    const headers = { 'Content-Type': 'application/json' };
    if (spec.apiKeyEnv && process.env[spec.apiKeyEnv]) {
      headers.Authorization = `Bearer ${process.env[spec.apiKeyEnv]}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    timer.unref?.();
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: controller.signal,
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: 'user', content: String(prompt || '') }],
          temperature: 0.2,
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`Local runtime HTTP ${res.status}: ${text.slice(0, 300)}`);
        err.errorClass = classifyAdapterError(err.message);
        err.failoverEligible = true;
        throw err;
      }
      const data = JSON.parse(text);
      const content = String(data?.choices?.[0]?.message?.content || '').trim();
      if (!content) {
        const err = new Error('Empty response from local OpenAI-compatible runtime');
        err.errorClass = 'CORRUPT_OUTPUT';
        err.failoverEligible = true;
        throw err;
      }
      return content;
    } finally {
      clearTimeout(timer);
    }
  }

  if (spec.app === 'kimi') {
    const bin = localBin(spec.bin || 'kimi');
    if (!bin) throw new Error('kimi binary not found');
    const customArgs = Array.isArray(spec.args) ? spec.args.map(String) : [];
    const modelArgs = resolved.model ? ['-m', resolved.model] : [];
    if (mode === 'execute') {
      const args = customArgs.length > 0 ? [...customArgs] : ['-p', '--stdin', '--yolo', '--output-format', 'text', ...modelArgs];
      return runSubprocess(bin, args, {
        cwd: root,
        input: String(prompt || ''),
        timeoutMs: 240_000,
        env: {
          DUAL_BRAIN_ORIGIN: 'kimi',
          BRAIN_AUDITOR_READONLY: '0',
          ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
        },
      });
    }
    // Non-execute audit & blind council run inside an isolated empty temp cwd without
    // `--yolo`/`--auto` (interactive approvals fail closed in headless mode, and customArgs
    // are intentionally ignored here so `--yolo` cannot be injected in audit/council mode).
    const siloDir = mkdtempSync(join(tmpdir(), mode === 'council' ? 'ag-kimi-council-' : 'ag-kimi-audit-'));
    try {
      let kimiInput = String(prompt || '');
      if (mode === 'audit') {
        const { status, diff, truncated } = collectRepoDiffForMinimax(root, 500_000);
        if (truncated) {
          const err = new Error('KIMI_DIFF_TRUNCATED: unified diff was incomplete or exceeded silo limit (500KB); refusing incomplete audit');
          err.errorClass = 'UNSUPPORTED_REQUEST';
          err.failoverEligible = true;
          err.notProviderFailure = true;
          throw err;
        }
        kimiInput = [
          '[CLEAN-ROOM SILO: Pure diff audit. Do NOT call any tools, shell commands, or file reads — this workspace is an isolated empty directory. Review ONLY the complete unified diff embedded verbatim below, report concrete file:line findings, and end with VERDICT: PASS or VERDICT: REJECT.]',
          '',
          kimiInput,
          ...(status ? ['', `Git status:\n${status}`] : []),
          ...(diff.trim() ? ['', 'Unified diff:', '```diff', diff, '```'] : []),
        ].join('\n');
      }
      const args = ['-p', '--stdin', '--output-format', 'text', ...modelArgs];
      return await runSubprocess(bin, args, {
        cwd: siloDir,
        input: kimiInput,
        timeoutMs: Math.max(60_000, Number(process.env.KIMI_AUDIT_TIMEOUT_MS) || 600_000),
        env: {
          DUAL_BRAIN_ORIGIN: 'kimi',
          BRAIN_AUDITOR_READONLY: '1',
        },
      });
    } finally {
      try { rmSync(siloDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (spec.app === 'generic-cli') {
    const binName = spec.bin || '';
    const bin = binName ? localBin(binName) : '';
    if (!bin) throw new Error(`generic-cli binary not found (${binName || 'unspecified'})`);
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    return runSubprocess(bin, args, {
      cwd: root,
      input: prompt,
      env: {
        DUAL_BRAIN_ORIGIN: adapterId || spec.app,
        BRAIN_AUDITOR_READONLY: mode === 'execute' ? '0' : '1',
        ...(writerToken ? { BRAIN_WRITER_TOKEN: writerToken } : {}),
      },
    });
  }

  if (spec.app === 'ember') {
    const apiKey = process.env.OPENROUTER_API_KEY || process.env.EMBER_API_KEY;
    if (!apiKey) throw new Error('Missing OPENROUTER_API_KEY or EMBER_API_KEY for Ember adapter');
    const endpoint = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1/chat/completions';
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: resolved.model || 'meta-llama/ember',
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (res.status === 429) {
      const body = await res.text().catch(() => '');
      const err = new Error(`Ember/OpenRouter rate limited (429): ${body}`);
      err.errorClass = classifyAdapterError(err.message);
      err.quotaExhausted = err.errorClass === 'QUOTA_EXHAUSTED';
      err.failoverEligible = true;
      throw err;
    }
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`Ember HTTP ${res.status}: ${body}`);
      err.errorClass = res.status >= 500 ? 'OUTAGE_5XX' : classifyAdapterError(err.message);
      err.failoverEligible = ['OUTAGE_5XX', 'QUOTA_EXHAUSTED', 'RATE_LIMIT', 'AUTH_ERROR', 'TIMEOUT'].includes(err.errorClass);
      throw err;
    }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) {
      const err = new Error('Empty Ember response');
      err.errorClass = 'CORRUPT_OUTPUT';
      err.failoverEligible = true;
      throw err;
    }
    return content;
  }

  throw new Error(`Unsupported adapter app: ${spec.app}`);
}

export async function invokeAdapter(adapterId, spec, options = {}) {
  if (!adapterId || !spec) return invokeAdapterCore(adapterId, spec, options);
  const { quotasPath } = resolveHostStatePaths();
  const recorded = loadRecordedQuotas({ quotasPath });
  if (recorded?.readError) {
    const err = new Error(`QUOTA_GOVERNOR_DENIED:QUOTA_RECORD_UNREADABLE`);
    err.errorClass = 'QUOTA_RECORD_UNREADABLE';
    err.quotaGovernorDenied = true;
    err.notProviderFailure = true;
    err.failoverEligible = true;
    err.quotaGovernor = { allowed: false, reason: 'QUOTA_RECORD_UNREADABLE', error: recorded.readError };
    throw err;
  }
  const quotaRecord = recorded?.adapters?.[adapterId] || null;
  let callsRemaining = quotaRecord?.callsRemaining ?? null;
  if (callsRemaining === 0) {
    const resetMs = quotaRecord?.resetAt ? Date.parse(quotaRecord.resetAt) : NaN;
    // A past resetAt replenishes an exhausted call budget; without a fresh provider
    // snapshot it becomes unverified (null) instead of locking the adapter forever.
    if (Number.isFinite(resetMs) && resetMs <= Date.now()) callsRemaining = null;
  }
  const reservation = reserveQuotaCall(adapterId, {
    callsRemaining,
    maxConcurrent: quotaRecord?.maxConcurrent ?? null,
    quotaUpdatedAt: quotaRecord?.updatedAt || null,
    owner: `invokeAdapter:${options?.mode || 'unknown'}`,
  });
  if (!reservation.allowed) {
    const err = new Error(`QUOTA_GOVERNOR_DENIED:${reservation.reason}`);
    err.errorClass = reservation.reason || 'QUOTA_GOVERNOR_DENIED';
    err.quotaGovernorDenied = true;
    err.notProviderFailure = true;
    err.failoverEligible = true;
    err.quotaGovernor = reservation;
    throw err;
  }
  try {
    const output = await invokeAdapterCore(adapterId, spec, options);
    if (reservation.token) {
      completeQuotaCall(adapterId, reservation.token, { outcome: 'success' });
    }
    return output;
  } catch (err) {
    if (reservation.token) {
      completeQuotaCall(adapterId, reservation.token, { outcome: 'failed' });
    }
    if (err?.quotaExhausted || String(err?.errorClass || '') === 'QUOTA_EXHAUSTED') {
      let until = '';
      try {
        const credit = detectCreditExhaustion(String(err?.message || ''), { provider: adapterId });
        const rt = credit?.refreshAt;
        until = rt instanceof Date ? rt.toISOString() : (typeof rt === 'string' ? rt : '');
      } catch {}
      try {
        markQuotaExhausted(adapterId, {
          until,
          errorClass: 'QUOTA_EXHAUSTED',
          reason: String(err?.message || '').slice(0, 300),
        });
      } catch {}
    }
    throw err;
  }
}
