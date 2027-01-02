import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli.mjs');
const STOP_GUARD_PATH = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-stop-guard.mjs');
const PRE_INVOCATION_PATH = path.join(REPO_ROOT, 'src', 'hooks', 'ayudante-albanil.mjs');

function makeFakeBin(binDir, name, scriptBody) {
  const full = path.join(binDir, name);
  fs.writeFileSync(full, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return full;
}

function makeFixtureHome({ codexVerdict = 'PASS', dshVerdict = 'PASS', agyVerdict = 'APPROVE' } = {}) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p4-home-'));
  const binDir = path.join(tmpHome, '.local', 'bin');
  const overlaysDir = path.join(tmpHome, '.brain-coordinator', 'overlays');
  const traceDir = path.join(tmpHome, 'traces');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(overlaysDir, { recursive: true });
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(path.join(overlaysDir, 'flash.yml'), 'model: deepseek-flash\n', 'utf8');
  fs.writeFileSync(path.join(overlaysDir, 'pro.yml'), 'model: deepseek-v4-pro\n', 'utf8');

  const makeAuditOrCouncilBin = (id, verdict, councilVerdict = 'APPROVE') => `
    const fs = require('node:fs');
    const path = require('node:path');
    const argv = process.argv.slice(2);
    fs.writeFileSync(
      path.join(${JSON.stringify(traceDir)}, ${JSON.stringify(`${id}.json`)}),
      JSON.stringify({ id: ${JSON.stringify(id)}, cwd: process.cwd(), argv }),
      'utf8'
    );
    const joined = argv.join(' ');
    if (joined.includes('SYMMETRIC BLIND COUNCIL')) {
      process.stdout.write(JSON.stringify({
        verdict: ${JSON.stringify(councilVerdict)},
        horizon_risks: ['fixture check'],
        claims: [{ file: 'src/brain/task-router.mjs', line: 1, severity: 'P2', falsifiable_check: 'ok' }],
        assumptions: ['clean room'],
      }) + '\\n');
    } else {
      process.stdout.write('Fixture audit ok.\\nVERDICT: ' + ${JSON.stringify(verdict)} + '\\n');
    }
  `;

  makeFakeBin(binDir, 'codex', makeAuditOrCouncilBin('codex', codexVerdict, 'APPROVE'));
  makeFakeBin(binDir, 'dsh', makeAuditOrCouncilBin('dsh', dshVerdict, 'APPROVE'));
  makeFakeBin(binDir, 'agy', makeAuditOrCouncilBin('antigravity', agyVerdict, 'APPROVE'));
  makeFakeBin(binDir, 'vibe', makeAuditOrCouncilBin('glm-vibe', 'PASS', 'APPROVE'));

  const env = {
    ...process.env,
    HOME: tmpHome,
    PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
  };
  return { tmpHome, traceDir, env };
}

// ============================================================================
// PILLAR A — Single Core deriveAuditObligation() + Persisted Obligation
// ============================================================================

