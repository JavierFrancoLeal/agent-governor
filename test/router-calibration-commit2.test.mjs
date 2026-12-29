import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('C2-RED: selectTierMatchedQuorum returns NO_AUDIT_REQUIRED for requiredTier=none', async () => {
  const { selectTierMatchedQuorum } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const res = selectTierMatchedQuorum({
    requiredTier: 'none',
    minFamilies: 2,
    executorFamily: 'google',
    rankedAdapters: [
      { id: 'codex', family: 'openai', costTier: 'subscription', priority: 1, circuitOpen: false },
    ],
  });
  assert.equal(res.satisfied, true);
  assert.equal(res.status, 'NO_AUDIT_REQUIRED');
  assert.equal(res.selected.length, 0);
});

test('C2-RED: quota-exhausted dsh (priority 99, quotaPct 0) gets 0 votes and reflex routes to free/prepaid flash pool', async () => {
  const { selectTierMatchedQuorum } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const res = selectTierMatchedQuorum({
    requiredTier: 'reflex',
    minFamilies: 2,
    executorFamily: 'google',
    rankedAdapters: [
      { id: 'antigravity', family: 'google', costTier: 'subscription', priority: 1, circuitOpen: false },
      { id: 'dsh', family: 'deepseek', costTier: 'api-low', priority: 99, quotaPct: 0, note: 'quota-exhausted', circuitOpen: false },
      { id: 'codex', family: 'openai', costTier: 'subscription', priority: 1, circuitOpen: false },
      { id: 'mistral-vibe', family: 'mistral', costTier: 'free-cli', priority: 2, circuitOpen: false },
      { id: 'minimax', family: 'minimax', costTier: 'subscription', priority: 1, circuitOpen: false },
    ],
  });
  assert.equal(res.satisfied, true);
  assert.equal(res.selected.length, 2);
  // free-cli (mistral-vibe) must be ranked first for cost efficiency
  assert.equal(res.selected[0].id, 'mistral-vibe');
  // dsh and antigravity must be excluded
  const selectedIds = res.selected.map(a => a.id);
  assert.equal(selectedIds.includes('dsh'), false);
  assert.equal(selectedIds.includes('antigravity'), false);
  assert.ok(res.excluded.some(e => e.id === 'dsh' && e.reason === 'quota-exhausted'));
});

test('C2-RED: P0 anti-inversion — frontier requirement with <2 eligible frontier families blocks and escalates (never downgrades to reflex)', async () => {
  const { selectTierMatchedQuorum } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const res = selectTierMatchedQuorum({
    requiredTier: 'frontier',
    minFamilies: 2,
    executorFamily: 'google',
    rankedAdapters: [
      { id: 'dsh', family: 'deepseek', costTier: 'api-low', priority: 99, quotaPct: 0, note: 'quota-exhausted', circuitOpen: false, supportedTiers: ['reflex', 'standard', 'frontier'] },
      { id: 'codex', family: 'openai', costTier: 'subscription', priority: 1, circuitOpen: false, supportedTiers: ['reflex', 'standard', 'frontier'] },
      { id: 'mistral-vibe', family: 'mistral', costTier: 'free-cli', priority: 2, circuitOpen: false, supportedTiers: ['reflex', 'standard'] },
    ],
  });
  assert.equal(res.satisfied, false);
  assert.equal(res.status, 'QUORUM_BLOCKED_INSUFFICIENT_FRONTIER');
  assert.equal(res.escalateToHuman, true);
  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].id, 'codex');
});

test('C2-RED: project() and revision() support non-git workspaces when allowNonGit=true', async () => {
  const { project, revision } = await import(path.join(REPO_ROOT, 'src/brain/coordinator.mjs'));
  const tmpNonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c2-nongit-'));
  try {
    fs.writeFileSync(path.join(tmpNonGit, 'notes.md'), '# Trasunto HQ\n', 'utf8');
    // Strict default must still fail-closed on non-git
    assert.throws(() => project(tmpNonGit));
    // allowNonGit=true must succeed cleanly with deterministic revision hash
    const proj = project(tmpNonGit, { allowNonGit: true });
    assert.equal(proj.isGit, false);
    assert.equal(proj.root, fs.realpathSync(tmpNonGit));
    assert.ok(fs.existsSync(proj.dir));

    const rev1 = revision(tmpNonGit, { allowNonGit: true });
    assert.match(rev1, /^[0-9a-f]{64}$/);

    // Mutating a file must change the non-git revision hash
    fs.writeFileSync(path.join(tmpNonGit, 'notes.md'), '# Trasunto HQ v2\n', 'utf8');
    const rev2 = revision(tmpNonGit, { allowNonGit: true });
    assert.notEqual(rev1, rev2);
  } finally {
    fs.rmSync(tmpNonGit, { recursive: true, force: true });
  }
});

test('C2-RED: isCouncilEligibleAdapter admits minimax via native clean-room council and blocks only when capability explicitly false', async () => {
  const { isCouncilEligibleAdapter } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  assert.equal(isCouncilEligibleAdapter('minimax', { hasDiff: false }).eligible, true);
  assert.equal(isCouncilEligibleAdapter('minimax', { hasDiff: true }).eligible, true);
  assert.equal(isCouncilEligibleAdapter('codex', { hasDiff: false }).eligible, true);
  assert.equal(isCouncilEligibleAdapter('custom-diff-only', { hasDiff: false, supportsCouncilWithoutDiff: false }).eligible, false);
});

test('C2-R2: selectTierMatchedQuorum rejects missing family and deduplicates whitespace-padded families', async () => {
  const { selectTierMatchedQuorum } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const res = selectTierMatchedQuorum({
    requiredTier: 'frontier',
    minFamilies: 2,
    executorFamily: 'google',
    rankedAdapters: [
      { id: 'codex-a', family: 'openai', costTier: 'subscription', priority: 1 },
      { id: 'codex-b', family: 'openai ', costTier: 'subscription', priority: 1 },
      { id: 'mystery', family: '', costTier: 'free-cli', priority: 1 },
    ],
  });
  assert.equal(res.satisfied, false);
  assert.equal(res.selected.length, 1);
  assert.ok(res.excluded.some(e => e.id === 'mystery' && e.reason === 'missing-family'));
});

test('C2-R3: nonGitRevision hashes ordinary file named build and >256KiB file content changes (F05)', async () => {
  const { revision } = await import(path.join(REPO_ROOT, 'src/brain/coordinator.mjs'));
  const tmpNonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c2-f05-'));
  try {
    const buildFile = path.join(tmpNonGit, 'build');
    const bigFile = path.join(tmpNonGit, 'big.bin');
    fs.writeFileSync(buildFile, 'v1', 'utf8');
    fs.writeFileSync(bigFile, Buffer.alloc(270 * 1024, 0x41));
    const rev1 = revision(tmpNonGit, { allowNonGit: true });

    fs.writeFileSync(buildFile, 'v2', 'utf8');
    const rev2 = revision(tmpNonGit, { allowNonGit: true });
    assert.notEqual(rev1, rev2, 'ordinary file named build must affect non-git revision');

    const stBefore = fs.statSync(bigFile);
    fs.writeFileSync(bigFile, Buffer.alloc(270 * 1024, 0x42));
    fs.utimesSync(bigFile, stBefore.atime, stBefore.mtime);
    const rev3 = revision(tmpNonGit, { allowNonGit: true });
    assert.notEqual(rev2, rev3, '>256KiB file content change with preserved mtime must affect non-git revision');
  } finally {
    fs.rmSync(tmpNonGit, { recursive: true, force: true });
  }
});
