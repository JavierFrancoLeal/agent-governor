// Antifragile health ledger, persistent circuit-breaker, reliability priors,
// and append-only failure journal (2x recurrence -> promote to deterministic 3R test/gate).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function withHealthLock(healthPath, fn) {
  mkdirSync(dirname(healthPath), { recursive: true, mode: 0o700 });
  const lockDir = `${healthPath}.lock`;
  const deadline = Date.now() + 1500;
  let locked = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      locked = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 5000) {
          rmdirSync(lockDir);
          continue;
        }
      } catch {}
      sleepSync(8);
    }
  }
  if (!locked) throw new Error('Timed out waiting for health lock');
  try {
    return fn();
  } finally {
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

const COOLDOWN_MS = {
  QUOTA_EXHAUSTED: 15 * 60 * 1000,
  AUTH_ERROR: 30 * 60 * 1000,
  OUTAGE_5XX: 3 * 60 * 1000,
  TIMEOUT: 2 * 60 * 1000,
  CORRUPT_OUTPUT: 60 * 1000,
  MODEL_DEPRECATED: 0,
  UNKNOWN: 60 * 1000,
};

export function classifyAdapterError(message = '') {
  const m = String(message || '');
  if (/\b(429|rate.?limit|quota|exhausted|insufficient_quota|no credits|credits? exhausted|overloaded)\b/i.test(m)) {
    return 'QUOTA_EXHAUSTED';
  }
  if (/\b(401|403|unauthorized|invalid.?api.?key|authentication failed|login required)\b/i.test(m)) {
    return 'AUTH_ERROR';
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
  if (/\b(empty adapter response|empty ember response|invalid json|corrupt)\b/i.test(m)) {
    return 'CORRUPT_OUTPUT';
  }
  return 'UNKNOWN';
}

export function loadHealth(healthPath = HEALTH_PATH) {
  if (!existsSync(healthPath)) return { version: 1, adapters: {} };
  try {
    const parsed = JSON.parse(readFileSync(healthPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? { version: 1, adapters: {}, ...parsed } : { version: 1, adapters: {} };
  } catch {
    return { version: 1, adapters: {} };
  }
}

export function saveHealth(health, healthPath = HEALTH_PATH) {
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

export function recordSuccess(adapterId, { healthPath = HEALTH_PATH, nowMs = Date.now() } = {}) {
  return withHealthLock(healthPath, () => {
    const health = loadHealth(healthPath);
    const cur = { ...defaultEntry(), ...(health.adapters[adapterId] || {}) };
    cur.successes += 1;
    cur.consecutiveFailures = 0;
    cur.circuitOpenUntil = null;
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
    healthPath = HEALTH_PATH,
    failuresLogPath = FAILURES_LOG_PATH,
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

    const baseCooldown = retryAfterMs ?? COOLDOWN_MS[errorClass] ?? COOLDOWN_MS.UNKNOWN;
    if (baseCooldown > 0) {
      const backoff = Math.min(baseCooldown * Math.pow(2, Math.max(0, cur.consecutiveFailures - 1)), 60 * 60 * 1000);
      cur.circuitOpenUntil = new Date(nowMs + backoff).toISOString();
    }
    health.adapters[adapterId] = cur;
    saveHealth(health, healthPath);

    // Append-only failure journal + 2x recurrence promotion check (4R -> 3R).
    const patternKey = `${adapterId}:${errorClass}`;
    mkdirSync(dirname(failuresLogPath), { recursive: true, mode: 0o700 });
    const event = {
      ts: new Date(nowMs).toISOString(),
      adapterId,
      errorClass,
      patternKey,
      revision,
      message: String(message || '').slice(0, 400),
    };
    appendFileSync(failuresLogPath, JSON.stringify(event) + '\n', { mode: 0o600 });

    const counts = countFailurePatterns(failuresLogPath);
    const count = counts[patternKey] || 1;
    return {
      entry: cur,
      errorClass,
      patternKey,
      recurrenceCount: count,
      promoteTo3R: count >= 2,
    };
  });
}

export function countFailurePatterns(failuresLogPath = FAILURES_LOG_PATH) {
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

export function resetAdapterHealth(adapterId, { healthPath = HEALTH_PATH } = {}) {
  const health = loadHealth(healthPath);
  if (adapterId === 'all') {
    health.adapters = {};
  } else {
    delete health.adapters[adapterId];
  }
  saveHealth(health, healthPath);
  return health;
}

export function summarizeHealth({ healthPath = HEALTH_PATH, failuresLogPath = FAILURES_LOG_PATH, nowMs = Date.now() } = {}) {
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
