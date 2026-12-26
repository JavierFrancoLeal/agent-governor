/**
 * @forensic-contract
 * @id AG-HOST-001
 * @origin brain-coordinator-layer2-host-state
 * @invariant Unifies policy, health, failures, radar, open-loops, off-peak UTC flags, and verified quotas into atomic 0600 host-state.json without fabricating unknown percentages
 * @blast-radius local-fs, zero-network, no-shell
 * @golden-test typeof buildHostState === "function" -> true
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  countFailurePatterns,
  isCircuitOpen,
  loadHealth,
  resolveGovernorHome,
} from './health.mjs';
import {
  getEconomicRoutingAdvice,
  isAdapterEnabled,
  isDeepSeekOffPeakUtc,
  loadPolicy,
} from './policy.mjs';
import { getCommitmentsSummary } from './commitments.mjs';
import { listResolvedModels } from './models.mjs';

export const HOST_STATE_SCHEMA_VERSION = 'host-state-v1';
export const QUOTAS_SCHEMA_VERSION = 'host-quotas-v1';

const WINDOW_STALE_MS = {
  '5h': 6 * 3600 * 1000,
  daily: 24 * 3600 * 1000,
  weekly: 7 * 86400 * 1000,
  monthly: 30 * 86400 * 1000,
  prepaid: 30 * 86400 * 1000,
  default: 24 * 3600 * 1000,
};

const VALID_WINDOWS = new Set(['5h', 'daily', 'weekly', 'monthly', 'prepaid']);
const VALID_UNITS = new Set(['usd', 'credits', 'windows']);
const VALID_SOURCES = new Set(['operator-recorded', 'cli-probe', 'health-circuit', 'unknown']);

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, filePath);
  return filePath;
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveHostStatePaths(governorHome = '') {
  const home = governorHome || resolveGovernorHome();
  return {
    governorHome: home,
    hostStatePath: join(home, 'host-state.json'),
    quotasPath: join(home, 'quotas.json'),
    policyPath: join(home, 'policy.json'),
    healthPath: join(home, 'health.json'),
    failuresLogPath: join(home, 'failures.jsonl'),
    radarStatePath: join(home, 'radar-state.json'),
    commitmentsPath: join(home, 'commitments.jsonl'),
  };
}

export function computeDeepSeekOffPeakState(nowMs = Date.now()) {
  const base = isDeepSeekOffPeakUtc(nowMs);
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();

  let nextMs;
  if (base.offPeak) {
    // Next peak starts at 00:30 UTC (same UTC day if < 00:30, else next UTC day)
    nextMs = minuteOfDay < 30
      ? Date.UTC(y, m, day, 0, 30, 0)
      : Date.UTC(y, m, day + 1, 0, 30, 0);
  } else {
    // Next off-peak starts at 16:30 UTC today
    nextMs = Date.UTC(y, m, day, 16, 30, 0);
  }
  const minutesUntilTransition = Math.max(0, Math.round((nextMs - nowMs) / 60000));
  return {
    ...base,
    nextTransitionAt: new Date(nextMs).toISOString(),
    minutesUntilTransition,
  };
}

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

function withQuotasLock(targetPath, fn) {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const lockDir = `${targetPath}.lock`;
  const token = randomUUID();
  const ownerName = `owner.${token}`;
  const ownerFile = join(lockDir, ownerName);
  const tmpOwner = `${targetPath}.owner.${token}`;
  const deadline = Date.now() + 2000;
  let locked = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const dirIno = statSync(lockDir).ino;
      writeFileSync(tmpOwner, JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: 'wx' });
      renameSync(tmpOwner, ownerFile);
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
          const allDead = entries.every((name) => {
            try {
              const meta = JSON.parse(readFileSync(join(lockDir, name), 'utf8'));
              return !isPidAlive(meta?.pid);
            } catch {
              return true;
            }
          });
          if (allDead) {
            for (const name of entries) {
              try { unlinkSync(join(lockDir, name)); } catch {}
            }
            try { rmdirSync(lockDir); continue; } catch {}
          }
        }
      } catch {}
      sleepSync(8);
    }
  }
  if (!locked) throw new Error('Timed out waiting for quotas lock');
  try {
    return fn();
  } finally {
    try { unlinkSync(ownerFile); } catch {}
    try { rmdirSync(lockDir); } catch {}
  }
}

export function loadRecordedQuotas({ governorHome = '', quotasPath = '', strict = false } = {}) {
  const resolved = quotasPath || resolveHostStatePaths(governorHome).quotasPath;
  if (!existsSync(resolved)) {
    return { schemaVersion: QUOTAS_SCHEMA_VERSION, updatedAt: null, adapters: {} };
  }
  let raw;
  try {
    raw = readFileSync(resolved, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { schemaVersion: QUOTAS_SCHEMA_VERSION, updatedAt: null, adapters: {} };
    }
    if (strict) throw new Error(`QUOTAS_READ_FAILED: ${err?.message || String(err)}`);
    return { schemaVersion: QUOTAS_SCHEMA_VERSION, updatedAt: null, adapters: {}, readError: err?.message || String(err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (strict) throw new Error(`QUOTAS_PARSE_FAILED: ${err?.message || String(err)}`);
    return { schemaVersion: QUOTAS_SCHEMA_VERSION, updatedAt: null, adapters: {}, readError: err?.message || String(err) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.adapters || typeof parsed.adapters !== 'object' || Array.isArray(parsed.adapters)) {
    if (strict) throw new Error(`QUOTAS_SCHEMA_INVALID: ${resolved}`);
    return { schemaVersion: QUOTAS_SCHEMA_VERSION, updatedAt: null, adapters: {}, readError: 'QUOTAS_SCHEMA_INVALID' };
  }
  return {
    schemaVersion: QUOTAS_SCHEMA_VERSION,
    updatedAt: parsed.updatedAt || null,
    adapters: parsed.adapters,
  };
}

function normalizeQuotaInput(adapterId, input = {}, nowMs = Date.now()) {
  const cleanId = String(adapterId || '').trim();
  if (!cleanId) throw new Error('adapterId must be non-empty');

  let remainingPct = null;
  if (input.remainingPct !== undefined && input.remainingPct !== null && input.remainingPct !== '') {
    if (typeof input.remainingPct === 'boolean') {
      throw new Error(`Invalid remainingPct for ${cleanId}: missing numeric value`);
    }
    if (typeof input.remainingPct === 'string' && !input.remainingPct.trim()) {
      throw new Error(`Invalid remainingPct for ${cleanId}: expected number in [0, 100]`);
    }
    const num = Number(input.remainingPct);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      throw new Error(`Invalid remainingPct for ${cleanId}: expected number in [0, 100]`);
    }
    remainingPct = Number(num.toFixed(2));
  }

  let creditsRemaining = null;
  if (input.creditsRemaining !== undefined && input.creditsRemaining !== null && input.creditsRemaining !== '') {
    if (typeof input.creditsRemaining === 'boolean') {
      throw new Error(`Invalid creditsRemaining for ${cleanId}: missing numeric value`);
    }
    if (typeof input.creditsRemaining === 'string' && !input.creditsRemaining.trim()) {
      throw new Error(`Invalid creditsRemaining for ${cleanId}: expected non-negative number`);
    }
    const num = Number(input.creditsRemaining);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Invalid creditsRemaining for ${cleanId}: expected non-negative number`);
    }
    creditsRemaining = Number(num.toFixed(4));
  }

  let creditsUnit = null;
  if (input.creditsUnit !== undefined && input.creditsUnit !== null && input.creditsUnit !== '') {
    const u = String(input.creditsUnit).trim().toLowerCase();
    if (!VALID_UNITS.has(u)) {
      throw new Error(`Invalid creditsUnit for ${cleanId}: expected usd|credits|windows`);
    }
    creditsUnit = u;
  }

  let windowKind = null;
  if (input.windowKind !== undefined && input.windowKind !== null && input.windowKind !== '') {
    const w = String(input.windowKind).trim().toLowerCase();
    if (!VALID_WINDOWS.has(w)) {
      throw new Error(`Invalid windowKind for ${cleanId}: expected 5h|daily|weekly|monthly|prepaid`);
    }
    windowKind = w;
  }

  let resetAt = null;
  if (input.resetAt) {
    const ms = parseIsoMs(String(input.resetAt));
    if (ms === null) throw new Error(`Invalid resetAt ISO timestamp for ${cleanId}`);
    resetAt = new Date(ms).toISOString();
  }

  let expiresAt = null;
  if (input.expiresAt) {
    const ms = parseIsoMs(String(input.expiresAt));
    if (ms === null) throw new Error(`Invalid expiresAt ISO timestamp for ${cleanId}`);
    expiresAt = new Date(ms).toISOString();
  }

  const rawSource = String(input.source || 'operator-recorded').trim().toLowerCase();
  const source = VALID_SOURCES.has(rawSource) ? rawSource : 'operator-recorded';

  return {
    remainingPct,
    creditsRemaining,
    creditsUnit,
    windowKind,
    resetAt,
    expiresAt,
    source,
    verified: remainingPct !== null || creditsRemaining !== null,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export function setAdapterQuota(adapterId, input = {}, { governorHome = '', quotasPath = '', nowMs = Date.now() } = {}) {
  const paths = resolveHostStatePaths(governorHome);
  const targetPath = quotasPath || paths.quotasPath;
  const record = normalizeQuotaInput(adapterId, input, nowMs);
  return withQuotasLock(targetPath, () => {
    const current = loadRecordedQuotas({ quotasPath: targetPath, strict: true });
    const next = {
      schemaVersion: QUOTAS_SCHEMA_VERSION,
      updatedAt: new Date(nowMs).toISOString(),
      adapters: {
        ...current.adapters,
        [String(adapterId).trim()]: record,
      },
    };
    writeJsonAtomic(targetPath, next);
    return { adapterId: String(adapterId).trim(), quota: record, quotasPath: targetPath };
  });
}

export function clearAdapterQuota(adapterId, { governorHome = '', quotasPath = '', nowMs = Date.now() } = {}) {
  const paths = resolveHostStatePaths(governorHome);
  const targetPath = quotasPath || paths.quotasPath;
  const cleanId = String(adapterId || '').trim();
  return withQuotasLock(targetPath, () => {
    const current = loadRecordedQuotas({ quotasPath: targetPath, strict: true });
    const adapters = { ...current.adapters };
    const existed = Object.prototype.hasOwnProperty.call(adapters, cleanId);
    delete adapters[cleanId];
    writeJsonAtomic(targetPath, {
      schemaVersion: QUOTAS_SCHEMA_VERSION,
      updatedAt: new Date(nowMs).toISOString(),
      adapters,
    });
    return { cleared: existed, adapterId: cleanId, quotasPath: targetPath };
  });
}

function isQuotaExhausted(quota) {
  if (!quota) return false;
  if (quota.remainingPct === 0) return true;
  if (quota.creditsRemaining === 0 && (quota.remainingPct === null || quota.remainingPct === undefined)) return true;
  return false;
}

function buildEffectiveQuota(recorded, healthEntry, circuitOpen, nowMs) {
  if (recorded && typeof recorded === 'object') {
    const updatedMs = parseIsoMs(recorded.updatedAt);
    const maxAgeMs = WINDOW_STALE_MS[recorded.windowKind] || WINDOW_STALE_MS.default;
    const inferredExhausted = circuitOpen && healthEntry?.lastErrorClass === 'QUOTA_EXHAUSTED';
    // Only resetAt replenishes an exhausted quota; past expiresAt keeps it expired/exhausted (DSH F2).
    const resetMs = parseIsoMs(recorded.resetAt || '');
    const exhaustedNow = isQuotaExhausted(recorded);
    const exhaustionResetPassed = !inferredExhausted && exhaustedNow && resetMs !== null && resetMs <= nowMs;
    const stale = exhaustionResetPassed || (updatedMs === null ? true : nowMs - updatedMs > maxAgeMs);
    if (exhaustionResetPassed) {
      return {
        remainingPct: null,
        creditsRemaining: null,
        creditsUnit: recorded.creditsUnit ?? null,
        windowKind: recorded.windowKind ?? null,
        resetAt: recorded.resetAt ?? null,
        expiresAt: recorded.expiresAt ?? null,
        source: recorded.source || 'operator-recorded',
        verified: false,
        updatedAt: recorded.updatedAt ?? null,
        stale: true,
      };
    }
    return {
      remainingPct: inferredExhausted ? 0 : (recorded.remainingPct ?? null),
      creditsRemaining: recorded.creditsRemaining ?? null,
      creditsUnit: recorded.creditsUnit ?? null,
      windowKind: (inferredExhausted ? healthEntry?.quotaWindowHint : null) || recorded.windowKind || null,
      resetAt: (inferredExhausted ? (healthEntry?.quotaRefreshAt || healthEntry?.circuitOpenUntil) : null) || recorded.resetAt || null,
      expiresAt: recorded.expiresAt ?? null,
      source: inferredExhausted ? 'health-circuit' : (recorded.source || 'operator-recorded'),
      verified: Boolean(recorded.verified || inferredExhausted),
      updatedAt: recorded.updatedAt ?? null,
      stale,
    };
  }

  if (circuitOpen && healthEntry?.lastErrorClass === 'QUOTA_EXHAUSTED') {
    return {
      remainingPct: 0,
      creditsRemaining: null,
      creditsUnit: null,
      windowKind: healthEntry?.quotaWindowHint || null,
      resetAt: healthEntry?.quotaRefreshAt || healthEntry?.circuitOpenUntil || null,
      expiresAt: null,
      source: 'health-circuit',
      verified: true,
      updatedAt: healthEntry?.lastErrorAt || null,
      stale: false,
    };
  }

  return {
    remainingPct: null,
    creditsRemaining: null,
    creditsUnit: null,
    windowKind: null,
    resetAt: null,
    expiresAt: null,
    source: 'unknown',
    verified: false,
    updatedAt: null,
    stale: false,
  };
}

function isQuotaExpired(quota, nowMs) {
  if (!quota?.expiresAt) return false;
  const expMs = parseIsoMs(quota.expiresAt);
  return expMs !== null && expMs <= nowMs;
}

function buildQuotaAwareRouting(policy, health, adaptersMap, nowMs) {
  const base = getEconomicRoutingAdvice(policy, { nowMs, health });
  const rankedAdapters = base.rankedAdapters
    .map((item) => {
      const adp = adaptersMap[item.id];
      const pct = adp?.quota?.remainingPct ?? null;
      const exhausted = isQuotaExhausted(adp?.quota);
      const expired = isQuotaExpired(adp?.quota, nowMs);
      const low = pct !== null && pct > 0 && pct <= 15;
      // Preserve circuit-open / exhausted / expired at rank 99 ahead of any quota-tier adjustment.
      const priority = item.circuitOpen || exhausted || expired ? 99 : low ? Math.min(98, item.priority + 10) : item.priority;
      const note = item.circuitOpen
        ? item.note
        : exhausted
          ? 'quota-exhausted'
          : expired
            ? 'quota-expired'
            : low
              ? `low-quota-reserve (${pct}%)`
              : item.note;
      return {
        ...item,
        priority,
        note,
        quotaPct: pct,
        quotaVerified: Boolean(adp?.quota?.verified),
      };
    })
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  return {
    ...base,
    rankedAdapters,
  };
}

function collectAlerts({ adapters, failurePatterns, radar, offPeak, nowMs }) {
  const alerts = [];
  const DAY_MS = 24 * 3600 * 1000;

  for (const [id, info] of Object.entries(adapters)) {
    const q = info.quota;
    if (info.health.circuitOpen) {
      alerts.push({
        severity: info.health.lastErrorClass === 'QUOTA_EXHAUSTED' ? 'CRITICAL' : 'WARN',
        code: 'CIRCUIT_OPEN',
        adapterId: id,
        message: `Circuit open for ${id} until ${info.health.circuitOpenUntil} (${info.health.lastErrorClass || 'UNKNOWN'})`,
        expiresAt: info.health.circuitOpenUntil || null,
        action: `agent-governor brain health reset ${id}`,
      });
    }
    if (isQuotaExhausted(q)) {
      alerts.push({
        severity: 'CRITICAL',
        code: 'QUOTA_EXHAUSTED',
        adapterId: id,
        message: `Quota exhausted for ${id}${q.resetAt ? ` (resets ${q.resetAt})` : ''}`,
        expiresAt: q.resetAt || null,
        action: 'route-to-healthy-independent-family',
      });
    } else if (q.remainingPct !== null && q.remainingPct <= 20) {
      alerts.push({
        severity: 'WARN',
        code: 'QUOTA_LOW',
        adapterId: id,
        message: `Quota low for ${id}: ${q.remainingPct}% remaining`,
        expiresAt: q.expiresAt || q.resetAt || null,
        action: 'preserve-margin-or-shift-batches',
      });
    }
    if (q.expiresAt) {
      const expMs = parseIsoMs(q.expiresAt);
      if (expMs !== null) {
        const deltaMs = expMs - nowMs;
        if (deltaMs <= 0) {
          alerts.push({
            severity: 'CRITICAL',
            code: 'QUOTA_EXPIRED',
            adapterId: id,
            message: `Recorded quota window for ${id} expired at ${q.expiresAt}`,
            expiresAt: q.expiresAt,
            action: `agent-governor brain host-state set-quota ${id} --pct <N>`,
          });
        } else if (deltaMs <= 3 * DAY_MS) {
          alerts.push({
            severity: deltaMs <= DAY_MS ? 'WARN' : 'INFO',
            code: 'QUOTA_EXPIRING_SOON',
            adapterId: id,
            message: `Quota window for ${id} expires at ${q.expiresAt} (${Math.round(deltaMs / 3600000)}h left)`,
            expiresAt: q.expiresAt,
            action: 'verify-or-utilize-before-expiry',
          });
        }
      }
    }
    if (!q.verified) {
      alerts.push({
        severity: 'INFO',
        code: 'QUOTA_UNVERIFIED',
        adapterId: id,
        message: `No verified live quota reading recorded for ${id}`,
        expiresAt: null,
        action: `agent-governor brain host-state set-quota ${id} --pct <N>`,
      });
    } else if (q.stale) {
      alerts.push({
        severity: 'WARN',
        code: 'QUOTA_STALE',
        adapterId: id,
        message: `Quota reading for ${id} is stale (updatedAt: ${q.updatedAt || 'unknown'})`,
        expiresAt: null,
        action: `agent-governor brain host-state set-quota ${id} --pct <N>`,
      });
    }
  }

  for (const [patternKey, count] of Object.entries(failurePatterns)) {
    if (count >= 2) {
      alerts.push({
        severity: 'WARN',
        code: 'RECURRING_FAILURE_PROMOTE_3R',
        adapterId: patternKey.split(':')[0] || null,
        message: `Failure pattern "${patternKey}" occurred ${count}x — compile into deterministic 3R test/gate`,
        expiresAt: null,
        action: 'compile-to-3R-deterministic-gate',
      });
    }
  }

  if (!radar.updatedAt) {
    alerts.push({
      severity: 'INFO',
      code: 'RADAR_MISSING',
      adapterId: null,
      message: 'Capability radar baseline has not been initialized yet',
      expiresAt: null,
      action: 'agent-governor brain radar --save',
    });
  } else {
    const radarMs = parseIsoMs(radar.updatedAt);
    if (radarMs !== null && nowMs - radarMs > 7 * DAY_MS) {
      alerts.push({
        severity: 'INFO',
        code: 'RADAR_STALE',
        adapterId: null,
        message: `Capability radar state is older than 7 days (updatedAt: ${radar.updatedAt})`,
        expiresAt: null,
        action: 'agent-governor brain radar --save',
      });
    }
  }

  if (offPeak.deepseek.offPeak) {
    alerts.push({
      severity: 'INFO',
      code: 'OFF_PEAK_ACTIVE',
      adapterId: 'dsh',
      message: `DeepSeek ${offPeak.deepseek.discountPct}% off-peak UTC window active until ${offPeak.deepseek.nextTransitionAt}`,
      expiresAt: offPeak.deepseek.nextTransitionAt,
      action: 'defer-bulk-batches-here',
    });
  }

  const order = { CRITICAL: 0, WARN: 1, INFO: 2 };
  return alerts.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9) || a.code.localeCompare(b.code));
}

export function evaluateHostAlerts(state, { severity = '' } = {}) {
  const list = Array.isArray(state?.alerts) ? state.alerts : [];
  if (!severity) return list;
  const target = String(severity).trim().toUpperCase();
  return list.filter((a) => a.severity === target);
}

export function buildHostState({
  governorHome = '',
  repoRoot = '',
  nowMs = Date.now(),
} = {}) {
  const paths = resolveHostStatePaths(governorHome);
  const policy = loadPolicy(repoRoot, paths.policyPath);
  const health = loadHealth(paths.healthPath);
  const recordedQuotas = loadRecordedQuotas({ quotasPath: paths.quotasPath });
  const failurePatterns = countFailurePatterns(paths.failuresLogPath);
  const radarRaw = readJsonSafe(paths.radarStatePath);
  const openLoopsFull = getCommitmentsSummary(paths.commitmentsPath);
  const resolvedModels = listResolvedModels(policy);
  const offPeak = { deepseek: computeDeepSeekOffPeakState(nowMs) };

  const adapters = {};
  const activeIds = (policy.activeAdapters || []).filter((id) => isAdapterEnabled(policy, id) && policy.adapters?.[id]);

  for (const id of activeIds) {
    const spec = policy.adapters[id];
    const hRaw = health.adapters?.[id] || {};
    const circuitOpen = isCircuitOpen(health, id, nowMs);
    const quota = buildEffectiveQuota(recordedQuotas.adapters[id] || null, hRaw, circuitOpen, nowMs);
    const adapterFailures = Object.entries(failurePatterns)
      .filter(([k]) => k.startsWith(`${id}:`))
      .map(([patternKey, count]) => ({ patternKey, count, promoteTo3R: count >= 2 }));

    adapters[id] = {
      id,
      family: spec.family || 'unknown',
      costTier: spec.costTier || 'unknown',
      privacy: spec.privacy || 'unknown',
      capabilities: spec.capabilities || {},
      models: resolvedModels[id] || null,
      health: {
        successes: Number(hRaw.successes || 0),
        failures: Number(hRaw.failures || 0),
        consecutiveFailures: Number(hRaw.consecutiveFailures || 0),
        reliabilityPrior: hRaw.reliabilityPrior ?? 0.8,
        circuitOpen,
        circuitOpenUntil: hRaw.circuitOpenUntil || null,
        lastErrorClass: hRaw.lastErrorClass || null,
        lastErrorAt: hRaw.lastErrorAt || null,
        lastSuccessAt: hRaw.lastSuccessAt || null,
      },
      quota,
      failureRecurrence: adapterFailures,
      effectiveAvailable: !circuitOpen && !isQuotaExhausted(quota) && !isQuotaExpired(quota, nowMs),
    };
  }

  const radar = {
    updatedAt: radarRaw?.updatedAt || null,
    weeklyWindowStart: radarRaw?.weeklyWindowStart || null,
    weeklySurfacedCount: Number(radarRaw?.weeklySurfacedCount || 0),
    maxCandidates: Number(radarRaw?.maxCandidates || 3),
    cliVersions: Object.fromEntries(
      Object.entries(radarRaw?.snapshot || {}).map(([k, v]) => [k, v?.cliVersion || '']),
    ),
  };

  const openLoops = {
    openCount: openLoopsFull.openCount,
    totalCreated: openLoopsFull.totalCreated,
    totalDone: openLoopsFull.totalDone,
    totalDropped: openLoopsFull.totalDropped,
    conservationOk: openLoopsFull.conservationOk,
  };

  const routing = buildQuotaAwareRouting(policy, health, adapters, nowMs);
  const alerts = collectAlerts({ adapters, failurePatterns, radar, offPeak, nowMs });
  if (recordedQuotas.readError) {
    alerts.unshift({
      severity: 'WARN',
      code: 'QUOTAS_READ_ERROR',
      adapterId: null,
      message: `Could not read ${paths.quotasPath}: ${recordedQuotas.readError}`,
      expiresAt: null,
      action: 'inspect-or-repair-quotas-json',
    });
  }

  const healthyAdapters = Object.values(adapters).filter((a) => a.effectiveAvailable).length;
  const circuitOpenCount = Object.values(adapters).filter((a) => a.health.circuitOpen).length;
  const unverifiedQuotaCount = Object.values(adapters).filter((a) => !a.quota.verified).length;
  const criticalAlertCount = alerts.filter((a) => a.severity === 'CRITICAL').length;
  const warnAlertCount = alerts.filter((a) => a.severity === 'WARN').length;
  const infoAlertCount = alerts.filter((a) => a.severity === 'INFO').length;

  return {
    schemaVersion: HOST_STATE_SCHEMA_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    paths: {
      hostStatePath: paths.hostStatePath,
      quotasPath: paths.quotasPath,
    },
    offPeak,
    summary: {
      totalActiveAdapters: activeIds.length,
      healthyAdapters,
      circuitOpenCount,
      unverifiedQuotaCount,
      criticalAlertCount,
      warnAlertCount,
      infoAlertCount,
    },
    adapters,
    radar,
    openLoops,
    routing,
    alerts,
  };
}

export function loadCachedHostState({ governorHome = '', hostStatePath = '' } = {}) {
  const targetPath = hostStatePath || resolveHostStatePaths(governorHome).hostStatePath;
  return readJsonSafe(targetPath);
}

export function refreshHostState({ governorHome = '', repoRoot = '', hostStatePath = '', nowMs = Date.now() } = {}) {
  const paths = resolveHostStatePaths(governorHome);
  const targetPath = hostStatePath || paths.hostStatePath;
  const state = buildHostState({ governorHome: paths.governorHome, repoRoot, nowMs });
  state.paths.hostStatePath = targetPath;
  writeJsonAtomic(targetPath, state);
  return state;
}
