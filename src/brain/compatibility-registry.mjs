/**
 * @forensic-contract
 * @id G-CODEX-02
 * @origin 6-brain Golden Rule Tier-3 Compatibility Evidence Registry (2026-12-29)
 * @invariant Compatibility admission evidence is keyed by (adapter, binaryPath, binaryHash, binaryVersion, driverRev, model, mode, policyRev) with bounded TTL <= MAX_TTL_MS, exclusive file lock on write, and secret rejection; any mutation, clock anomaly, or expiration fails closed to stale/unknown/failed.
 * @blast-radius fs-local-only
 * @golden-test test/compatibility-registry.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const COMPATIBILITY_SCHEMA_VERSION = 'compat-registry-v1';
export const COMPATIBILITY_STATES = Object.freeze([
  'verified',
  'unsupported',
  'unknown',
  'stale',
  'failed',
]);

export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24h default bounded lifetime
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7d hard ceiling for remote model drift
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_ATTEMPTS = 40;
const SECRET_FIELD_RE = /(?:api[_-]?key|token|secret|password|authorization|cookie)/i;
const SECRET_VALUE_RE = /(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{20,}|AQ\.[A-Za-z0-9._-]{16,}|Bearer\s+[A-Za-z0-9._\-+/=]{16,})/i;

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function assertNonEmptyString(val, name) {
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`COMPAT_INVALID_${name.toUpperCase()}`);
  }
  return val.trim();
}

function assertValidTimestamp(val, name) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    throw new Error(`COMPAT_INVALID_${name.toUpperCase()}`);
  }
  return val;
}

function assertNoSecretContent(text, fieldName) {
  if (typeof text === 'string' && SECRET_VALUE_RE.test(text)) {
    throw new Error(`COMPAT_SECRET_VALUE_FORBIDDEN:${fieldName}`);
  }
}

export function buildEvidenceKey(identity) {
  if (!isPlainObject(identity)) throw new Error('COMPAT_INVALID_IDENTITY');
  const adapter = assertNonEmptyString(identity.adapter, 'adapter').toLowerCase();
  const mode = assertNonEmptyString(identity.mode, 'mode').toLowerCase();
  const model = assertNonEmptyString(identity.model, 'model');
  return `${adapter}::${model}::${mode}`;
}

export function computeEvidenceFingerprint(identity) {
  if (!isPlainObject(identity)) throw new Error('COMPAT_INVALID_IDENTITY');
  const tuple = [
    assertNonEmptyString(identity.adapter, 'adapter').toLowerCase(),
    assertNonEmptyString(identity.binaryPath, 'binaryPath'),
    assertNonEmptyString(identity.binaryHash, 'binaryHash'),
    assertNonEmptyString(identity.binaryVersion, 'binaryVersion'),
    assertNonEmptyString(identity.driverRev, 'driverRev'),
    assertNonEmptyString(identity.model, 'model'),
    assertNonEmptyString(identity.mode, 'mode').toLowerCase(),
    assertNonEmptyString(identity.policyRev, 'policyRev'),
    typeof identity.configDigest === 'string' ? identity.configDigest.trim() : '',
  ];
  return crypto.createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

function assertNoSecretKeys(obj) {
  if (!isPlainObject(obj)) return;
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_FIELD_RE.test(k)) {
      throw new Error(`COMPAT_SECRET_KEY_FORBIDDEN:${k}`);
    }
    if (typeof v === 'string') assertNoSecretContent(v, k);
    if (isPlainObject(v)) assertNoSecretKeys(v);
  }
}

function withRegistryLock(registryPath, fn) {
  const dir = path.dirname(registryPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${registryPath}.lock`;
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n');
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        continue;
      }
      // Brief synchronous spin-yield via Atomics.wait (0 deps, deterministic)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (!acquired) throw new Error('COMPAT_REGISTRY_LOCK_TIMEOUT');
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function readCompatibilityRegistry(registryPath) {
  if (!registryPath || !fs.existsSync(registryPath)) {
    return { ok: true, schemaVersion: COMPATIBILITY_SCHEMA_VERSION, entries: Object.create(null) };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    if (
      !isPlainObject(parsed) ||
      parsed.schemaVersion !== COMPATIBILITY_SCHEMA_VERSION ||
      !isPlainObject(parsed.entries)
    ) {
      return { ok: false, reason: 'COMPAT_REGISTRY_MALFORMED', entries: Object.create(null) };
    }
    const cleanEntries = Object.create(null);
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (isPlainObject(v)) cleanEntries[k] = v;
    }
    return { ok: true, schemaVersion: COMPATIBILITY_SCHEMA_VERSION, entries: cleanEntries };
  } catch {
    return { ok: false, reason: 'COMPAT_REGISTRY_CORRUPT_JSON', entries: Object.create(null) };
  }
}

export function recordCompatibilityEvidence(
  registryPath,
  { identity, status, probeKind = 'offline-conformance', notes = '', ttlMs = DEFAULT_TTL_MS, nowMs = Date.now() },
) {
  assertNonEmptyString(registryPath, 'registryPath');
  if (!COMPATIBILITY_STATES.includes(status)) {
    throw new Error(`COMPAT_INVALID_STATUS:${String(status)}`);
  }
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
    throw new Error('COMPAT_INVALID_TTL');
  }
  assertValidTimestamp(nowMs, 'nowMs');
  assertNoSecretKeys(identity);

  const cleanProbeKind = typeof probeKind === 'string' && probeKind.trim() ? probeKind.trim() : 'offline-conformance';
  const cleanNotes = typeof notes === 'string' ? notes.slice(0, 500) : '';
  assertNoSecretContent(cleanProbeKind, 'probeKind');
  assertNoSecretContent(cleanNotes, 'notes');

  const key = buildEvidenceKey(identity);
  const fingerprint = computeEvidenceFingerprint(identity);

  return withRegistryLock(registryPath, () => {
    const existing = readCompatibilityRegistry(registryPath);
    if (!existing.ok) {
      throw new Error(existing.reason);
    }

    const record = {
      key,
      fingerprint,
      status,
      probeKind: cleanProbeKind,
      notes: cleanNotes,
      verifiedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };

    const next = {
      schemaVersion: COMPATIBILITY_SCHEMA_VERSION,
      updatedAt: new Date(nowMs).toISOString(),
      entries: { ...existing.entries, [key]: record },
    };

    const tmp = `${registryPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, registryPath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
    return record;
  });
}

/**
 * Fail-closed admission check against the Compatibility Evidence Registry.
 * Any missing record, corrupt registry, invalid clock, future verifiedAtMs, TTL exceeding MAX_TTL_MS,
 * fingerprint drift (binary/driver/model/mode/policy/config), or expiration returns `{ admitted: false }`.
 */
