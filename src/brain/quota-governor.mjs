/**
 * @forensic-contract
 * @id AG-QUOTA-GOV-001
 * @origin global quota governor for shared CLI/GUI/provider calls (2026-12-29)
 * @invariant Provider calls reserve capacity atomically across processes before dispatch; leases reconcile to success, failure or invalidation; QUOTA_EXHAUSTED blocks new calls until the recorded reset.
 * @blast-radius local-fs, zero-network, no-shell
 * @golden-test test/quota-governor.test.mjs
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { resolveGovernorHome } from './health.mjs';
import { withGovernorFileLock } from './governor-file-lock.mjs';

export const QUOTA_GOVERNOR_SCHEMA_VERSION = 'quota-governor-v1';
export const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_EXHAUSTED_COOLDOWN_MS = 15 * 60 * 1000;
const VALID_OUTCOMES = new Set(['success', 'failed', 'invalidated']);

function toIso(ms) {
  return new Date(ms).toISOString();
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== 'string') return NaN;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : NaN;
}

function nonNegativeIntOrNull(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function positiveIntOrNull(value) {
  const n = nonNegativeIntOrNull(value);
  return n !== null && n >= 1 ? n : null;
}

export function buildQuotaGovernorSnapshotKey({
  callsRemaining = null,
  maxConcurrent = null,
  quotaUpdatedAt = null,
} = {}) {
  const calls = nonNegativeIntOrNull(callsRemaining);
  const concurrent = positiveIntOrNull(maxConcurrent);
  if (calls === null && concurrent === null) return '';
  return `${typeof quotaUpdatedAt === 'string' ? quotaUpdatedAt : ''}|${calls ?? 'null'}|${concurrent ?? 'null'}`;
}

export function countLiveQuotaReservations(reservations = {}, nowMs = Date.now()) {
  if (!reservations || typeof reservations !== 'object' || Array.isArray(reservations)) return 0;
  let live = 0;
  for (const res of Object.values(reservations)) {
    if (!res || typeof res !== 'object' || Array.isArray(res)) continue;
    const expMs = parseIsoMs(res.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
    const pid = Number(res.pid);
    if (Number.isSafeInteger(pid) && pid > 0 && !isPidAlive(pid)) continue;
    live += 1;
  }
  return live;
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

function defaultLedger() {
  return { schemaVersion: QUOTA_GOVERNOR_SCHEMA_VERSION, updatedAt: null, adapters: {} };
}

function defaultAdapterState() {
  return {
    snapshotKey: '',
    baselineUpdatedAt: null,
    callsRemaining: null,
    maxConcurrent: null,
    windowConsumed: 0,
    callsSucceeded: 0,
    callsFailed: 0,
    callsInvalidated: 0,
    reservationsExpired: 0,
    reservations: {},
    exhaustedUntil: null,
    lastErrorClass: null,
    lastErrorAt: null,
    lastExhaustedReason: null,
    lastInvalidationReason: null,
    lastInvalidationRevision: null,
    lastInvalidationAt: null,
    updatedAt: null,
  };
}

function normalizeAdapterState(raw) {
  const base = defaultAdapterState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const reservations = {};
  if (raw.reservations && typeof raw.reservations === 'object' && !Array.isArray(raw.reservations)) {
    for (const [token, res] of Object.entries(raw.reservations)) {
      if (!res || typeof res !== 'object' || Array.isArray(res)) continue;
      reservations[String(token)] = {
        token: String(token),
        pid: Number.isSafeInteger(Number(res.pid)) ? Number(res.pid) : null,
        owner: String(res.owner || ''),
        createdAt: typeof res.createdAt === 'string' ? res.createdAt : null,
        expiresAt: typeof res.expiresAt === 'string' ? res.expiresAt : null,
      };
    }
  }
  return {
    ...base,
    snapshotKey: typeof raw.snapshotKey === 'string' ? raw.snapshotKey : '',
    baselineUpdatedAt: typeof raw.baselineUpdatedAt === 'string' ? raw.baselineUpdatedAt : null,
    callsRemaining: nonNegativeIntOrNull(raw.callsRemaining),
    maxConcurrent: positiveIntOrNull(raw.maxConcurrent),
    windowConsumed: Math.max(0, Number(raw.windowConsumed) || 0),
    callsSucceeded: Math.max(0, Number(raw.callsSucceeded) || 0),
    callsFailed: Math.max(0, Number(raw.callsFailed) || 0),
    callsInvalidated: Math.max(0, Number(raw.callsInvalidated) || 0),
    reservationsExpired: Math.max(0, Number(raw.reservationsExpired) || 0),
    reservations,
    activeReservations: Object.keys(reservations).length,
    exhaustedUntil: typeof raw.exhaustedUntil === 'string' ? raw.exhaustedUntil : null,
    lastErrorClass: typeof raw.lastErrorClass === 'string' ? raw.lastErrorClass : null,
    lastErrorAt: typeof raw.lastErrorAt === 'string' ? raw.lastErrorAt : null,
    lastExhaustedReason: typeof raw.lastExhaustedReason === 'string' ? raw.lastExhaustedReason : null,
    lastInvalidationReason: typeof raw.lastInvalidationReason === 'string' ? raw.lastInvalidationReason : null,
    lastInvalidationRevision: typeof raw.lastInvalidationRevision === 'string' ? raw.lastInvalidationRevision : null,
    lastInvalidationAt: typeof raw.lastInvalidationAt === 'string' ? raw.lastInvalidationAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

function serializeAdapter(entry) {
  const { activeReservations, ...rest } = entry;
  return rest;
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, filePath);
  return filePath;
}

export function resolveQuotaGovernorPaths({ governorHome = '', ledgerPath = '' } = {}) {
  const home = governorHome || resolveGovernorHome();
  return { governorHome: home, ledgerPath: ledgerPath || join(home, 'quota-governor.json') };
}

export function loadQuotaGovernorState({ governorHome = '', ledgerPath = '' } = {}) {
  const resolved = resolveQuotaGovernorPaths({ governorHome, ledgerPath }).ledgerPath;
  if (!existsSync(resolved)) return defaultLedger();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (err) {
    return { ...defaultLedger(), readError: `QUOTA_GOVERNOR_READ_FAILED: ${err?.message || String(err)}` };
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || parsed.schemaVersion !== QUOTA_GOVERNOR_SCHEMA_VERSION
    || !parsed.adapters
    || typeof parsed.adapters !== 'object'
    || Array.isArray(parsed.adapters)
  ) {
    return { ...defaultLedger(), readError: 'QUOTA_GOVERNOR_SCHEMA_INVALID' };
  }
  const adapters = {};
  for (const [id, raw] of Object.entries(parsed.adapters)) adapters[id] = normalizeAdapterState(raw);
  return {
    schemaVersion: QUOTA_GOVERNOR_SCHEMA_VERSION,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    adapters,
  };
}

function persistLedger(ledgerPath, ledger, nowMs) {
  const adapters = {};
  for (const [id, entry] of Object.entries(ledger.adapters || {})) {
    adapters[id] = serializeAdapter(entry);
  }
  writeJsonAtomic(ledgerPath, {
    schemaVersion: QUOTA_GOVERNOR_SCHEMA_VERSION,
    updatedAt: toIso(nowMs),
    adapters,
  });
}

function denied(adapterId, reason, extra = {}) {
  return { allowed: false, enforced: true, adapterId, reason, ...extra };
}

export function reserveQuotaCall(adapterId, {
  callsRemaining = null,
  maxConcurrent = null,
  quotaUpdatedAt = null,
  owner = '',
  ttlMs = DEFAULT_RESERVATION_TTL_MS,
  nowMs = Date.now(),
  governorHome = '',
  ledgerPath = '',
} = {}) {
  const cleanId = String(adapterId || '').trim();
  if (!cleanId) throw new Error('adapterId must be non-empty');
  const callsLimit = nonNegativeIntOrNull(callsRemaining);
  const concurrentLimit = positiveIntOrNull(maxConcurrent);
  const paths = resolveQuotaGovernorPaths({ governorHome, ledgerPath });
  const hasConfig = callsLimit !== null || concurrentLimit !== null;
  if (!hasConfig && !existsSync(paths.ledgerPath)) {
    return { allowed: true, enforced: false, token: null, reason: 'unconfigured', adapterId: cleanId };
  }
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_RESERVATION_TTL_MS;
  try {
    return withGovernorFileLock(paths.ledgerPath, () => {
      const current = loadQuotaGovernorState({ ledgerPath: paths.ledgerPath });
      if (current.readError) {
        return denied(cleanId, 'QUOTA_GOVERNOR_LEDGER_UNREADABLE', { error: current.readError });
      }
      const existing = current.adapters[cleanId] || null;
      const existingExhaustedMs = existing?.exhaustedUntil ? parseIsoMs(existing.exhaustedUntil) : NaN;
      if (!hasConfig) {
        if (Number.isFinite(existingExhaustedMs) && existingExhaustedMs > nowMs) {
          return denied(cleanId, 'QUOTA_GOVERNOR_EXHAUSTED', { exhaustedUntil: existing.exhaustedUntil });
        }
        return { allowed: true, enforced: false, token: null, reason: 'unconfigured', adapterId: cleanId };
      }
      const next = existing
        ? { ...existing, reservations: { ...existing.reservations } }
        : defaultAdapterState();
      let dirty = false;
      let pruned = 0;
      for (const [token, res] of Object.entries(next.reservations)) {
        const expMs = parseIsoMs(res.expiresAt);
        const ownerPid = Number(res.pid);
        const ownerDead = Number.isSafeInteger(ownerPid) && ownerPid > 0 && !isPidAlive(ownerPid);
        if (!Number.isFinite(expMs) || expMs <= nowMs || ownerDead) {
          delete next.reservations[token];
          pruned += 1;
        }
      }
      if (pruned > 0) {
        next.reservationsExpired += pruned;
        dirty = true;
      }
      const snapshotKey = buildQuotaGovernorSnapshotKey({
        callsRemaining: callsLimit,
        maxConcurrent: concurrentLimit,
        quotaUpdatedAt,
      });
      const incomingSnapshotMs = parseIsoMs(quotaUpdatedAt);
      const baselineMs = parseIsoMs(next.baselineUpdatedAt);
      const staleSnapshot = Number.isFinite(incomingSnapshotMs)
        && Number.isFinite(baselineMs)
        && incomingSnapshotMs < baselineMs;
      if (!staleSnapshot && next.snapshotKey !== snapshotKey) {
        next.snapshotKey = snapshotKey;
        next.baselineUpdatedAt = typeof quotaUpdatedAt === 'string' ? quotaUpdatedAt : null;
        next.callsRemaining = callsLimit;
        next.maxConcurrent = concurrentLimit;
        next.windowConsumed = 0;
        dirty = true;
      } else if (!staleSnapshot) {
        next.callsRemaining = callsLimit;
        next.maxConcurrent = concurrentLimit;
      }
      const exhaustedMs = next.exhaustedUntil ? parseIsoMs(next.exhaustedUntil) : NaN;
      if (Number.isFinite(exhaustedMs) && exhaustedMs <= nowMs) {
        next.exhaustedUntil = null;
        dirty = true;
      }
      const active = Object.keys(next.reservations).length;
      if (Number.isFinite(exhaustedMs) && exhaustedMs > nowMs) {
        if (dirty) {
          next.updatedAt = toIso(nowMs);
          current.adapters[cleanId] = next;
          persistLedger(paths.ledgerPath, current, nowMs);
        }
        return denied(cleanId, 'QUOTA_GOVERNOR_EXHAUSTED', { exhaustedUntil: next.exhaustedUntil });
      }
      if (next.callsRemaining !== null) {
        const used = next.windowConsumed + active;
        if (used >= next.callsRemaining) {
          if (dirty) {
            next.updatedAt = toIso(nowMs);
            current.adapters[cleanId] = next;
            persistLedger(paths.ledgerPath, current, nowMs);
          }
          return denied(cleanId, 'QUOTA_GOVERNOR_CALL_BUDGET_EXHAUSTED', {
            callsRemaining: next.callsRemaining,
            windowConsumed: next.windowConsumed,
            activeReservations: active,
          });
        }
      }
      if (next.maxConcurrent !== null && active >= next.maxConcurrent) {
        if (dirty) {
          next.updatedAt = toIso(nowMs);
          current.adapters[cleanId] = next;
          persistLedger(paths.ledgerPath, current, nowMs);
        }
        return denied(cleanId, 'QUOTA_GOVERNOR_CONCURRENCY_EXCEEDED', {
          maxConcurrent: next.maxConcurrent,
          activeReservations: active,
        });
      }
      const token = randomUUID();
      next.reservations[token] = {
        token,
        pid: process.pid,
        owner: String(owner || ''),
        createdAt: toIso(nowMs),
        expiresAt: toIso(nowMs + ttl),
      };
      next.activeReservations = Object.keys(next.reservations).length;
      next.updatedAt = toIso(nowMs);
      current.adapters[cleanId] = next;
      persistLedger(paths.ledgerPath, current, nowMs);
      return {
        allowed: true,
        enforced: true,
        adapterId: cleanId,
        token,
        reason: 'ok',
        callsRemaining: next.callsRemaining,
        maxConcurrent: next.maxConcurrent,
        windowConsumed: next.windowConsumed,
        activeReservations: next.activeReservations,
        ledgerPath: paths.ledgerPath,
      };
    });
  } catch (err) {
    return denied(cleanId, 'QUOTA_GOVERNOR_LOCK_FAILED', { error: String(err?.message || err) });
  }
}

export function completeQuotaCall(adapterId, token, {
  outcome = 'success',
  nowMs = Date.now(),
  governorHome = '',
  ledgerPath = '',
} = {}) {
  const cleanId = String(adapterId || '').trim();
  if (!cleanId) throw new Error('adapterId must be non-empty');
  if (!VALID_OUTCOMES.has(outcome)) throw new Error(`Invalid quota call outcome: ${outcome}`);
  if (!token) return { reconciled: false, reason: 'MISSING_RESERVATION_TOKEN' };
  const paths = resolveQuotaGovernorPaths({ governorHome, ledgerPath });
  try {
    return withGovernorFileLock(paths.ledgerPath, () => {
      const current = loadQuotaGovernorState({ ledgerPath: paths.ledgerPath });
      if (current.readError) return { reconciled: false, error: current.readError };
      const entry = current.adapters[cleanId];
      if (!entry?.reservations?.[token]) {
        return { reconciled: false, reason: 'RESERVATION_NOT_FOUND' };
      }
      delete entry.reservations[token];
      if (outcome === 'success') {
        entry.callsSucceeded += 1;
        entry.windowConsumed += 1;
      } else if (outcome === 'invalidated') {
        entry.callsInvalidated += 1;
        entry.windowConsumed += 1;
      } else {
        entry.callsFailed += 1;
      }
      entry.activeReservations = Object.keys(entry.reservations).length;
      entry.updatedAt = toIso(nowMs);
      persistLedger(paths.ledgerPath, current, nowMs);
      return {
        reconciled: true,
        adapterId: cleanId,
        outcome,
        callsSucceeded: entry.callsSucceeded,
        callsFailed: entry.callsFailed,
        callsInvalidated: entry.callsInvalidated,
        windowConsumed: entry.windowConsumed,
        activeReservations: entry.activeReservations,
      };
    });
  } catch (err) {
    return { reconciled: false, error: String(err?.message || err) };
  }
}

export function markQuotaExhausted(adapterId, {
  until = '',
  errorClass = 'QUOTA_EXHAUSTED',
  reason = '',
  nowMs = Date.now(),
  governorHome = '',
  ledgerPath = '',
} = {}) {
  const cleanId = String(adapterId || '').trim();
  if (!cleanId) throw new Error('adapterId must be non-empty');
  const requestedMs = parseIsoMs(until);
  const exhaustedMs = Number.isFinite(requestedMs) && requestedMs > nowMs
    ? requestedMs
    : nowMs + DEFAULT_EXHAUSTED_COOLDOWN_MS;
  const exhaustedUntil = toIso(exhaustedMs);
  const paths = resolveQuotaGovernorPaths({ governorHome, ledgerPath });
  try {
    return withGovernorFileLock(paths.ledgerPath, () => {
      const current = loadQuotaGovernorState({ ledgerPath: paths.ledgerPath });
      if (current.readError) return { recorded: false, error: current.readError };
      const entry = current.adapters[cleanId] || defaultAdapterState();
      entry.exhaustedUntil = exhaustedUntil;
      entry.lastErrorClass = String(errorClass || 'QUOTA_EXHAUSTED');
      entry.lastErrorAt = toIso(nowMs);
      entry.lastExhaustedReason = String(reason || '').slice(0, 300) || null;
      entry.updatedAt = toIso(nowMs);
      current.adapters[cleanId] = entry;
      persistLedger(paths.ledgerPath, current, nowMs);
      return { recorded: true, adapterId: cleanId, exhaustedUntil, errorClass: entry.lastErrorClass };
    });
  } catch (err) {
    return { recorded: false, error: String(err?.message || err) };
  }
}

export function recordQuotaInvalidation(adapterId, {
  reason = '',
  revision = '',
  nowMs = Date.now(),
  governorHome = '',
  ledgerPath = '',
} = {}) {
  const cleanId = String(adapterId || '').trim();
  if (!cleanId) throw new Error('adapterId must be non-empty');
  const paths = resolveQuotaGovernorPaths({ governorHome, ledgerPath });
  if (!existsSync(paths.ledgerPath)) return { recorded: false, reason: 'NO_QUOTA_LEDGER' };
  try {
    return withGovernorFileLock(paths.ledgerPath, () => {
      const current = loadQuotaGovernorState({ ledgerPath: paths.ledgerPath });
      if (current.readError) return { recorded: false, error: current.readError };
      const entry = current.adapters[cleanId];
      if (!entry) return { recorded: false, reason: 'NO_GOVERNOR_STATE' };
      entry.callsInvalidated += 1;
      entry.lastInvalidationReason = String(reason || 'invalidated').slice(0, 200);
      entry.lastInvalidationRevision = String(revision || '').slice(0, 120);
      entry.lastInvalidationAt = toIso(nowMs);
      entry.updatedAt = toIso(nowMs);
      persistLedger(paths.ledgerPath, current, nowMs);
      return { recorded: true, adapterId: cleanId, callsInvalidated: entry.callsInvalidated };
    });
  } catch (err) {
    return { recorded: false, error: String(err?.message || err) };
  }
}

export function clearQuotaGovernorAdapter(adapterId, {
  nowMs = Date.now(),
  governorHome = '',
  ledgerPath = '',
} = {}) {
  const cleanId = String(adapterId || '').trim();
  if (!cleanId) throw new Error('adapterId must be non-empty');
  const paths = resolveQuotaGovernorPaths({ governorHome, ledgerPath });
  if (!existsSync(paths.ledgerPath)) return { cleared: false, adapterId: cleanId };
  try {
    return withGovernorFileLock(paths.ledgerPath, () => {
      const current = loadQuotaGovernorState({ ledgerPath: paths.ledgerPath });
      if (current.readError) return { cleared: false, adapterId: cleanId, error: current.readError };
      const existed = Object.prototype.hasOwnProperty.call(current.adapters, cleanId);
      delete current.adapters[cleanId];
      persistLedger(paths.ledgerPath, current, nowMs);
      return { cleared: existed, adapterId: cleanId };
    });
  } catch (err) {
    return { cleared: false, adapterId: cleanId, error: String(err?.message || err) };
  }
}
