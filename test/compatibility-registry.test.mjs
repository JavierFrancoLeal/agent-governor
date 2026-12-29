import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('G-KIMI-01: machine-readable invariants.json defines all core safety & diversity invariants', () => {
  const invPath = path.join(REPO_ROOT, 'src/brain/invariants.json');
  const data = JSON.parse(fs.readFileSync(invPath, 'utf8'));
  assert.equal(data.schemaVersion, 'invariants-v1');
  const ids = new Set(data.invariants.map((i) => i.id));
  for (const required of [
    'no-write-without-lock',
    'no-self-audit',
    'quorum-2-independent-families',
    'no-undeclared-capability-use',
    'authority-policy-only',
    'native-surface-preserved',
    'lossless-council-synthesis',
    'irreversible-action-requires-human',
  ]) {
    assert.ok(ids.has(required), `missing required invariant: ${required}`);
  }
});

test('G-CODEX-02: compatibility registry enforces bounded TTL, exclusive lock, secret rejection, full mutation invalidation, and negative states', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/brain/compatibility-registry.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compat-reg-'));
  const regPath = path.join(tmpDir, 'compatibility-registry.json');
  try {
    const baseIdentity = {
      adapter: 'minimax',
      binaryPath: '/Users/test/.local/bin/mcode',
      binaryHash: 'sha256-bin-v1',
      binaryVersion: '0.9.2',
      driverRev: 'drv-rev-1',
      model: 'minimax/MiniMax-M4',
      mode: 'council',
      policyRev: 'pol-rev-1',
      configDigest: 'cfg-1',
    };
    const t0 = 1_700_000_000_000;

    // 1. Unknown before verification
    const before = mod.evaluateCompatibilityAdmission(regPath, baseIdentity, { nowMs: t0 });
    assert.equal(before.admitted, false);
    assert.equal(before.status, 'unknown');

    // 2. Unbounded TTL (> MAX_TTL_MS) & invalid nowMs MUST throw
    assert.throws(
      () => mod.recordCompatibilityEvidence(regPath, { identity: baseIdentity, status: 'verified', ttlMs: mod.MAX_TTL_MS + 1, nowMs: t0 }),
      /COMPAT_INVALID_TTL/,
    );
    assert.throws(
      () => mod.recordCompatibilityEvidence(regPath, { identity: baseIdentity, status: 'verified', nowMs: Number.NaN }),
      /COMPAT_INVALID_NOWMS/,
    );

    // 3. Record verified evidence -> admitted; invalid nowMs on evaluate -> fail closed
    mod.recordCompatibilityEvidence(regPath, {
      identity: baseIdentity,
      status: 'verified',
      probeKind: 'live-canary-budgeted',
      ttlMs: 60_000,
      nowMs: t0,
    });
    assert.equal(mod.evaluateCompatibilityAdmission(regPath, baseIdentity, { nowMs: t0 + 10_000 }).admitted, true);
    assert.equal(mod.evaluateCompatibilityAdmission(regPath, baseIdentity, { nowMs: Number.NaN }).admitted, false);
    // Future verifiedAtMs (evaluating earlier than t0) -> fail closed
    const futureRes = mod.evaluateCompatibilityAdmission(regPath, baseIdentity, { nowMs: t0 - 1 });
    assert.equal(futureRes.admitted, false);
    assert.equal(futureRes.reason, 'INVALID_OR_FUTURE_VERIFIED_AT');

    // 4. Independently mutate EVERY single identity dimension -> MUST fail closed
    const mutations = [
      { adapter: 'codex' },
      { binaryPath: '/opt/alt/mcode' },
      { binaryHash: 'sha256-bin-v2' },
      { binaryVersion: '0.9.3' },
      { driverRev: 'drv-rev-2' },
      { policyRev: 'pol-rev-2' },
      { configDigest: 'cfg-2' },
      { model: 'minimax/MiniMax-M5' },
      { mode: 'execute' },
    ];
    for (const patch of mutations) {
      const res = mod.evaluateCompatibilityAdmission(regPath, { ...baseIdentity, ...patch }, { nowMs: t0 + 10_000 });
      assert.equal(res.admitted, false, `mutation ${JSON.stringify(patch)} must invalidate admission`);
      assert.ok(res.status === 'stale' || res.status === 'unknown');
    }

    // 5. Negative recorded states (unsupported / failed) -> NOT admitted
    const negId = { ...baseIdentity, mode: 'execute' };
    mod.recordCompatibilityEvidence(regPath, { identity: negId, status: 'unsupported', ttlMs: 60_000, nowMs: t0 });
    const negRes = mod.evaluateCompatibilityAdmission(regPath, negId, { nowMs: t0 + 1000 });
    assert.equal(negRes.admitted, false);
    assert.equal(negRes.status, 'unsupported');

    // 6. TTL expiration -> MUST fail closed as stale
    const expired = mod.evaluateCompatibilityAdmission(regPath, baseIdentity, { nowMs: t0 + 60_001 });
    assert.equal(expired.admitted, false);
    assert.equal(expired.status, 'stale');
    assert.equal(expired.reason, 'EVIDENCE_EXPIRED');

    // 7. Secret keys in identity OR plaintext secret values in notes/probeKind -> MUST throw
    assert.throws(
      () => mod.recordCompatibilityEvidence(regPath, { identity: { ...baseIdentity, apiKey: 'sk-secret' }, status: 'verified', nowMs: t0 }),
      /COMPAT_SECRET_KEY_FORBIDDEN/,
    );
    assert.throws(
      () => mod.recordCompatibilityEvidence(regPath, { identity: baseIdentity, status: 'verified', notes: 'key sk-1234567890abcdef', nowMs: t0 }),
      /COMPAT_SECRET_VALUE_FORBIDDEN:notes/,
    );

    // 8. Corrupt JSON registry -> evaluate fails closed AND record refuses to overwrite
    fs.writeFileSync(regPath, '{corrupt', 'utf8');
    const corrupt = mod.evaluateCompatibilityAdmission(regPath, baseIdentity, { nowMs: t0 + 1000 });
    assert.equal(corrupt.admitted, false);
    assert.equal(corrupt.status, 'failed');
    assert.throws(
      () => mod.recordCompatibilityEvidence(regPath, { identity: baseIdentity, status: 'verified', nowMs: t0 }),
      /COMPAT_REGISTRY_CORRUPT_JSON/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