test('Pillar A1: bounded single local utility script with Stratum-0 passing derives standard obligation and clears with 2 standard receipts', async () => {
  const router = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  assert.equal(typeof router.deriveAuditObligation, 'function', 'deriveAuditObligation must be exported from task-router.mjs');

  const obligation = router.deriveAuditObligation({
    prompt: 'Update local helper script to format dates',
    diffFiles: ['scripts/format-date.mjs'],
    addedLines: 18,
    deletedLines: 4,
    hasMutations: true,
    stratum0Passed: true,
    evidenceDigest: 'a'.repeat(64),
    policyVersion: '2',
  });

  assert.equal(obligation.tier, 'standard');
  assert.equal(obligation.min_families, 2);
  assert.equal(obligation.evidence_digest, 'a'.repeat(64));
  assert.equal(obligation.policy_version, '2');
  assert.match(obligation.obligation_id, /^[a-f0-9]{16,64}$/);

  // Stop guard must release with 2 independent standard receipts matching evidence_digest
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pa1-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pa1-ws-'));
  const convId = 'conv-pa1';
  try {
    const { auditSnapshot } = await import(path.join(REPO_ROOT, 'src/hooks/audit-snapshot.mjs'));
    fs.writeFileSync(path.join(tmpWs, 'helper.mjs'), 'export const x = 1;\n', 'utf8');
    const snap = auditSnapshot(tmpWs);
    const boundObligation = router.deriveAuditObligation({
      prompt: 'Update local helper script',
      diffFiles: ['scripts/format-date.mjs'],
      addedLines: 10,
      deletedLines: 2,
      hasMutations: true,
      stratum0Passed: true,
      evidenceDigest: snap.rev,
      policyVersion: '2',
    });
    const stateFile = path.join(tmpState, `${convId}.json`);
    fs.writeFileSync(stateFile, JSON.stringify({
      lastMutationStep: 5,
      lastProMutationStep: 5,
      auditObligation: boundObligation,
      auditReceipts: [
        {
          audit_id: 'aud-1',
          workspace_id: snap.root,
          evidence_digest: snap.rev,
          tier: 'standard',
          adapter: 'codex',
          family: 'openai',
          verdict: 'PASS',
          finished_at: new Date().toISOString(),
        },
        {
          audit_id: 'aud-2',
          workspace_id: snap.root,
          evidence_digest: snap.rev,
          tier: 'standard',
          adapter: 'mistral-vibe',
          family: 'mistral',
          verdict: 'PASS',
          finished_at: new Date().toISOString(),
        },
      ],
    }), 'utf8');

    const out = execFileSync(process.execPath, [STOP_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out), {}, '2 independent standard receipts must clear bounded standard obligation');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Pillar A2: fail-closed frontier on sensitive paths, multi-file, commit/push, ambiguous scope, or failing Stratum-0; standard receipts cannot clear frontier', async () => {
  const router = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  assert.equal(typeof router.deriveAuditObligation, 'function');

  // Sensitive path (router/gate)
  assert.equal(router.deriveAuditObligation({
    diffFiles: ['src/brain/task-router.mjs'],
    hasMutations: true,
    stratum0Passed: true,
    evidenceDigest: 'b'.repeat(64),
  }).tier, 'frontier');

  // Multi-file edit
  assert.equal(router.deriveAuditObligation({
    diffFiles: ['scripts/a.mjs', 'scripts/b.mjs'],
    hasMutations: true,
    stratum0Passed: true,
    evidenceDigest: 'b'.repeat(64),
  }).tier, 'frontier');

  // Commit / push
  assert.equal(router.deriveAuditObligation({
    prompt: 'git commit and push changes',
    diffFiles: ['scripts/a.mjs'],
    hasMutations: true,
    stratum0Passed: true,
    hasGitCommitOrPush: true,
    evidenceDigest: 'b'.repeat(64),
  }).tier, 'frontier');

  // Ambiguous scope (mutations with unknown files)
  assert.equal(router.deriveAuditObligation({
    diffFiles: [],
    hasMutations: true,
    ambiguousScope: true,
    stratum0Passed: true,
    evidenceDigest: 'b'.repeat(64),
  }).tier, 'frontier');

  // Stratum-0 NOT passing
  assert.equal(router.deriveAuditObligation({
    diffFiles: ['scripts/a.mjs'],
    hasMutations: true,
    stratum0Passed: false,
    evidenceDigest: 'b'.repeat(64),
  }).tier, 'frontier');

  // Adversarial: Stop Guard MUST block a frontier obligation even with 2 standard receipts
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pa2-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pa2-ws-'));
  const convId = 'conv-pa2';
  try {
    const { auditSnapshot } = await import(path.join(REPO_ROOT, 'src/hooks/audit-snapshot.mjs'));
    fs.writeFileSync(path.join(tmpWs, 'router.mjs'), 'export const r = 1;\n', 'utf8');
    const snap = auditSnapshot(tmpWs);
    const frontierOb = router.deriveAuditObligation({
      diffFiles: ['src/brain/task-router.mjs'],
      hasMutations: true,
      stratum0Passed: true,
      evidenceDigest: snap.rev,
      policyVersion: '2',
    });
    fs.writeFileSync(path.join(tmpState, `${convId}.json`), JSON.stringify({
      lastMutationStep: 5,
      lastProMutationStep: 5,
      auditObligation: frontierOb,
      auditReceipts: [
        { audit_id: 's1', workspace_id: snap.root, evidence_digest: snap.rev, tier: 'standard', adapter: 'codex', family: 'openai', verdict: 'PASS', finished_at: new Date().toISOString() },
        { audit_id: 's2', workspace_id: snap.root, evidence_digest: snap.rev, tier: 'standard', adapter: 'mistral-vibe', family: 'mistral', verdict: 'PASS', finished_at: new Date().toISOString() },
      ],
    }), 'utf8');

    const out = execFileSync(process.execPath, [STOP_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decision, 'continue', 'Standard receipts must NOT clear a frontier obligation');
    assert.match(parsed.reason || '', /frontier/i);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Pillar A3: structural architecture/router/containment prompt opens frontier obligation at PreInvocation with 0 edits and blocks Stop Guard', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pa3-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pa3-ws-'));
  const convId = 'conv-pa3-structural';
  try {
    fs.writeFileSync(path.join(tmpWs, 'readme.txt'), 'ok\n', 'utf8');
    // 1. PreInvocation with structural router/containment question (0 file edits)
    execFileSync(process.execPath, [PRE_INVOCATION_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        invocationNum: 1,
        initialNumSteps: 0,
        lastUserInput: 'How should we redesign the router stop gate containment architecture to prevent tier inversion?',
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stateFile = path.join(tmpState, `${convId}.json`);
    assert.equal(fs.existsSync(stateFile), true);
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(st.auditObligation?.tier, 'frontier', 'Structural prompt must open persisted frontier obligation');
    assert.equal(Number(st.lastMutationStep || 0), 0);

    // 2. Stop Guard MUST block even with 0 edits until frontier obligation is satisfied
    const stopOut = execFileSync(process.execPath, [STOP_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const decision = JSON.parse(stopOut);
    assert.equal(decision.decision, 'continue', 'Stop Guard must block unaudited structural turn with 0 edits');
    assert.match(decision.reason || '', /frontier/i);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Pillar A4: brain council --symmetric derives frontier tier for structural decisions instead of silently dropping to standard/reflex', () => {
  const { tmpHome, traceDir, env } = makeFixtureHome();
  try {
    const raw = execFileSync(
      process.execPath,
      [CLI_PATH, 'brain', 'council', '--symmetric', 'Redesign router containment stop gate architecture and quorum policy'],
      { env, encoding: 'utf8' },
    );
    const res = JSON.parse(raw);
    assert.equal(res.results.length, 4);
    assert.ok(res.results.some((r) => r.adapter === 'glm-vibe' && r.tier === 'frontier'));
    for (const r of res.results) {
      assert.equal(r.tier, 'frontier', `Council member ${r.adapter} must run at frontier for structural decision, got ${r.tier}`);
    }
    const dshTrace = JSON.parse(fs.readFileSync(path.join(traceDir, 'dsh.json'), 'utf8'));
    assert.ok(
      dshTrace.argv.some((a) => /pro\.yml$/i.test(a)),
      `DSH must use pro.yml for structural council decision, got: ${dshTrace.argv.join(' ')}`,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ============================================================================
// PILLAR B — Frozen Versioned rankedAdapters Snapshot with Capacity Floor
// ============================================================================

test('Pillar B1-B3: buildRankedAdaptersSnapshot returns frozen versioned snapshot; selectTierMatchedQuorum enforces capacity floor first then economic+off-peak order', async () => {
  const router = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const { defaultPolicy } = await import(path.join(REPO_ROOT, 'src/brain/policy.mjs'));
  assert.equal(typeof router.buildRankedAdaptersSnapshot, 'function', 'buildRankedAdaptersSnapshot must be exported');

  const policy = defaultPolicy();
  // Off-peak UTC: 18:00 UTC (DeepSeek 50% discount window 16:30-00:30 UTC)
  const offPeakMs = Date.UTC(2026, 11, 28, 18, 0, 0);
  const snap = router.buildRankedAdaptersSnapshot({ policy, nowMs: offPeakMs });

  assert.equal(Object.isFrozen(snap), true, 'snapshot must be frozen');
  assert.equal(Object.isFrozen(snap.rankedAdapters), true, 'rankedAdapters must be frozen');
  assert.equal(typeof snap.snapshot_version, 'number');
  assert.match(snap.snapshot_id, /^[a-f0-9]{16,64}$/);
  assert.equal(snap.deepseek_off_peak, true);

  // Capacity-floor-first anti-inversion: cheap free-cli standard-only adapter MUST be excluded for frontier
  const frontierRes = router.selectTierMatchedQuorum({
    requiredTier: 'frontier',
    minFamilies: 2,
    executorFamily: 'google',
    snapshot: {
      snapshot_version: 1,
      snapshot_id: 'snap-test-001',
      policy_version: '2',
      rankedAdapters: [
        { id: 'cheap-std', family: 'mistral', costTier: 'free-cli', maxTier: 'standard', priority: 1, circuitOpen: false },
        { id: 'dsh-peak', family: 'deepseek', costTier: 'api-low', offPeak: false, maxTier: 'frontier', priority: 4, circuitOpen: false },
        { id: 'dsh-offpeak', family: 'deepseek-alt', costTier: 'api-low', offPeak: true, maxTier: 'frontier', priority: 3, circuitOpen: false },
        { id: 'codex', family: 'openai', costTier: 'subscription', maxTier: 'frontier', priority: 1, circuitOpen: false },
      ],
    },
  });

  assert.equal(frontierRes.satisfied, true);
  assert.equal(frontierRes.snapshot_id, 'snap-test-001');
  assert.deepEqual(frontierRes.selected.map(a => a.id), ['codex', 'dsh-offpeak']);
  assert.ok(frontierRes.excluded.some(e => e.id === 'cheap-std' && /tier-unsupported/i.test(e.reason)));
});

// ============================================================================
// PILLAR C — Native Non-Git Plain Workspace Audit
// ============================================================================

test('Pillar C1-C4: native plain workspace audit without .git, external SHA-256 manifest, fail-closed missing baseline, and symlink escape rejection', async () => {
  const coord = await import(path.join(REPO_ROOT, 'src/brain/coordinator.mjs'));
  assert.equal(typeof coord.buildPlainWorkspaceManifest, 'function', 'buildPlainWorkspaceManifest must be exported');
  assert.equal(typeof coord.initPlainWorkspaceBaseline, 'function', 'initPlainWorkspaceBaseline must be exported');
  assert.equal(typeof coord.verifyPlainWorkspaceBaseline, 'function', 'verifyPlainWorkspaceBaseline must be exported');

  const { tmpHome, env } = makeFixtureHome();
  const tmpPlain = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pc-plain-'));
  const externalSecret = path.join(os.tmpdir(), `ag-pc-secret-${process.pid}-${Date.now()}.txt`);
  try {
    fs.writeFileSync(path.join(tmpPlain, 'doc.md'), '# Plain Workspace\n', 'utf8');
    fs.writeFileSync(externalSecret, 'outside secret\n', 'utf8');

    // C2: Missing baseline MUST fail closed (exit code 2, workspace_type: "plain", NEVER silent PASS, NEVER crash with fatal: not a git repository)
    const missingRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'audit', '--auditor', 'codex'],
      { cwd: tmpPlain, env, encoding: 'utf8' },
    );
    assert.equal(missingRes.status, 2, `Missing plain baseline must exit 2, got ${missingRes.status}: ${missingRes.stderr}`);
    assert.doesNotMatch(missingRes.stderr || '', /fatal: not a git repository/i);
    const missingJson = JSON.parse(missingRes.stdout);
    assert.equal(missingJson.workspace_type, 'plain');
    assert.equal(missingJson.status, 'error');
    assert.equal(missingJson.reason, 'PLAIN_BASELINE_MISSING');

    // C1: Initialize external baseline -> manifest stored OUTSIDE workspace -> audit succeeds with workspace_type: "plain"
    const baselineInfo = coord.initPlainWorkspaceBaseline(tmpPlain, {
      storeDir: path.join(tmpHome, '.agent-governor', 'nongit'),
    });
    assert.equal(baselineInfo.baselinePath.startsWith(fs.realpathSync(tmpPlain)), false, 'baseline MUST live outside the workspace');
    assert.equal(fs.existsSync(baselineInfo.baselinePath), true);

    // Modify 1 file after baseline
    fs.writeFileSync(path.join(tmpPlain, 'doc.md'), '# Plain Workspace v2\n', 'utf8');
    const okRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'audit', '--auditor', 'codex'],
      { cwd: tmpPlain, env, encoding: 'utf8' },
    );
    assert.equal(okRes.status, 0, `Plain audit with baseline must succeed, stderr: ${okRes.stderr}\nstdout: ${okRes.stdout}`);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.workspace_type, 'plain');
    assert.equal(okJson.status, 'ok');
    assert.equal(okJson.verdict, 'PASS');
    assert.match(okJson.manifest_digest || '', /^[a-f0-9]{64}$/);
    // Workspace must remain completely clean of governor metadata
    assert.deepEqual(fs.readdirSync(tmpPlain), ['doc.md']);

    // C3: Adversarial — symlink escaping workspace root MUST fail closed
    fs.symlinkSync(externalSecret, path.join(tmpPlain, 'escape-link.txt'));
    assert.throws(
      () => coord.buildPlainWorkspaceManifest(tmpPlain),
      /PLAIN_WORKSPACE_SYMLINK_ESCAPE|symlink.*escape/i,
    );
    const escRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'audit', '--auditor', 'codex'],
      { cwd: tmpPlain, env, encoding: 'utf8' },
    );
    assert.notEqual(escRes.status, 0, 'Escaping symlink must fail closed in brain audit');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpPlain, { recursive: true, force: true });
    try { fs.unlinkSync(externalSecret); } catch {}
  }
});

// ============================================================================
// PILLAR D — Atomic Digest-Bound Receipts for Async Audits
// ============================================================================

test('Pillar D1-D4: persisted request + atomic digest-bound receipt accredits async audit, rejects in_progress, rejects exit-0-only, and invalidates on 1-byte TOCTOU change', async () => {
  const stMod = await import(path.join(REPO_ROOT, 'src/hooks/brain-coordinator-state.mjs'));
  assert.equal(typeof stMod.persistAuditRequest, 'function', 'persistAuditRequest must be exported');
  assert.equal(typeof stMod.writeAtomicAuditReceipt, 'function', 'writeAtomicAuditReceipt must be exported');
  assert.equal(typeof stMod.reconcileAuditReceipts, 'function', 'reconcileAuditReceipts must be exported');

  const tmpReceipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pd-receipts-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pd-home-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pd-ws-'));
  const policy = {
    primaryBrain: 'antigravity',
    verifiers: ['codex', 'dsh', 'mistral-vibe'],
    families: { antigravity: 'google', codex: 'openai', dsh: 'deepseek', 'mistral-vibe': 'mistral' },
    minIndependentVerifiers: 2,
  };
  try {
    const { auditSnapshot } = await import(path.join(REPO_ROOT, 'src/hooks/audit-snapshot.mjs'));
    fs.writeFileSync(path.join(tmpWs, 'app.mjs'), 'export const v = 1;\n', 'utf8');
    const snap1 = auditSnapshot(tmpWs);

    const state = stMod.defaultState();
    state.lastMutationStep = 10;
    state.lastProMutationStep = 10;

    // D1a: Persist request BEFORE launch -> status is in_progress
    const req1 = stMod.persistAuditRequest(state, {
      audit_id: 'async-aud-001',
      workspace_id: snap1.root,
      evidence_digest: snap1.rev,
      tier: 'frontier',
      adapter: 'codex',
      family: 'openai',
      receiptDir: tmpReceipts,
    });
    assert.equal(req1.status, 'in_progress');

    // While in_progress (no atomic receipt file), reconcile MUST NOT credit
    stMod.reconcileAuditReceipts(state, policy, snap1, { receiptDir: tmpReceipts, home: tmpHome });
    assert.equal(state.auditReceipts.length, 0, 'in_progress audit must NOT be credited');
    assert.equal(state.lastSecondBrainProStep, 0);

    // D1b: Async task finishes (>10s) and writes atomic receipt -> reconcile MUST credit
    stMod.writeAtomicAuditReceipt({
      audit_id: 'async-aud-001',
      workspace_id: snap1.root,
      evidence_digest: snap1.rev,
      tier: 'frontier',
      adapter: 'codex',
      family: 'openai',
      verdict: 'PASS',
      finished_at: new Date().toISOString(),
    }, { receiptDir: tmpReceipts, home: tmpHome });

    const rec1 = stMod.reconcileAuditReceipts(state, policy, snap1, { receiptDir: tmpReceipts, home: tmpHome });
    assert.equal(rec1.credited.length, 1);
    assert.equal(state.auditReceipts.length, 1);
    assert.equal(state.auditReceipts[0].audit_id, 'async-aud-001');
    assert.equal(state.auditReceipts[0].evidence_digest, snap1.rev);

    // D2: TOCTOU — mutate 1 byte in workspace AFTER snapshot -> second receipt for stale digest MUST be invalidated
    stMod.persistAuditRequest(state, {
      audit_id: 'async-aud-002',
      workspace_id: snap1.root,
      evidence_digest: snap1.rev,
      tier: 'frontier',
      adapter: 'dsh',
      family: 'deepseek',
      receiptDir: tmpReceipts,
    });
    stMod.writeAtomicAuditReceipt({
      audit_id: 'async-aud-002',
      workspace_id: snap1.root,
      evidence_digest: snap1.rev,
      tier: 'frontier',
      adapter: 'dsh',
      family: 'deepseek',
      verdict: 'PASS',
      finished_at: new Date().toISOString(),
    }, { receiptDir: tmpReceipts, home: tmpHome });

    // Mutate 1 byte!
    fs.writeFileSync(path.join(tmpWs, 'app.mjs'), 'export const v = 2;\n', 'utf8');
    const snap2 = auditSnapshot(tmpWs);
    assert.notEqual(snap2.rev, snap1.rev);

    const rec2 = stMod.reconcileAuditReceipts(state, policy, snap2, { receiptDir: tmpReceipts, home: tmpHome });
    assert.equal(rec2.credited.length, 0, 'Stale receipt after 1-byte mutation MUST NOT be credited');
    assert.ok(
      rec2.pending.some(r => r.audit_id === 'async-aud-002'),
      'A request/receipt for another revision must remain pending, never be credited or discarded'
    );

    // D3: Adversarial — fake exit 0 without atomic receipt for persisted request is rejected
    stMod.persistAuditRequest(state, {
      audit_id: 'async-aud-003',
      workspace_id: snap2.root,
      evidence_digest: snap2.rev,
      tier: 'frontier',
      adapter: 'dsh',
      family: 'deepseek',
      receiptDir: tmpReceipts,
    });
    const rec3 = stMod.reconcileAuditReceipts(state, policy, snap2, { receiptDir: tmpReceipts, home: tmpHome });
    assert.equal(rec3.credited.length, 0, 'Missing atomic receipt must NEVER credit even if task exited 0');

    // D4: Adversarial — a receipt for another workspace cannot claim an audit_id bound to a
    // persisted request; the request stays pending rather than being silently consumed.
    assert.throws(() => stMod.writeAtomicAuditReceipt({
      audit_id: 'async-aud-003',
      workspace_id: '/some/other/workspace',
      evidence_digest: snap2.rev,
      tier: 'frontier',
      adapter: 'dsh',
      family: 'deepseek',
      verdict: 'PASS',
      finished_at: new Date().toISOString(),
    }, { receiptDir: tmpReceipts, home: tmpHome }), /RECEIPT_REQUEST_CONFLICT/);
    const rec4 = stMod.reconcileAuditReceipts(state, policy, snap2, { receiptDir: tmpReceipts, home: tmpHome });
    assert.equal(rec4.credited.length, 0);
    assert.ok(rec4.pending.some(r => r.audit_id === 'async-aud-003'));
  } finally {
    fs.rmSync(tmpReceipts, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

// ============================================================================
// KIMI CLEAN-ROOM REGRESSION SUITE (Findings #1-#6 compiled into Stratum 0)
// ============================================================================

test('Kimi-R1-R6: benign prompt cannot erase unsatisfied obligation; ambiguous scope fails closed; structural decisions get unique digests; tracker wires mutation obligations', async () => {
  const router = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const trackerPath = path.join(REPO_ROOT, 'src/hooks/brain-coordinator-tracker.mjs');

  // R4: ambiguousScope with hasMutations=false MUST fail closed to frontier (never none)
  const ambOb = router.deriveAuditObligation({ hasMutations: false, ambiguousScope: true });
  assert.equal(ambOb.tier, 'frontier');
  assert.equal(ambOb.min_families, 2);

  // R5: two different structural prompts on the SAME workspace digest MUST produce distinct evidence_digest & obligation_id
  const obA = router.deriveAuditObligation({
    prompt: 'Redesign router containment architecture A',
    hasMutations: false,
    evidenceDigest: 'd'.repeat(64),
    source: 'prompt',
  });
  const obB = router.deriveAuditObligation({
    prompt: 'Redesign quorum stop gate policy B',
    hasMutations: false,
    evidenceDigest: 'd'.repeat(64),
    source: 'prompt',
  });
  assert.notEqual(obA.evidence_digest, obB.evidence_digest, 'distinct structural prompts must have distinct digests');
  assert.notEqual(obA.obligation_id, obB.obligation_id, 'distinct structural prompts must have distinct obligation IDs');

  // R1: benign prompt on next turn MUST NOT erase an unsatisfied structural frontier obligation
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-kr1-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-kr1-ws-'));
  const convId = 'conv-kr1';
  try {
    fs.writeFileSync(path.join(tmpWs, 'util.mjs'), 'export const u = 1;\n', 'utf8');
    execFileSync(process.execPath, [PRE_INVOCATION_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        invocationNum: 1,
        initialNumSteps: 0,
        lastUserInput: 'Redesign router containment policy',
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    // Next turn: benign "hello"
    execFileSync(process.execPath, [PRE_INVOCATION_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        invocationNum: 1,
        initialNumSteps: 1,
        lastUserInput: 'hello',
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const st = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(st.auditObligation?.tier, 'frontier', 'benign prompt must NEVER erase unsatisfied frontier obligation');

    // R3: tracker wires edit_file -> mutation obligation -> npm test pass downgrades single utility edit to standard
    const convMut = 'conv-kr3-mut';
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convMut,
        cwd: tmpWs,
        stepIdx: 10,
        toolCall: { name: 'edit_file', args: { Path: path.join(tmpWs, 'util.mjs') } },
        toolResponse: { output: 'Edited' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stAfterEdit = JSON.parse(fs.readFileSync(path.join(tmpState, `${convMut}.json`), 'utf8'));
    assert.equal(stAfterEdit.auditObligation?.tier, 'frontier', 'before Stratum-0 pass, single edit starts fail-closed at frontier');
    assert.equal(stAfterEdit.auditObligation?.source, 'mutation');

    // Now run passing `node --test` -> bounded single utility script transitions to standard!
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convMut,
        cwd: tmpWs,
        stepIdx: 11,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/util.test.mjs' } },
        toolResponse: { output: 'Command exited with code 0.\npass 1' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stAfterTest = JSON.parse(fs.readFileSync(path.join(tmpState, `${convMut}.json`), 'utf8'));
    assert.equal(stAfterTest.auditObligation?.tier, 'standard', 'after Stratum-0 pass, bounded single utility edit transitions to standard');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('MiniMax-M1-M3: plain audit receipt digest matches auditSnapshot().rev; Stratum-0 pass never downgrades sticky frontier; >250L diff enforces frontier via repoRoot', async () => {
  const coord = await import(path.join(REPO_ROOT, 'src/brain/coordinator.mjs'));
  const { auditSnapshot } = await import(path.join(REPO_ROOT, 'src/hooks/audit-snapshot.mjs'));
  const trackerPath = path.join(REPO_ROOT, 'src/hooks/brain-coordinator-tracker.mjs');

  const { tmpHome, env } = makeFixtureHome();
  const tmpPlain = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm1-plain-'));
  const tmpReceipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm1-rcpt-'));
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm2-state-'));
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm3-git-'));
  try {
    // M1: Plain workspace receipt digest emitted by `brain audit --audit-id` MUST equal auditSnapshot().rev
    fs.writeFileSync(path.join(tmpPlain, 'note.md'), 'hello\n', 'utf8');
    coord.initPlainWorkspaceBaseline(tmpPlain, { storeDir: path.join(tmpHome, '.agent-governor', 'nongit') });
    const expectedSnap = auditSnapshot(tmpPlain);
    const res = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'audit', '--auditor', 'codex', '--audit-id', 'plain-rcpt-001'],
      { cwd: tmpPlain, env: { ...env, AGENT_GOVERNOR_RECEIPTS_DIR: tmpReceipts }, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    const receipt = JSON.parse(fs.readFileSync(path.join(tmpReceipts, 'plain-rcpt-001.receipt.json'), 'utf8'));
    assert.equal(receipt.evidence_digest, expectedSnap.rev, 'plain receipt evidence_digest must match auditSnapshot().rev');

    // M2: Structural prompt -> edit 1 local file -> passing node --test MUST NOT downgrade frontier to standard
    const convSticky = 'conv-mm2-sticky';
    execFileSync(process.execPath, [PRE_INVOCATION_PATH], {
      input: JSON.stringify({
        conversationId: convSticky,
        cwd: tmpPlain,
        invocationNum: 1,
        initialNumSteps: 0,
        lastUserInput: 'Redesign router containment architecture',
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convSticky,
        cwd: tmpPlain,
        stepIdx: 10,
        toolCall: { name: 'edit_file', args: { Path: path.join(tmpPlain, 'helper.mjs') } },
        toolResponse: { output: 'Edited' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convSticky,
        cwd: tmpPlain,
        stepIdx: 11,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/helper.test.mjs' } },
        toolResponse: { output: 'Command exited with code 0.' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stSticky = JSON.parse(fs.readFileSync(path.join(tmpState, `${convSticky}.json`), 'utf8'));
    assert.equal(stSticky.auditObligation?.tier, 'frontier', 'Stratum-0 pass must NEVER downgrade sticky frontier obligation');

    // M3: >250-line single-file rewrite in a git repo MUST stay frontier even after Stratum-0 pass
    execFileSync('git', ['init', '-q'], { cwd: tmpGit });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit });
    fs.writeFileSync(path.join(tmpGit, 'util.mjs'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', 'util.mjs'], { cwd: tmpGit });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmpGit });
    fs.writeFileSync(path.join(tmpGit, 'util.mjs'), Array.from({ length: 280 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n', 'utf8');

    const convBig = 'conv-mm3-big';
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convBig,
        cwd: tmpGit,
        stepIdx: 20,
        toolCall: { name: 'edit_file', args: { Path: path.join(tmpGit, 'util.mjs') } },
        toolResponse: { output: 'Edited' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convBig,
        cwd: tmpGit,
        stepIdx: 21,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/util.test.mjs' } },
        toolResponse: { output: 'Command exited with code 0.' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stBig = JSON.parse(fs.readFileSync(path.join(tmpState, `${convBig}.json`), 'utf8'));
    assert.equal(stBig.auditObligation?.tier, 'frontier', '>250-line single-file diff must enforce frontier even after Stratum-0 pass');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpPlain, { recursive: true, force: true });
    fs.rmSync(tmpReceipts, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }
});

test('Codex-F01-F10: veto invalidates auditReceipts, collision refuses overwrite, failover requires explicit tier, null snapshot fails closed, cross-repo & symlink-alias baselines rejected, maxTier preserved', async () => {
  const router = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const stMod = await import(path.join(REPO_ROOT, 'src/hooks/brain-coordinator-state.mjs'));
  const coord = await import(path.join(REPO_ROOT, 'src/brain/coordinator.mjs'));

  const policy = {
    primaryBrain: 'antigravity',
    verifiers: ['codex', 'dsh', 'mistral-vibe'],
    families: { antigravity: 'google', codex: 'openai', dsh: 'deepseek', 'mistral-vibe': 'mistral' },
    minIndependentVerifiers: 2,
  };

  // F01: Veto via applyAuditOutcome invalidates prior auditReceipts on that revision
  const stVeto = stMod.defaultState();
  stVeto.lastMutationStep = 5;
  stVeto.lastProMutationStep = 5;
  stVeto.auditObligation = router.deriveAuditObligation({
    diffFiles: ['src/brain/task-router.mjs'],
    hasMutations: true,
    evidenceDigest: 'rev-veto-1',
    source: 'mutation',
  });
  const snapVeto = { root: '/repo-veto', rev: 'rev-veto-1', isGit: true };
  stMod.applyAuditOutcome(stVeto, policy, { provider: 'codex', tier: 'pro', isBrainAudit: true }, {
    provided: true,
    text: JSON.stringify({ auditor: 'codex', family: 'openai', tier: 'frontier', status: 'ok', verdict: 'PASS', root: '/repo-veto', revision: 'rev-veto-1', audit: 'ok' }),
  }, { stepIdx: 6, snap: snapVeto });
  stMod.applyAuditOutcome(stVeto, policy, { provider: 'dsh', tier: 'pro', isBrainAudit: true }, {
    provided: true,
    text: JSON.stringify({ auditor: 'dsh', family: 'deepseek', tier: 'frontier', status: 'ok', verdict: 'PASS', root: '/repo-veto', revision: 'rev-veto-1', audit: 'ok' }),
  }, { stepIdx: 7, snap: snapVeto });
  assert.equal(stMod.evaluateAuditObligationSatisfaction(stVeto, policy, snapVeto).satisfied, true);
  // Third family issues REJECT veto -> MUST invalidate receipts!
  stMod.applyAuditOutcome(stVeto, policy, { provider: 'mistral-vibe', tier: 'pro', isBrainAudit: true }, {
    provided: true,
    text: JSON.stringify({ auditor: 'mistral-vibe', family: 'mistral', tier: 'frontier', status: 'ok', verdict: 'REJECT', root: '/repo-veto', revision: 'rev-veto-1', audit: 'blocker' }),
  }, { stepIdx: 8, snap: snapVeto });
  assert.equal(stMod.evaluateAuditObligationSatisfaction(stVeto, policy, snapVeto).satisfied, false, 'Veto must invalidate auditReceipts');

  // F02: persistAuditRequest refuses collision overwrite
  const stCol = stMod.defaultState();
  const r1 = stMod.persistAuditRequest(stCol, { audit_id: 'col-1', workspace_id: '/repo-a', evidence_digest: 'rev-a', tier: 'frontier', adapter: 'codex', family: 'openai', receiptDir: '' });
  assert.equal(r1.refused, undefined);
  const r2 = stMod.persistAuditRequest(stCol, { audit_id: 'col-1', workspace_id: '/repo-b', evidence_digest: 'rev-b', tier: 'frontier', adapter: 'dsh', family: 'deepseek', receiptDir: '' });
  assert.equal(r2.refused, true);
  assert.equal(stCol.pendingAuditRequests[0].adapter, 'codex', 'original request must not be overwritten on collision');

  // F03: failover receipt without explicit tier is rejected (failover-provenance-unknown)
  const tmpRcpt = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cf03-'));
  const tmpRcptHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cf03-home-'));
  try {
    const stF3 = stMod.defaultState();
    stMod.persistAuditRequest(stF3, { audit_id: 'f03-1', workspace_id: '/repo-a', evidence_digest: 'rev-a', tier: 'frontier', adapter: 'codex', family: 'openai', receiptDir: tmpRcpt });
    stMod.writeAtomicAuditReceipt({ audit_id: 'f03-1', workspace_id: '/repo-a', evidence_digest: 'rev-a', tier: '', adapter: 'dsh', family: 'deepseek', verdict: 'PASS', finished_at: new Date().toISOString() }, { receiptDir: tmpRcpt, home: tmpRcptHome });
    const rec = stMod.reconcileAuditReceipts(stF3, policy, { root: '/repo-a', rev: 'rev-a' }, { receiptDir: tmpRcpt, home: tmpRcptHome });
    assert.equal(rec.credited.length, 0);
    assert.ok(rec.rejected.some((r) => r.reason === 'failover-provenance-unknown'));
  } finally {
    fs.rmSync(tmpRcpt, { recursive: true, force: true });
    fs.rmSync(tmpRcptHome, { recursive: true, force: true });
  }

  // F04: unresolvable currentSnap (null) on mutating obligation MUST fail closed
  const stF4 = stMod.defaultState();
  stF4.lastMutationStep = 5;
  stF4.auditObligation = router.deriveAuditObligation({ diffFiles: ['scripts/a.mjs'], hasMutations: true, stratum0Passed: true, evidenceDigest: 'rev-1', source: 'mutation' });
  stF4.auditReceipts = [
    { audit_id: 'a', workspace_id: '/repo-a', evidence_digest: 'rev-1', tier: 'standard', adapter: 'codex', family: 'openai', verdict: 'PASS' },
    { audit_id: 'b', workspace_id: '/repo-a', evidence_digest: 'rev-1', tier: 'standard', adapter: 'dsh', family: 'deepseek', verdict: 'PASS' },
  ];
  assert.equal(stMod.evaluateAuditObligationSatisfaction(stF4, policy, null).satisfied, false, 'null snapshot must fail closed');

  // F05: cross-repo receipts from /repo-b must NOT satisfy obligation bound to /repo-a
  const stF5 = stMod.defaultState();
  stF5.auditObligation = router.deriveAuditObligation({ prompt: 'Redesign router architecture', hasMutations: false, repoRoot: '/repo-a', evidenceDigest: 'rev-a', source: 'prompt' });
  stF5.auditReceipts = [
    { audit_id: 'x1', workspace_id: '/repo-b', evidence_digest: stF5.auditObligation.evidence_digest, tier: 'frontier', adapter: 'codex', family: 'openai', verdict: 'PASS' },
    { audit_id: 'x2', workspace_id: '/repo-b', evidence_digest: stF5.auditObligation.evidence_digest, tier: 'frontier', adapter: 'dsh', family: 'deepseek', verdict: 'PASS' },
  ];
  assert.equal(stMod.evaluateAuditObligationSatisfaction(stF5, policy, { root: '/repo-b', rev: 'rev-b' }).satisfied, false);

  // F06: failed repoRoot inspection forces frontier even when diffFiles is provided
  const f6Ob = router.deriveAuditObligation({ repoRoot: '/definitely-missing-governor-repo', diffFiles: ['scripts/local.mjs'], hasMutations: true, stratum0Passed: true });
  assert.equal(f6Ob.tier, 'frontier');

  // F07: buildRankedAdaptersSnapshot preserves declared maxTier='standard'
  const customPolicy = {
    version: 2,
    activeAdapters: ['a', 'b'],
    adapters: {
      a: { family: 'openai', model: 'm1', maxTier: 'standard', costTier: 'subscription' },
      b: { family: 'deepseek', model: 'm2', maxTier: 'frontier', costTier: 'api-low' },
    },
  };
  const builtSnap = router.buildRankedAdaptersSnapshot({ policy: customPolicy });
  const qRes = router.selectTierMatchedQuorum({ requiredTier: 'frontier', minFamilies: 2, snapshot: builtSnap });
  assert.equal(qRes.satisfied, false, 'declared maxTier=standard must not be promoted to frontier by snapshot builder');
  assert.equal(qRes.status, 'QUORUM_BLOCKED_INSUFFICIENT_FRONTIER');

  // F08: plainBaselinePathFor rejects symlink-aliased storeDir inside workspace (/tmp -> /private/tmp on macOS)
  const tmpAliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cf08-'));
  const symlinkAlias = path.join(os.tmpdir(), `ag-cf08-link-${process.pid}-${Date.now()}`);
  try {
    fs.symlinkSync(tmpAliasParent, symlinkAlias);
    assert.throws(
      () => coord.plainBaselinePathFor(tmpAliasParent, { storeDir: path.join(symlinkAlias, 'inside-store') }),
      /PLAIN_BASELINE_INSIDE_WORKSPACE/,
    );
  } finally {
    try { fs.unlinkSync(symlinkAlias); } catch {}
    fs.rmSync(tmpAliasParent, { recursive: true, force: true });
  }
});

test('MiniMax-M4-M5: low-risk doc edit refreshes prompt workspace_revision (no permanent stale deadlock); non-git >250L edit enforces frontier', async () => {
  const trackerPath = path.join(REPO_ROOT, 'src/hooks/brain-coordinator-tracker.mjs');
  const stMod = await import(path.join(REPO_ROOT, 'src/hooks/brain-coordinator-state.mjs'));
  const snapMod = await import(path.join(REPO_ROOT, 'src/hooks/audit-snapshot.mjs'));
  const router = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm4-git-'));
  const tmpPlain = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm5-plain-'));
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mm45-state-'));
  try {
    // M4: prompt obligation bound to rev1 + low-risk README.md edit -> must refresh workspace_revision to rev2
    execFileSync('git', ['init', '-q'], { cwd: tmpGit });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit });
    fs.writeFileSync(path.join(tmpGit, 'README.md'), '# Init\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpGit });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmpGit });

    const snap1 = snapMod.auditSnapshot(tmpGit);
    const convDoc = 'conv-mm4-doc';
    const seed = stMod.defaultState();
    seed.auditObligation = router.deriveAuditObligation({
      prompt: 'Redesign router architecture',
      hasMutations: false,
      repoRoot: tmpGit,
      evidenceDigest: snap1.rev,
      source: 'prompt',
    });
    fs.writeFileSync(path.join(tmpState, `${convDoc}.json`), JSON.stringify(seed), 'utf8');

    // Now edit low-risk README.md (changes workspace revision rev1 -> rev2)
    fs.writeFileSync(path.join(tmpGit, 'README.md'), '# Init\nUpdated doc.\n', 'utf8');
    const snap2 = snapMod.auditSnapshot(tmpGit);
    assert.notEqual(snap2.rev, snap1.rev);

    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convDoc,
        cwd: tmpGit,
        stepIdx: 5,
        toolCall: { name: 'edit_file', args: { Path: path.join(tmpGit, 'README.md') } },
        toolResponse: { output: 'Edited' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stDoc = JSON.parse(fs.readFileSync(path.join(tmpState, `${convDoc}.json`), 'utf8'));
    assert.equal(stDoc.auditObligation?.workspace_revision, snap2.rev, 'low-risk doc edit must refresh prompt obligation workspace_revision to avoid stale deadlock');

    // M5: non-git single-file >250L edit MUST enforce frontier even after Stratum-0 pass
    const bigPlain = path.join(tmpPlain, 'big_util.mjs');
    fs.writeFileSync(bigPlain, Array.from({ length: 280 }, (_, i) => `export const n${i} = ${i};`).join('\n') + '\n', 'utf8');
    const convPlainBig = 'conv-mm5-plain-big';
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convPlainBig,
        cwd: tmpPlain,
        stepIdx: 10,
        toolCall: { name: 'edit_file', args: { Path: bigPlain } },
        toolResponse: { output: 'Edited' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify({
        conversationId: convPlainBig,
        cwd: tmpPlain,
        stepIdx: 11,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/big_util.test.mjs' } },
        toolResponse: { output: 'Command exited with code 0.' },
      }),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stPlainBig = JSON.parse(fs.readFileSync(path.join(tmpState, `${convPlainBig}.json`), 'utf8'));
    assert.equal(stPlainBig.auditObligation?.tier, 'frontier', 'non-git >250-line file edit must enforce frontier even after Stratum-0 pass');
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
    fs.rmSync(tmpPlain, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});
