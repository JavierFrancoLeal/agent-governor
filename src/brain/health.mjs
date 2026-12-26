// Antifragile health ledger, persistent circuit-breaker, reliability priors,
// and append-only failure journal (2x recurrence -> promote to deterministic 3R test/gate).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function withHealthLock(healthPath, fn) {
  mkdirSync(dirname(healthPath), { recursive: true, mode: 0o700 });
  const lockDir = `${healthPath}.lock`;
  const token = randomUUID();
  const ownerName = `owner.${token}`;
  const ownerFile = join(lockDir, ownerName);
  const tmpOwner = `${healthPath}.owner.${token}`;
  const deadline = Date.now() + 2000;
  let locked = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const dirIno = statSync(lockDir).ino;
      writeFileSync(tmpOwner, JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: 'wx' });
      try {
        renameSync(tmpOwner, ownerFile);
      } catch (renameErr) {
        try { unlinkSync(tmpOwner); } catch {}
        throw renameErr;
      }
      const curEntries = readdirSync(lockDir);
      if (statSync(lockDir).ino !== dirIno || curEntries.length !== 1 || curEntries[0] !== ownerName) {
        try { unlinkSync(ownerFile); } catch {}
        sleepSync(8);
        continue;
      }
      locked = true;
      break;
    } catch (err) {
      try { unlinkSync(tmpOwner); } catch {}
      if (err.code === 'ENOENT') {
        sleepSync(8);
        continue;
      }
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 5000) {
          const entries = readdirSync(lockDir);
          if (entries.length === 0) {
            try { rmdirSync(lockDir); continue; } catch {}
          } else {
            let anyAlive = false;
            const deadFiles = [];
            for (const name of entries) {
              const p = join(lockDir, name);
              let raw;
              try {
                raw = readFileSync(p, 'utf8');
              } catch (readErr) {
                if (readErr?.code !== 'ENOENT') anyAlive = true;
                continue;
              }
              try {
                const meta = JSON.parse(raw);
                if (isPidAlive(meta?.pid)) {
                  anyAlive = true;
                } else {
                  deadFiles.push(p);
                }
              } catch {
                deadFiles.push(p);
              }
            }
            if (!anyAlive && deadFiles.length > 0) {
              let removedAny = false;
              for (const p of deadFiles) {
                try { unlinkSync(p); removedAny = true; } catch {}
              }
              if (removedAny) {
                try { rmdirSync(lockDir); continue; } catch {}
              }
            }
          }
        }
      } catch {}
      sleepSync(8);
    }
  }
  if (!locked) throw new Error('Timed out waiting for health lock');
  try {
    return fn();
  } finally {
    try { unlinkSync(ownerFile); } catch {}
    try { rmdirSync(lockDir); } catch {}
  }
}

export function resolveGovernorHome() {
  if (process.env.AGENT_GOVERNOR_HOME) return process.env.AGENT_GOVERNOR_HOME;
  if (process.env.BRAIN_COORDINATOR_HOME) return process.env.BRAIN_COORDINATOR_HOME;
  const canonical = join(homedir(), '.agent-governor');
  const legacy = join(homedir(), '.brain-coordinator');
  if (existsSync(canonical)) return canonical;
  if (existsSync(legacy)) return legacy;
  return canonical;
}

export const BRAIN_HOME = resolveGovernorHome();
export const HEALTH_PATH = join(BRAIN_HOME, 'health.json');
export const FAILURES_LOG_PATH = join(BRAIN_HOME, 'failures.jsonl');

function defaultHealthPath() {
  return join(resolveGovernorHome(), 'health.json');
}

function defaultFailuresLogPath() {
  return join(resolveGovernorHome(), 'failures.jsonl');
}

