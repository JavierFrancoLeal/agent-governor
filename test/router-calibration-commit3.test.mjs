import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('C3-RED: non-governance path passes without requiring a council envelope', async () => {
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const res = evaluateGovernanceCouncilGate({
    targetPaths: ['docs/README.md', 'src/utils/format.mjs'],
    councilEnvelope: null,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.required, false);
  assert.equal(res.protectedPaths.length, 0);
});

test('C3-RED: direct edit to task-router.mjs or hooks/ without council envelope is BLOCKED fail-closed', async () => {
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const res = evaluateGovernanceCouncilGate({
    targetPaths: ['src/brain/task-router.mjs'],
    councilEnvelope: null,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.required, true);
  assert.equal(res.status, 'COUNCIL_GATE_BLOCKED');
  assert.ok(res.protectedPaths.length >= 1);
});

test('C3-RED: symlink pointing to protected governance file cannot bypass Pre-Write Council Gate', async () => {
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c3-sym-'));
  try {
    const hooksDir = path.join(tmpDir, 'src', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const realTarget = path.join(hooksDir, 'shadow-router.mjs');
    fs.writeFileSync(realTarget, '// protected\n', 'utf8');
    const benignAlias = path.join(tmpDir, 'benign-notes.txt');
    fs.symlinkSync(realTarget, benignAlias);

    const res = evaluateGovernanceCouncilGate({
      targetPaths: [benignAlias],
      repoRoot: tmpDir,
      councilEnvelope: null,
    });
    assert.equal(res.allowed, false, 'symlink alias to protected hook must be blocked');
    assert.equal(res.required, true);
    assert.equal(res.status, 'COUNCIL_GATE_BLOCKED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C3-RED: 1-family or synthetic unverified envelope is blocked; valid verified 2-family envelope approves', async () => {
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const { buildSymmetricEnvelope } = await import(path.join(REPO_ROOT, 'src/brain/symmetric.mjs'));
  const validSha = 'a'.repeat(64);

  // Synthetic unverified envelope must be BLOCKED (F02)
  const synthetic = evaluateGovernanceCouncilGate({
    targetPaths: ['src/hooks/brain-coordinator-stop-guard.mjs'],
    councilEnvelope: {
      envelopeSha256: validSha,
      deviationMatrix: { distinctFamilies: ['openai', 'deepseek'] },
    },
  });
  assert.equal(synthetic.allowed, false);
  assert.equal(synthetic.status, 'COUNCIL_GATE_BLOCKED');

  // 1-family real verified envelope is insufficient
  const oneFamEnv = buildSymmetricEnvelope({
    question: 'test 1 family',
    requestedMembers: ['codex'],
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
    ],
  });
  const oneFam = evaluateGovernanceCouncilGate({
    targetPaths: ['src/hooks/brain-coordinator-stop-guard.mjs'],
    councilEnvelope: oneFamEnv,
  });
  assert.equal(oneFam.allowed, false);
  assert.equal(oneFam.status, 'COUNCIL_GATE_BLOCKED');

  // 2-family real verified envelope approves (including whitespace-padded " APPROVE ")
  const twoFamEnv = buildSymmetricEnvelope({
    question: 'test 2 families',
    requestedMembers: ['codex', 'dsh', 'mistral-vibe'],
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: ' APPROVE ', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'dsh', family: 'deepseek', status: 'ok', output: JSON.stringify({ verdict: 'CONCERN', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'mistral-vibe', family: 'mistral', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
    ],
  });
  const twoFam = evaluateGovernanceCouncilGate({
    targetPaths: ['src/hooks/brain-coordinator-stop-guard.mjs'],
    councilEnvelope: twoFamEnv,
  });
  assert.equal(twoFam.allowed, true);
  assert.equal(twoFam.status, 'COUNCIL_GATE_APPROVED');
  assert.equal(twoFam.envelopeSha256, twoFamEnv.envelopeSha256);
  assert.equal(twoFam.distinctFamilies.length, 3);

  // Nested UNPARSED must NOT count as a second family (F03)
  const unparsedEnv = buildSymmetricEnvelope({
    question: 'test unparsed',
    requestedMembers: ['codex-1', 'codex-2', 'dsh'],
    results: [
      { adapter: 'codex-1', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'codex-2', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'dsh', family: 'deepseek', status: 'ok', output: JSON.stringify({ claims: [{ verdict: 'APPROVE' }] }) },
    ],
  });
  const unparsedRes = evaluateGovernanceCouncilGate({
    targetPaths: ['src/hooks/brain-coordinator-stop-guard.mjs'],
    councilEnvelope: unparsedEnv,
  });
  assert.equal(unparsedRes.allowed, false);
  assert.equal(unparsedRes.status, 'COUNCIL_GATE_BLOCKED');
});

test('C3-R2: dangling symlink to non-existent hook is BLOCKED, and BLOCK/tampered council envelopes are rejected', async () => {
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const { buildSymmetricEnvelope } = await import(path.join(REPO_ROOT, 'src/brain/symmetric.mjs'));

  // K2: dangling symlink to non-existent protected hook
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c3-dangle-'));
  try {
    const danglingAlias = path.join(tmpDir, 'notes.txt');
    fs.symlinkSync(path.join(tmpDir, 'src', 'hooks', 'new-hook.mjs'), danglingAlias);
    const rDangle = evaluateGovernanceCouncilGate({ targetPaths: [danglingAlias], repoRoot: tmpDir, councilEnvelope: null });
    assert.equal(rDangle.allowed, false);
    assert.equal(rDangle.status, 'COUNCIL_GATE_BLOCKED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // F01a: ALIGNED_BLOCK envelope must be rejected
  const blockEnv = buildSymmetricEnvelope({
    question: 'test',
    requestedMembers: ['codex', 'kimi'],
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'BLOCK', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'kimi', family: 'moonshot', status: 'ok', output: JSON.stringify({ verdict: 'BLOCK', horizon_risks: [], claims: [], assumptions: [] }) },
    ],
  });
  const rBlock = evaluateGovernanceCouncilGate({ targetPaths: ['src/brain/task-router.mjs'], councilEnvelope: blockEnv });
  assert.equal(rBlock.allowed, false);
  assert.equal(rBlock.status, 'COUNCIL_GATE_BLOCKED');

  // F01b: tampered SHA-256 envelope must be rejected
  const okEnv = buildSymmetricEnvelope({
    question: 'test',
    requestedMembers: ['codex', 'kimi'],
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'kimi', family: 'moonshot', status: 'ok', output: JSON.stringify({ verdict: 'CONCERN', horizon_risks: [], claims: [], assumptions: [] }) },
    ],
  });
  const tampered = { ...okEnv, question: 'tampered' };
  const rTamper = evaluateGovernanceCouncilGate({ targetPaths: ['src/brain/task-router.mjs'], councilEnvelope: tampered });
  assert.equal(rTamper.allowed, false);

  // Valid untampered non-blocking envelope approves
  const rOk = evaluateGovernanceCouncilGate({ targetPaths: ['src/brain/task-router.mjs'], councilEnvelope: okEnv });
  assert.equal(rOk.allowed, true);
  assert.equal(rOk.status, 'COUNCIL_GATE_APPROVED');
});

test('C3-R4: alias/../ traversal through symlink into hooks/ is BLOCKED and non-string family is rejected', async () => {
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const { buildSymmetricEnvelope } = await import(path.join(REPO_ROOT, 'src/brain/symmetric.mjs'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c3-dotdot-'));
  try {
    const subHooks = path.join(tmpDir, 'src', 'hooks', 'subdir');
    fs.mkdirSync(subHooks, { recursive: true });
    fs.symlinkSync(subHooks, path.join(tmpDir, 'alias'));
    const r = evaluateGovernanceCouncilGate({
      repoRoot: tmpDir,
      targetPaths: ['alias/../ordinary.mjs'],
      councilEnvelope: null,
    });
    assert.equal(r.allowed, false);
    assert.equal(r.status, 'COUNCIL_GATE_BLOCKED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const badFamEnv = buildSymmetricEnvelope({
    question: 'test',
    requestedMembers: ['codex', 'dsh'],
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
      { adapter: 'dsh', family: 123, status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
    ],
  });
  const rBad = evaluateGovernanceCouncilGate({ targetPaths: ['src/brain/task-router.mjs'], councilEnvelope: badFamEnv });
  assert.equal(rBad.allowed, false);
});