export function evaluateCompatibilityAdmission(registryPath, identity, { nowMs = Date.now() } = {}) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs <= 0) {
    return { admitted: false, status: 'failed', reason: 'COMPAT_INVALID_NOWMS' };
  }
  const reg = readCompatibilityRegistry(registryPath);
  if (!reg.ok) {
    return { admitted: false, status: 'failed', reason: reg.reason };
  }
  let key;
  let expectedFingerprint;
  try {
    key = buildEvidenceKey(identity);
    expectedFingerprint = computeEvidenceFingerprint(identity);
  } catch (err) {
    return { admitted: false, status: 'failed', reason: err.message };
  }

  const entry = reg.entries[key];
  if (!entry) {
    return { admitted: false, status: 'unknown', reason: 'NO_COMPATIBILITY_EVIDENCE' };
  }
  if (!COMPATIBILITY_STATES.includes(entry.status)) {
    return { admitted: false, status: 'failed', reason: 'INVALID_RECORDED_STATUS' };
  }
  if (
    typeof entry.verifiedAtMs !== 'number' ||
    !Number.isFinite(entry.verifiedAtMs) ||
    entry.verifiedAtMs <= 0 ||
    entry.verifiedAtMs > nowMs
  ) {
    return { admitted: false, status: 'failed', reason: 'INVALID_OR_FUTURE_VERIFIED_AT' };
  }
  if (
    typeof entry.expiresAtMs !== 'number' ||
    !Number.isFinite(entry.expiresAtMs) ||
    entry.expiresAtMs <= entry.verifiedAtMs ||
    entry.expiresAtMs - entry.verifiedAtMs > MAX_TTL_MS
  ) {
    return { admitted: false, status: 'failed', reason: 'INVALID_OR_UNBOUNDED_TTL' };
  }
  if (entry.fingerprint !== expectedFingerprint) {
    return { admitted: false, status: 'stale', reason: 'FINGERPRINT_MISMATCH' };
  }
  if (nowMs >= entry.expiresAtMs) {
    return { admitted: false, status: 'stale', reason: 'EVIDENCE_EXPIRED' };
  }
  if (entry.status !== 'verified') {
    return { admitted: false, status: entry.status, reason: `RECORDED_STATUS:${entry.status}` };
  }
  return { admitted: true, status: 'verified', reason: 'VERIFIED_EVIDENCE_VALID', entry };
}