function formatFailureExcerpt(message, { headLen = 200, tailLen = 600 } = {}) {
  const redacted = String(message || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<REDACTED>')
    .replace(/\b(?:AKIA[0-9A-Z]{16}|sk[-_](?:live_|test_)?[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{20,}|AIza[a-zA-Z0-9_-]{20,})\b/g, '<REDACTED>');
  if (redacted.length <= headLen + tailLen + 16) return redacted;
  return `${redacted.slice(0, headLen)}\n... [middle truncated] ...\n${redacted.slice(-tailLen)}`;
}

const COOLDOWN_MS = {
  QUOTA_EXHAUSTED: 15 * 60 * 1000,
  RATE_LIMIT: 45 * 1000,
  AUTH_ERROR: 30 * 60 * 1000,
  OUTAGE_5XX: 3 * 60 * 1000,
  TIMEOUT: 2 * 60 * 1000,
  CORRUPT_OUTPUT: 60 * 1000,
  MODEL_DEPRECATED: 0,
  UNKNOWN: 60 * 1000,
};

const REFRESH_AT_RE =
  /refresh(?:es)?\s+on\s+(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)/i;
const TRY_AGAIN_AT_RE =
  /try\s+again\s+at\s+([A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)/i;
const ANTIGRAVITY_CREDITS_RE = /need at least\s+\d+\s+ai\s+credits/i;
const LIMIT_REACHED_RE =
  /(?:usage|weekly|daily|monthly|5-?\s*hour)\s+(?:usage\s+)?(?:limit|allowance)\s+(?:has\s+been\s+|was\s+|is\s+)?(?:reached|hit|exceeded|exhausted)|(?:reached|hit|exceeded|exhausted)\s+(?:your\s+)?(?:weekly\s+|5-?\s*hour\s+|daily\s+|monthly\s+)?(?:usage\s+)?(?:limit|allowance)/i;
const NEGATED_LIMIT_RE =
  /(?:did\s+not|does\s+not|do\s+not|has\s+not|have\s+not|is\s+not|are\s+not|was\s+not|were\s+not|hasn'?t|haven'?t|didn'?t|isn'?t|aren'?t|wasn'?t|weren'?t)\s+(?:reach(?:ed)?|hit|exceed(?:ed)?|exhaust(?:ed)?)/i;
const LONG_WINDOW_LIMIT_RE =
  /(?:weekly|daily|monthly|5-?\s*hour)\s+(?:usage\s+)?(?:limit|allowance)\s+(?:has\s+been\s+|was\s+|is\s+)?(?:reached|hit|exceeded|exhausted)|(?:reached|hit|exceeded|exhausted)\s+(?:your\s+)?(?:weekly|5-?\s*hour|daily|monthly)\s+(?:usage\s+)?(?:limit|allowance)/i;
const HARD_QUOTA_RE =
  /need at least\s+\d+\s+ai\s+credits|account[ _]quota\s*:\s*insufficient\s+balance|insufficient\s+balance|(?:out of|no|insufficient)[ _]credits|credits?[ _]exhausted|insufficient[ _]quota|exceeded\s+your\s+(?:current\s+)?quota/i;
const GENERIC_QUOTA_RE =
  /account[ _]quota\s*:\s*insufficient\s+balance|insufficient\s+balance|(?:out of|no|insufficient)[ _]credits|credits?[ _](?:exhausted|depleted)|insufficient[ _]quota|exceeded\s+your\s+(?:current\s+)?quota|quota[ _](?:exhausted|exceeded|reached|depleted)|quota(?:\s+limit)?(?:\s+(?:has\s+been|was|is))?\s+(?:exhausted|exceeded|reached|hit|depleted)/i;
const EXPLICIT_PER_WINDOW_RATE_RE =
  /(?:per[ _](?:minute|second)|\/min\b|\/sec\b|\brpm\b)/i;
const TRANSIENT_RATE_RE =
  /(?:per[ _](?:minute|second|request|prompt)|\/min\b|\/sec\b|\brpm\b|resource[ _]exhausted)/i;
const RETRY_HINT_RE =
  /retry\s+(?:again\s+)?in\s+\d+\s*(?:ms|s\b|secs?|seconds?|m\b|mins?|minutes?)/i;

function parseRefreshAt(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/(\d)(?:st|nd|rd|th)\b/gi, '$1')
    .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2');
  const d = new Date(cleaned);
  return Number.isNaN(d.getTime()) ? null : d;
}

function hasNonNegatedMatch(text, re) {
  const clauses = String(text || '')
    .split(/(?:[.;!\n]+|\s*,\s*(?:but|however|yet)\b)/i)
    .map(c => c.trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;
  return clauses.some(c => re.test(c) && !NEGATED_LIMIT_RE.test(c));
}

export function detectCreditExhaustion(text, { provider = '', nowMs = Date.now() } = {}) {
  const t = String(text || '');
  if (!t.trim()) {
    return Object.freeze({ exhausted: false, transient: false, provider, refreshAt: null, windowHint: null, matched: Object.freeze([]) });
  }
  const refreshM = REFRESH_AT_RE.exec(t) || TRY_AGAIN_AT_RE.exec(t);
  const refreshAt = refreshM ? parseRefreshAt(refreshM[1]) : null;

  const isHardQuota = hasNonNegatedMatch(t, HARD_QUOTA_RE) || hasNonNegatedMatch(t, LONG_WINDOW_LIMIT_RE);
  if (EXPLICIT_PER_WINDOW_RATE_RE.test(t) && !isHardQuota) {
    return Object.freeze({ exhausted: false, transient: true, provider, refreshAt, windowHint: 'transient', matched: Object.freeze(['transient-rate-limit']) });
  }

  const matched = [];
  if (ANTIGRAVITY_CREDITS_RE.test(t)) matched.push('antigravity-credits');
  if (hasNonNegatedMatch(t, LIMIT_REACHED_RE)) matched.push('limit-reached');
  if (hasNonNegatedMatch(t, GENERIC_QUOTA_RE)) matched.push('generic-quota');

  if (matched.length > 0) {
    const inferredWeekly = refreshAt && refreshAt.getTime() - nowMs > 24 * 3600 * 1000 ? 'weekly' : null;
    const windowHint = /5-?\s*hour/i.test(t) ? '5h'
      : /monthly/i.test(t) ? 'monthly'
      : /daily/i.test(t) ? 'daily'
      : /weekly/i.test(t) ? 'weekly'
      : inferredWeekly;
    return Object.freeze({ exhausted: true, transient: false, provider, refreshAt, windowHint, matched: Object.freeze(matched) });
  }

  if (TRANSIENT_RATE_RE.test(t) || RETRY_HINT_RE.test(t)) {
    return Object.freeze({ exhausted: false, transient: true, provider, refreshAt, windowHint: 'transient', matched: Object.freeze(['transient-rate-limit']) });
  }

  return Object.freeze({ exhausted: false, transient: false, provider, refreshAt, windowHint: null, matched: Object.freeze([]) });
}

export function classifyAdapterError(message = '') {
  const m = String(message || '');
  // Check hard quota exhaustion before AUTH_ERROR so benign approval/auth warnings
  // in CLI stderr banners never hide a real weekly/balance quota exhaustion.
  const credit = detectCreditExhaustion(m);
  if (credit.exhausted) return 'QUOTA_EXHAUSTED';
  if (/\b(401|403|unauthorized|invalid.?api.?key|authentication failed|login required|not logged in)\b/i.test(m)) {
    return 'AUTH_ERROR';
  }
  if (TRANSIENT_RATE_RE.test(m) || /\b(429|rate.?limit|too many requests|overloaded)\b/i.test(m)) {
    return 'RATE_LIMIT';
  }
  if (/\b(model_not_found|unknown model|invalid model|does not exist|deprecated|not supported)\b/i.test(m)) {
    return 'MODEL_DEPRECATED';
  }
  if (/\b(500|502|503|504|bad gateway|service unavailable|internal server error|ECONNREFUSED|ENOTFOUND|ECONNRESET)\b/i.test(m)) {
    return 'OUTAGE_5XX';
  }
  if (/\b(ETIMEDOUT|timed out|timeout|SIGTERM)\b/i.test(m)) {
    return 'TIMEOUT';
  }
  if (credit.transient) return 'RATE_LIMIT';
  if (/\b(empty adapter response|empty ember response|invalid json|corrupt)\b/i.test(m)) {
    return 'CORRUPT_OUTPUT';
  }
  return 'UNKNOWN';
}

export function loadHealth(healthPath = defaultHealthPath()) {
  if (!existsSync(healthPath)) return { version: 1, adapters: {} };
  try {
    const parsed = JSON.parse(readFileSync(healthPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? { version: 1, adapters: {}, ...parsed } : { version: 1, adapters: {} };
  } catch {
    return { version: 1, adapters: {} };
  }
}

export function saveHealth(health, healthPath = defaultHealthPath()) {
  mkdirSync(dirname(healthPath), { recursive: true, mode: 0o700 });
  const tmp = `${healthPath}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(health, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, healthPath);
  return healthPath;
}

function defaultEntry() {
  return {
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    reliabilityPrior: 0.8,
    circuitOpenUntil: null,
    quotaWindowHint: null,
    quotaRefreshAt: null,
    lastErrorClass: null,
    lastErrorAt: null,
    lastSuccessAt: null,
  };
}

function computePrior(successes, failures) {
  // Beta(4, 1) prior -> starts at 0.80, smoothly adapts with real outcomes.
  return Number(((successes + 4) / (successes + failures + 5)).toFixed(3));
}

export function isCircuitOpen(health, adapterId, nowMs = Date.now()) {
  const entry = health?.adapters?.[adapterId];
  if (!entry?.circuitOpenUntil) return false;
  const until = Date.parse(entry.circuitOpenUntil);
  return Number.isFinite(until) && until > nowMs;
}

export function recordSuccess(adapterId, { healthPath = defaultHealthPath(), nowMs = Date.now() } = {}) {
  return withHealthLock(healthPath, () => {
    const health = loadHealth(healthPath);
    const cur = { ...defaultEntry(), ...(health.adapters[adapterId] || {}) };
    cur.successes += 1;
    cur.consecutiveFailures = 0;
    cur.circuitOpenUntil = null;
    cur.quotaWindowHint = null;
    cur.quotaRefreshAt = null;
    cur.lastSuccessAt = new Date(nowMs).toISOString();
    cur.reliabilityPrior = computePrior(cur.successes, cur.failures);
    health.adapters[adapterId] = cur;
    saveHealth(health, healthPath);
    return cur;
  });
}

export function recordFailure(
  adapterId,
  message,
  {
    errorClass = classifyAdapterError(message),
    revision = '',
    healthPath = defaultHealthPath(),
    failuresLogPath = defaultFailuresLogPath(),
    nowMs = Date.now(),
    retryAfterMs = null,
  } = {},
) {
  return withHealthLock(healthPath, () => {
    const health = loadHealth(healthPath);
    const cur = { ...defaultEntry(), ...(health.adapters[adapterId] || {}) };
    cur.failures += 1;
    cur.consecutiveFailures += 1;
    cur.lastErrorClass = errorClass;
    cur.lastErrorAt = new Date(nowMs).toISOString();
    cur.reliabilityPrior = computePrior(cur.successes, cur.failures);

    const creditInfo = errorClass === 'QUOTA_EXHAUSTED' ? detectCreditExhaustion(message, { provider: adapterId, nowMs }) : null;
    if (errorClass === 'QUOTA_EXHAUSTED') {
      cur.quotaWindowHint = creditInfo?.windowHint || null;
      cur.quotaRefreshAt = creditInfo?.refreshAt ? creditInfo.refreshAt.toISOString() : null;
    }
    if (retryAfterMs === null && creditInfo?.refreshAt && creditInfo.refreshAt.getTime() > nowMs) {
      cur.circuitOpenUntil = creditInfo.refreshAt.toISOString();
    } else {
      const baseCooldown = retryAfterMs ?? COOLDOWN_MS[errorClass] ?? COOLDOWN_MS.UNKNOWN;
      if (baseCooldown > 0) {
        const backoff = Math.min(baseCooldown * Math.pow(2, Math.max(0, cur.consecutiveFailures - 1)), 60 * 60 * 1000);
        cur.circuitOpenUntil = new Date(nowMs + backoff).toISOString();
      }
    }
    health.adapters[adapterId] = cur;
    saveHealth(health, healthPath);

    // Append-only failure journal + 2x recurrence promotion check (4R -> 3R).
    // Preserve both head (200 chars) and tail (600 chars) so real errors after noisy banners stay visible.
    const patternKey = `${adapterId}:${errorClass}`;
    const excerpt = formatFailureExcerpt(message);
    mkdirSync(dirname(failuresLogPath), { recursive: true, mode: 0o700 });
    const event = {
      ts: new Date(nowMs).toISOString(),
      adapterId,
      errorClass,
      patternKey,
      revision,
      windowHint: cur.quotaWindowHint,
      refreshAt: cur.quotaRefreshAt,
      message: excerpt,
    };
    appendFileSync(failuresLogPath, JSON.stringify(event) + '\n', { mode: 0o600 });

    const counts = countFailurePatterns(failuresLogPath);
    const count = counts[patternKey] || 1;
    return {
      entry: cur,
      errorClass,
      windowHint: cur.quotaWindowHint,
      refreshAt: cur.quotaRefreshAt,
      patternKey,
      recurrenceCount: count,
      promoteTo3R: count >= 2,
    };
  });
}

export function countFailurePatterns(failuresLogPath = defaultFailuresLogPath()) {
  if (!existsSync(failuresLogPath)) return {};
  const counts = {};
  const lines = readFileSync(failuresLogPath, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev.patternKey) counts[ev.patternKey] = (counts[ev.patternKey] || 0) + 1;
    } catch {}
  }
  return counts;
}

export function resetAdapterHealth(adapterId, { healthPath = defaultHealthPath() } = {}) {
  return withHealthLock(healthPath, () => {
    const health = loadHealth(healthPath);
    if (adapterId === 'all') {
      health.adapters = {};
    } else {
      delete health.adapters[adapterId];
    }
    saveHealth(health, healthPath);
    return health;
  });
}

export function summarizeHealth({ healthPath = defaultHealthPath(), failuresLogPath = defaultFailuresLogPath(), nowMs = Date.now() } = {}) {
  const health = loadHealth(healthPath);
  const patterns = countFailurePatterns(failuresLogPath);
  const adapters = {};
  for (const [id, entry] of Object.entries(health.adapters || {})) {
    adapters[id] = {
      ...entry,
      circuitOpen: isCircuitOpen(health, id, nowMs),
    };
  }
  const promotionCandidates = Object.entries(patterns)
    .filter(([, count]) => count >= 2)
    .map(([patternKey, count]) => ({ patternKey, count, action: 'compile-to-3R-deterministic-gate' }));
  return { adapters, promotionCandidates };
}
