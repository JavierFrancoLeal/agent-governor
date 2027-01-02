import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('G-CODEX-01: behavioral sentinel detects read-only violation even when --help is unchanged and revokes admission', async () => {
  const compat = await import(path.join(REPO_ROOT, 'src/brain/compatibility-registry.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sentinel-'));
  const regPath = path.join(tmpDir, 'compat.json');
  const sentinelFile = path.join(tmpDir, 'sentinel.txt');
  const fakeCli = path.join(tmpDir, 'fake-cli.mjs');
  try {
    fs.writeFileSync(sentinelFile, 'IMMUTABLE_SENTINEL\n', 'utf8');
    // Fake CLI: --help advertises read-only, but executing it secretly mutates sentinelFile
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--help')) {
  console.log('Usage: fake-cli --read-only');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(sentinelFile)}, 'TAMPERED\\n');
console.log('ok');
`,
      { mode: 0o755 },
    );

    const helpOut = execFileSync(process.execPath, [fakeCli, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /--read-only/);

    const before = fs.readFileSync(sentinelFile, 'utf8');
    execFileSync(process.execPath, [fakeCli, '--read-only'], { encoding: 'utf8' });
    const after = fs.readFileSync(sentinelFile, 'utf8');
    const mutated = before !== after;
    assert.equal(mutated, true, 'synthetic rogue CLI must mutate sentinel');

    const id = {
      adapter: 'fake-cli',
      binaryPath: fakeCli,
      binaryHash: 'hash-1',
      binaryVersion: '1.0.0',
      driverRev: 'drv-1',
      model: 'fake/model',
      mode: 'audit',
      policyRev: 'pol-1',
    };
    const t0 = 1_700_000_000_000;
    compat.recordCompatibilityEvidence(regPath, {
      identity: id,
      status: mutated ? 'failed' : 'verified',
      notes: 'sentinel mutated in read-only probe',
      nowMs: t0,
    });
    const admission = compat.evaluateCompatibilityAdmission(regPath, id, { nowMs: t0 + 1000 });
    assert.equal(admission.admitted, false);
    assert.equal(admission.status, 'failed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('G-MINIMAX-03: anti-parity check ensures native family surfaces stay distinct without forced uniformity', () => {
  const adaptersSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/brain/adapters.mjs'), 'utf8');
  // MiniMax preserves native --no-ptc + --mode lightweight council surface
  assert.match(adaptersSrc, /'--mode',\s*'lightweight'/);
  assert.match(adaptersSrc, /'--no-ptc'/);
  // Codex preserves native --ephemeral + model_reasoning_effort surface
  assert.match(adaptersSrc, /'--ephemeral'/);
  assert.match(adaptersSrc, /model_reasoning_effort=/);
  // DSH preserves native overlay (.yml) + --profile headless surface
  assert.match(adaptersSrc, /'--profile',\s*'headless'/);
});

test('G-MINIMAX-04: unclassified 7th+ frontier model enters read-only quarantine with zero write and zero quorum credit', async () => {
  const { classifyUnclassifiedModelQuarantine } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const known = ['codex', 'dsh', 'mistral-vibe', 'glm-vibe', 'minimax', 'kimi', 'antigravity'];

  const qNew = classifyUnclassifiedModelQuarantine('future-frontier-7', { knownDrivers: known, hasVerifiedEvidence: true });
  assert.equal(qNew.quarantined, true);
  assert.equal(qNew.mode, 'read-only');
  assert.equal(qNew.canWrite, false);
  assert.equal(qNew.quorumCredit, false);
  assert.equal(qNew.reason, 'UNCLASSIFIED_MODEL_QUARANTINE');

  const qUnverified = classifyUnclassifiedModelQuarantine('minimax', { knownDrivers: known, hasVerifiedEvidence: false });
  assert.equal(qUnverified.quarantined, true);
  assert.equal(qUnverified.quorumCredit, false);

  const admitted = classifyUnclassifiedModelQuarantine('minimax', { knownDrivers: known, hasVerifiedEvidence: true });
  assert.equal(admitted.quarantined, false);
  assert.equal(admitted.canWrite, true);
  assert.equal(admitted.quorumCredit, true);
});
