/**
 * @forensic-contract
 * @id AG-HOST-001
 * @origin brain-coordinator-layer2-host-state
 * @invariant Unifies policy, health, failures, radar, open-loops, off-peak UTC flags, and verified quotas into atomic 0600 host-state.json without fabricating unknown percentages
 * @blast-radius local-fs, zero-network, no-shell
 * @golden-test typeof buildHostState === "function" -> true
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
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
import { withGovernorFileLock } from './governor-file-lock.mjs';
import { buildQuotaGovernorSnapshotKey, countLiveQuotaReservations, loadQuotaGovernorState } from './quota-governor.mjs';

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

function fileMtimeMs(filePath) {
  try {
    return existsSync(filePath) ? statSync(filePath).mtimeMs : null;
  } catch {
    return null;
  }
}

export function resolveHostStatePaths(governorHome = '') {
  const home = governorHome || resolveGovernorHome();
  return {
    governorHome: home,
    hostStatePath: join(home, 'host-state.json'),
    quotasPath: join(home, 'quotas.json'),
    quotaGovernorPath: join(home, 'quota-governor.json'),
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

function withQuotasLock(targetPath, fn) {
  return withGovernorFileLock(targetPath, fn);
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

  let callsRemaining = null;
  if (input.callsRemaining !== undefined && input.callsRemaining !== null && input.callsRemaining !== '') {
    if (typeof input.callsRemaining === 'boolean') {
      throw new Error(`Invalid callsRemaining for ${cleanId}: missing numeric value`);
    }
    if (typeof input.callsRemaining === 'string' && !input.callsRemaining.trim()) {
      throw new Error(`Invalid callsRemaining for ${cleanId}: expected a non-negative integer`);
    }
    const num = Number(input.callsRemaining);
    if (!Number.isInteger(num) || num < 0) {
      throw new Error(`Invalid callsRemaining for ${cleanId}: expected a non-negative integer`);
    }
    callsRemaining = num;
  }

  let maxConcurrent = null;
  if (input.maxConcurrent !== undefined && input.maxConcurrent !== null && input.maxConcurrent !== '') {
    if (typeof input.maxConcurrent === 'boolean') {
      throw new Error(`Invalid maxConcurrent for ${cleanId}: missing numeric value`);
    }
    if (typeof input.maxConcurrent === 'string' && !input.maxConcurrent.trim()) {
      throw new Error(`Invalid maxConcurrent for ${cleanId}: expected a positive integer`);
    }
    const num = Number(input.maxConcurrent);
    if (!Number.isInteger(num) || num < 1) {
      throw new Error(`Invalid maxConcurrent for ${cleanId}: expected a positive integer`);
    }
    maxConcurrent = num;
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
    callsRemaining,
    maxConcurrent,
    creditsUnit,
    windowKind,
    resetAt,
    expiresAt,
    source,
    verified: remainingPct !== null || creditsRemaining !== null || callsRemaining !== null,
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
  if (quota.callsRemaining === 0) return true;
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
        callsRemaining: null,
        maxConcurrent: recorded.maxConcurrent ?? null,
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
      callsRemaining: inferredExhausted ? 0 : (recorded.callsRemaining ?? null),
      maxConcurrent: recorded.maxConcurrent ?? null,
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
      callsRemaining: 0,
      maxConcurrent: null,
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
    callsRemaining: null,
    maxConcurrent: null,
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
      const governorExhaustedUntil = adp?.quotaGovernor?.exhaustedUntil || '';
      const governorExhaustedMs = parseIsoMs(governorExhaustedUntil);
      const governorExhausted = Number.isFinite(governorExhaustedMs) && governorExhaustedMs > nowMs;
      const governorBudgetExhausted = Boolean(adp?.quotaGovernor?.budgetExhausted);
      const low = pct !== null && pct > 0 && pct <= 15;
      // Preserve circuit-open / quarantined / exhausted / expired at rank 99 ahead of
      // any quota-tier adjustment (rank 99 must never be numerically improved to 98).
      const priority =
        item.circuitOpen ||
        item.quarantined ||
        item.priority >= 99 ||
        exhausted ||
        expired ||
        governorExhausted ||
        governorBudgetExhausted
        ? 99
        : low
          ? Math.min(98, item.priority + 10)
          : item.priority;
      const note = item.circuitOpen
        ? item.note
        : item.quarantined
          ? item.note
        : exhausted
          ? 'quota-exhausted'
          : expired
            ? 'quota-expired'
            : governorExhausted
              ? 'quota-governor-exhausted'
              : governorBudgetExhausted
                ? 'quota-governor-budget-exhausted'
                : low
                  ? `low-quota-reserve (${pct}%)`
                  : item.note;
      return {
        ...item,
        priority,
        note,
        quotaPct: pct,
        quotaVerified: Boolean(adp?.quota?.verified),
        quotaGovernorExhausted: governorExhausted,
        quotaGovernorBudgetExhausted: governorBudgetExhausted,
      };
    })
    .sort((a, b) =>
      a.priority - b.priority ||
      (a.costWeight ?? 99) - (b.costWeight ?? 99) ||
      a.id.localeCompare(b.id),
    );

  return {
    ...base,
    rankedAdapters,
  };
}

function collectAlerts({ adapters, failurePatterns, radar, offPeak, nowMs, quotaGovernor = null }) {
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
    const gov = info.quotaGovernor;
    if (gov) {
      const govUntilMs = parseIsoMs(gov.exhaustedUntil || '');
      if (Number.isFinite(govUntilMs) && govUntilMs > nowMs) {
        alerts.push({
          severity: 'CRITICAL',
          code: 'QUOTA_GOVERNOR_EXHAUSTED',
          adapterId: id,
          message: `Quota governor blocks ${id} until ${gov.exhaustedUntil} (${gov.lastErrorClass || 'QUOTA_EXHAUSTED'})`,
          expiresAt: gov.exhaustedUntil,
          action: 'route-to-healthy-independent-family-or-wait-for-reset',
        });
      } else if (
        Number.isFinite(gov.callsRemaining)
        && gov.callsRemaining > 0
        && (gov.windowConsumed + gov.activeReservations) >= gov.callsRemaining
      ) {
        alerts.push({
          severity: 'WARN',
          code: 'QUOTA_GOVERNOR_BUDGET_EXHAUSTED',
          adapterId: id,
          message: `Quota governor call budget for ${id} is exhausted (${gov.windowConsumed}/${gov.callsRemaining} used, ${gov.activeReservations} in flight)`,
          expiresAt: null,
          action: 'increase-policy-budget-or-wait-for-a-new-provider-snapshot',
        });
      }
    }
  }

  if (quotaGovernor?.readError) {
    alerts.push({
      severity: 'WARN',
      code: 'QUOTA_GOVERNOR_READ_ERROR',
      adapterId: null,
      message: `Could not read quota governor ledger: ${quotaGovernor.readError}`,
      expiresAt: null,
      action: 'inspect-or-repair-quota-governor-json',
    });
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
  const quotaGovernor = loadQuotaGovernorState({ ledgerPath: paths.quotaGovernorPath });
  const failurePatterns = countFailurePatterns(paths.failuresLogPath);
  const radarRaw = readJsonSafe(paths.radarStatePath);
  const openLoopsFull = getCommitmentsSummary(paths.commitmentsPath);
  const resolvedModels = listResolvedModels(policy);
  const offPeak = { deepseek: computeDeepSeekOffPeakState(nowMs) };

  const adapters = {};
  const activeIds = (policy.activeAdapters || []).filter((id) => isAdapterEnabled(policy, id) && policy.adapters?.[id]);

  for (const id of activeIds) {
    const spec = policy.adapters[id];
    const quotaRecord = recordedQuotas.adapters[id] || null;
    const hRaw = health.adapters?.[id] || {};
    const circuitOpen = isCircuitOpen(health, id, nowMs);
    const quota = buildEffectiveQuota(quotaRecord, hRaw, circuitOpen, nowMs);
    const rawGovernor = quotaGovernor.adapters?.[id] || null;
    const recordCalls = quotaRecord?.callsRemaining ?? null;
    const recordResetMs = quotaRecord?.resetAt ? parseIsoMs(quotaRecord.resetAt) : NaN;
    const effectiveRecordCalls = recordCalls === 0 && Number.isFinite(recordResetMs) && recordResetMs <= nowMs
      ? null
      : recordCalls;
    const recordMaxConcurrent = quotaRecord?.maxConcurrent ?? null;
    const recordedSnapshotKey = buildQuotaGovernorSnapshotKey({
      callsRemaining: effectiveRecordCalls,
      maxConcurrent: recordMaxConcurrent,
      quotaUpdatedAt: quotaRecord?.updatedAt || null,
    });
    const governorSnapshotFresh = Boolean(rawGovernor) && rawGovernor.snapshotKey === recordedSnapshotKey;
    const governorActiveReservations = rawGovernor
      ? countLiveQuotaReservations(rawGovernor.reservations, nowMs)
      : 0;
    const governorWindowConsumed = rawGovernor
      ? (governorSnapshotFresh ? rawGovernor.windowConsumed : 0)
      : 0;
    const governorCallsRemaining = rawGovernor
      ? (governorSnapshotFresh ? rawGovernor.callsRemaining : effectiveRecordCalls)
      : null;
    const governorMaxConcurrent = rawGovernor
      ? (governorSnapshotFresh ? rawGovernor.maxConcurrent : recordMaxConcurrent)
      : null;
    const governorBudgetExhausted = Boolean(rawGovernor)
      && Number.isFinite(governorCallsRemaining)
      && (governorWindowConsumed + governorActiveReservations) >= governorCallsRemaining;
    const quotaGovernorView = rawGovernor
      ? {
          callsRemaining: governorCallsRemaining,
          maxConcurrent: governorMaxConcurrent,
          activeReservations: governorActiveReservations,
          windowConsumed: governorWindowConsumed,
          budgetExhausted: governorBudgetExhausted,
          snapshotFresh: governorSnapshotFresh,
          callsSucceeded: rawGovernor.callsSucceeded,
          callsFailed: rawGovernor.callsFailed,
          callsInvalidated: rawGovernor.callsInvalidated,
          reservationsExpired: rawGovernor.reservationsExpired,
          exhaustedUntil: rawGovernor.exhaustedUntil,
          lastErrorClass: rawGovernor.lastErrorClass,
          lastErrorAt: rawGovernor.lastErrorAt,
          lastInvalidationReason: rawGovernor.lastInvalidationReason,
          lastInvalidationRevision: rawGovernor.lastInvalidationRevision,
          lastInvalidationAt: rawGovernor.lastInvalidationAt,
          updatedAt: rawGovernor.updatedAt,
        }
      : null;
    const governorExhaustedMs = parseIsoMs(quotaGovernorView?.exhaustedUntil || '');
    const governorExhausted = Number.isFinite(governorExhaustedMs) && governorExhaustedMs > nowMs;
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
      quotaGovernor: quotaGovernorView,
      failureRecurrence: adapterFailures,
      effectiveAvailable: !circuitOpen
        && !isQuotaExhausted(quota)
        && !isQuotaExpired(quota, nowMs)
        && !governorExhausted
        && !governorBudgetExhausted,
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
  const alerts = collectAlerts({ adapters, failurePatterns, radar, offPeak, nowMs, quotaGovernor });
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
  const cacheInputs = {
    policyPath: fileMtimeMs(paths.policyPath),
    healthPath: fileMtimeMs(paths.healthPath),
    quotasPath: fileMtimeMs(paths.quotasPath),
    quotaGovernorPath: fileMtimeMs(paths.quotaGovernorPath),
    failuresLogPath: fileMtimeMs(paths.failuresLogPath),
    radarStatePath: fileMtimeMs(paths.radarStatePath),
    commitmentsPath: fileMtimeMs(paths.commitmentsPath),
  };

  return {
    schemaVersion: HOST_STATE_SCHEMA_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    paths: {
      hostStatePath: paths.hostStatePath,
      quotasPath: paths.quotasPath,
      quotaGovernorPath: paths.quotaGovernorPath,
    },
    cacheInputs,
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

export function loadCachedHostState({
  governorHome = '',
  hostStatePath = '',
  maxAgeMs = 5 * 60 * 1000,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveHostStatePaths(governorHome);
  const targetPath = hostStatePath || paths.hostStatePath;
  const state = readJsonSafe(targetPath);
  if (!state || state.schemaVersion !== HOST_STATE_SCHEMA_VERSION) return null;
  let cacheMtime = 0;
  try { cacheMtime = statSync(targetPath).mtimeMs; } catch { return null; }
  const updatedMs = Date.parse(state.updatedAt || '');
  if (!Number.isFinite(updatedMs)) return null;
  if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && nowMs - updatedMs > maxAgeMs) return null;
  // Never serve a cached view whose inputs changed after it was written: the GUI would
  // otherwise keep showing a stale executor, health or quota after an external update.
  const inputs = [
    ['policyPath', paths.policyPath],
    ['healthPath', paths.healthPath],
    ['quotasPath', paths.quotasPath],
    ['quotaGovernorPath', paths.quotaGovernorPath],
    ['failuresLogPath', paths.failuresLogPath],
    ['radarStatePath', paths.radarStatePath],
    ['commitmentsPath', paths.commitmentsPath],
  ];
  const recordedInputs = state.cacheInputs && typeof state.cacheInputs === 'object' ? state.cacheInputs : null;
  for (const [key, input] of inputs) {
    try {
      const currentMtime = fileMtimeMs(input);
      if (recordedInputs && Object.prototype.hasOwnProperty.call(recordedInputs, key)) {
        const recordedMtime = recordedInputs[key];
        const recordedExists = recordedMtime !== null && recordedMtime !== undefined;
        const currentExists = currentMtime !== null;
        if (recordedExists !== currentExists) return null;
        if (currentExists) {
          const currentNumeric = Number(currentMtime);
          const recordedNumeric = Number(recordedMtime);
          if (!Number.isFinite(currentNumeric) || !Number.isFinite(recordedNumeric)) return null;
          if (Math.abs(currentNumeric - recordedNumeric) > 0.001) return null;
        }
      } else if (currentMtime !== null && currentMtime > cacheMtime) {
        // Legacy cached state without an input manifest: keep the mtime-vs-cache check.
        return null;
      }
    } catch {
      return null;
    }
  }
  return state;
}

export function refreshHostState({ governorHome = '', repoRoot = '', hostStatePath = '', nowMs = Date.now() } = {}) {
  const paths = resolveHostStatePaths(governorHome);
  const targetPath = hostStatePath || paths.hostStatePath;
  const state = buildHostState({ governorHome: paths.governorHome, repoRoot, nowMs });
  state.paths.hostStatePath = targetPath;
  writeJsonAtomic(targetPath, state);
  return state;
}
