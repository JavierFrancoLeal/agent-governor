import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeLedgerEvents,
  buildEmpiricalLeaderboard,
  buildFallbackOrder,
  computeCapabilityFingerprint,
  decayWeight,
  deriveLifecycleState,
  recommendForDomain,
} from '../src/brain/via-negativa.mjs';
import {
  assertLockBackend,
  createLocalPosixBackend,
  validateFencingToken,
} from '../src/brain/lock-backend.mjs';
import { resolveVibeFromCatalog } from '../src/brain/models.mjs';
import { invokeAdapter } from '../src/brain/adapters.mjs';
import { runBrainCli, saveEmpiricalLeaderboardSnapshot } from '../src/brain/cli.mjs';

function makeTempGitRepo(prefix = 'ag-vn-lb-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# temp\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

test('VN1: Wittgenstein reality check distinguishes trueCatches, escapedBugs, and falsePositives', () => {
  const nowIso = '2026-12-28T20:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const events = [
    // Rev H1: codex REJECTs, minimax PASSes -> CANDIDATE_CHANGED H1->H2 proves codex trueCatch & minimax escapedBug
    { eventType: 'AUDIT_VERDICT', seq: 1, timestamp: nowIso, candidateHash: 'H1', actor: 'codex', family: 'openai', verdict: 'REJECT' },
    { eventType: 'AUDIT_VERDICT', seq: 2, timestamp: nowIso, candidateHash: 'H1', actor: 'minimax', family: 'minimax', verdict: 'PASS' },
    { eventType: 'CANDIDATE_CHANGED', seq: 3, timestamp: nowIso, baseRevision: 'H1', candidateHash: 'H2', actor: 'worktree' },
    // Rev H2: dsh REJECTs, codex PASSes, no change from H2 -> dsh falsePositive, codex cleanPass
    { eventType: 'AUDIT_VERDICT', seq: 4, timestamp: nowIso, candidateHash: 'H2', actor: 'dsh', family: 'deepseek', verdict: 'REJECT' },
    { eventType: 'AUDIT_VERDICT', seq: 5, timestamp: nowIso, candidateHash: 'H2', actor: 'codex', family: 'openai', verdict: 'PASS' },
    // Rev H3: mistral-vibe UNPARSED
    { eventType: 'AUDIT_VERDICT', seq: 6, timestamp: nowIso, candidateHash: 'H3', actor: 'mistral-vibe', family: 'mistral', verdict: 'UNPARSED' },
  ];

  const res = analyzeLedgerEvents(events, { repoRoot: '/tmp/agent-governor', nowMs });
  assert.equal(res.byAdapter.get('codex').raw.trueCatches, 1);
  assert.equal(res.byAdapter.get('codex').raw.cleanPasses, 1);
  assert.equal(res.byAdapter.get('codex').raw.escapedBugs, 0);

  assert.equal(res.byAdapter.get('minimax').raw.escapedBugs, 1);
  assert.equal(res.byAdapter.get('dsh').raw.falsePositives, 1);
  assert.equal(res.byAdapter.get('mistral-vibe').raw.unparsed, 1);
});

test('VN2: Exponential time-decay halves weight at halfLifeDays', () => {
  const nowMs = Date.parse('2026-12-28T00:00:00.000Z');
  const w0 = decayWeight('2026-12-28T00:00:00.000Z', nowMs, 21);
  const w21 = decayWeight('2026-12-07T00:00:00.000Z', nowMs, 21);
  const w42 = decayWeight('2026-11-16T00:00:00.000Z', nowMs, 21);
  assert.ok(Math.abs(w0 - 1.0) < 1e-6);
  assert.ok(Math.abs(w21 - 0.5) < 1e-6);
  assert.ok(Math.abs(w42 - 0.25) < 1e-6);
});

test('VN3: Leaderboard computes efficiency with costTier + health and supports Cold-Start exploration', () => {
  const repo = makeTempGitRepo('ag-vn-board-');
  try {
    const ledgerDir = join(repo, '.git', 'brain-coordinator');
    mkdirSync(ledgerDir, { recursive: true });
    const nowIso = '2026-12-28T20:00:00.000Z';
    const lines = [
      { eventType: 'AUDIT_VERDICT', seq: 1, timestamp: nowIso, candidateHash: 'A1', actor: 'codex', family: 'openai', verdict: 'REJECT' },
      { eventType: 'CANDIDATE_CHANGED', seq: 2, timestamp: nowIso, baseRevision: 'A1', candidateHash: 'A2', actor: 'worktree' },
      { eventType: 'AUDIT_VERDICT', seq: 3, timestamp: nowIso, candidateHash: 'A2', actor: 'codex', family: 'openai', verdict: 'PASS' },
      { eventType: 'AUDIT_VERDICT', seq: 4, timestamp: nowIso, candidateHash: 'A3', actor: 'codex', family: 'openai', verdict: 'REJECT' },
      { eventType: 'CANDIDATE_CHANGED', seq: 5, timestamp: nowIso, baseRevision: 'A3', candidateHash: 'A4', actor: 'worktree' },
      { eventType: 'AUDIT_VERDICT', seq: 6, timestamp: nowIso, candidateHash: 'A4', actor: 'mistral-vibe', family: 'mistral', verdict: 'PASS' },
    ];
    writeFileSync(join(ledgerDir, 'task-ledger.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const policy = {
      adapters: {
        codex: { family: 'openai', costTier: 'subscription', models: { reflex: 'm1', standard: 'm2', frontier: 'm3' } },
        'mistral-vibe': { family: 'mistral', costTier: 'free', models: { reflex: 'n1', standard: 'n2', frontier: 'n3' } },
        dsh: { family: 'deepseek', costTier: 'pay-per-use', models: { reflex: 'd1', standard: 'd2', frontier: 'd3' } },
      },
    };
    const health = {
      adapters: {
        codex: { successes: 20, failures: 0, reliabilityPrior: 0.96 },
        'mistral-vibe': { successes: 10, failures: 0, reliabilityPrior: 0.95 },
        dsh: { successes: 1, failures: 1, reliabilityPrior: 0.5 },
      },
    };

    const board = buildEmpiricalLeaderboard({
      repoRoots: [repo],
      nowMs: Date.parse(nowIso),
      policy,
      health,
    });

    assert.equal(board.totalEvents, 6);
    const codexRow = board.overall.find((r) => r.adapter === 'codex');
    const dshRow = board.overall.find((r) => r.adapter === 'dsh');
    assert.equal(codexRow.coldStart, false);
    assert.equal(dshRow.coldStart, true);
    assert.ok(codexRow.qualityScore > dshRow.qualityScore);

    // Exploit mode picks proven leader (codex)
    const exploit = recommendForDomain(board, 'general', { exploreSeed: 0.9, exploreRate: 0.15 });
    assert.equal(exploit.mode, 'exploit');
    assert.equal(exploit.adapter, 'codex');

    // Explore mode picks a Cold-Start candidate
    const explore = recommendForDomain(board, 'general', { exploreSeed: 0.05, exploreRate: 0.15 });
    assert.equal(explore.mode, 'explore');
    assert.equal(explore.reason, 'COLD_START_EXPLORATION');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('VN4: CLI brain leaderboard --repo <tmp> --json runs at 0 tokens with live fallbackOrder and byModelTier', async () => {
  const repo = makeTempGitRepo('ag-vn-cli-');
  const origLog = console.log;
  const captured = [];
  console.log = (...args) => captured.push(args.join(' '));
  try {
    const ledgerDir = join(repo, '.git', 'brain-coordinator');
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(
      join(ledgerDir, 'task-ledger.jsonl'),
      JSON.stringify({
        eventType: 'AUDIT_VERDICT',
        seq: 1,
        timestamp: '2026-12-28T20:00:00.000Z',
        candidateHash: 'M1',
        actor: 'codex',
        family: 'openai',
        verdict: 'PASS',
        meta: { model: 'gpt-6.2-sol', tier: 'standard', effort: 'medium' },
      }) + '\n',
    );
    await runBrainCli(['leaderboard', '--repo', repo, '--json']);
    const parsed = JSON.parse(captured.join('\n'));
    assert.equal(parsed.schemaVersion, 'via-negativa-leaderboard.v1');
    assert.ok(Array.isArray(parsed.overall));
    assert.ok(Array.isArray(parsed.fallbackOrder?.candidates));
    assert.ok(Array.isArray(parsed.byModelTier));
    assert.equal(parsed.byModelTier.length, 1);
    assert.equal(parsed.byModelTier[0].model, 'gpt-6.2-sol');
    assert.equal(parsed.byModelTier[0].effort, 'medium');
  } finally {
    console.log = origLog;
    rmSync(repo, { recursive: true, force: true });
  }
});

test('VN5: empirical leaderboard snapshot is written atomically with owner-only permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-vn-snapshot-'));
  try {
    const out = join(dir, 'nested', 'leaderboard.json');
    const board = {
      schemaVersion: 'via-negativa-leaderboard.v1',
      generatedAt: '2026-12-30T16:00:00.000Z',
      overall: [{ adapter: 'codex', qualityScore: 85, efficiencyScore: 60.7, lifecycleState: 'QUALIFIED' }],
    };
    const written = saveEmpiricalLeaderboardSnapshot(board, { outputPath: out });
    assert.equal(written, out);
    assert.equal(existsSync(out), true);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(parsed.overall[0].adapter, 'codex');
    assert.throws(
      () => saveEmpiricalLeaderboardSnapshot({}, { outputPath: out }),
      /INVALID_LEADERBOARD_SNAPSHOT/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('VN6: single-repo leaderboard --save refuses to overwrite the global snapshot', async () => {
  const repo = makeTempGitRepo('ag-vn-save-cli-');
  const governorHome = mkdtempSync(join(tmpdir(), 'ag-vn-save-home-'));
  const priorHome = process.env.AGENT_GOVERNOR_HOME;
  const priorLog = console.log;
  process.env.AGENT_GOVERNOR_HOME = governorHome;
  const captured = [];
  console.log = (...args) => captured.push(args.join(' '));
  try {
    const ledgerDir = join(repo, '.git', 'brain-coordinator');
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(
      join(ledgerDir, 'task-ledger.jsonl'),
      JSON.stringify({
        eventType: 'AUDIT_VERDICT', seq: 1, timestamp: '2026-12-30T20:00:00.000Z',
        candidateHash: 'M1', actor: 'codex', family: 'openai', verdict: 'PASS',
      }) + '\n',
    );
    await runBrainCli(['leaderboard', '--repo', repo, '--json', '--save']);
    const snapshotPath = join(governorHome, 'leaderboard.json');
    assert.equal(existsSync(snapshotPath), false, 'single-repo --save must not write the global snapshot');
    const parsed = JSON.parse(captured.join('\n'));
    assert.equal(parsed.snapshotSaveError, 'SNAPSHOT_SAVE_REQUIRES_ALL_REPOS');
  } finally {
    console.log = priorLog;
    if (priorHome === undefined) delete process.env.AGENT_GOVERNOR_HOME;
    else process.env.AGENT_GOVERNOR_HOME = priorHome;
    rmSync(repo, { recursive: true, force: true });
    rmSync(governorHome, { recursive: true, force: true });
  }
});

test('LB1: createLocalPosixBackend satisfies LockBackend contract and tracks monotonic fencingToken', () => {
  const repo = makeTempGitRepo('ag-lb-posix-');
  try {
    const backend = assertLockBackend(createLocalPosixBackend({ nodeId: 'test-node-1' }));
    assert.equal(backend.kind, 'local-posix');

    const lease1 = backend.acquire({ cwd: repo, owner: 'GEMINI' });
    assert.ok(lease1.fencingToken >= 1);
    assert.equal(lease1.nodeId, 'test-node-1');

    const st = backend.status({ cwd: repo });
    assert.equal(st.backend, 'local-posix');
    assert.equal(st.fencingToken, lease1.fencingToken);

    const renewed = backend.renew({ cwd: repo, token: lease1.token, fencingToken: lease1.fencingToken });
    assert.equal(renewed.ok, true);
    assert.equal(renewed.reason, 'RENEWED');

    // Stale fencing token renewal must be rejected
    const staleRenew = backend.renew({ cwd: repo, token: lease1.token, fencingToken: lease1.fencingToken - 1 });
    assert.equal(staleRenew.ok, false);

    assert.equal(backend.release({ cwd: repo, token: lease1.token, fencingToken: lease1.fencingToken }), true);
    assert.equal(backend.status({ cwd: repo }), null);

    // Second acquire gets strictly higher fencingToken
    const lease2 = backend.acquire({ cwd: repo, owner: 'CODEX' });
    assert.ok(lease2.fencingToken > lease1.fencingToken);
    assert.equal(lease2.release(), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('LB2: validateFencingToken enforces monotonic CAS and rejects stale split-brain epochs', () => {
  assert.equal(validateFencingToken(5, 5).ok, true);
  assert.equal(validateFencingToken(5, 6).nextEpoch, 7);
  const stale = validateFencingToken(5, 4);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'STALE_FENCING_TOKEN');
  assert.equal(validateFencingToken(5, 0).reason, 'INVALID_INCOMING_EPOCH');
});

test('VN5+LB3: regression suite for temporal causality, disabled adapters, git subdirs, fair exploration, and fail-closed release', () => {
  const nowIso = '2026-12-28T20:00:00.000Z';
  const nowMs = Date.parse(nowIso);

  // Temporal causality + taskId scoping:
  // 1) CANDIDATE_CHANGED BEFORE a REJECT must not credit trueCatch;
  // 2) Distinct tasks (task-a vs task-b) sharing the SAME hash H1 must never cross-credit or cause falsePositive.
  const events = [
    { eventType: 'CANDIDATE_CHANGED', seq: 1, timestamp: nowIso, taskId: 'task-a', baseRevision: 'A', candidateHash: 'B', actor: 'worktree' },
    { eventType: 'AUDIT_VERDICT', seq: 2, timestamp: nowIso, taskId: 'task-a', candidateHash: 'A', actor: 'codex', family: 'openai', verdict: 'REJECT' },
    { eventType: 'AUDIT_VERDICT', seq: 3, timestamp: nowIso, taskId: 'task-b', candidateHash: 'A', actor: 'minimax', family: 'minimax', verdict: 'PASS' },
    { eventType: 'CANDIDATE_CHANGED', seq: 4, timestamp: nowIso, taskId: 'task-b', baseRevision: 'A', candidateHash: 'B2', actor: 'worktree' },
  ];
  const res = analyzeLedgerEvents(events, { repoRoot: '/tmp/agent-governor', nowMs });
  assert.equal(res.byAdapter.get('codex').raw.trueCatches, 0);
  assert.equal(res.byAdapter.get('codex').raw.falsePositives, 0);
  assert.equal(res.byAdapter.get('codex').raw.pendingVetoes, 1);
  assert.equal(res.byAdapter.get('minimax').raw.escapedBugs, 0);
  assert.equal(res.byAdapter.get('minimax').raw.cleanPasses, 1);

  // Adapter outside activeAdapters (or enabled: false) must never be recommended;
  // multiple cold-start candidates must rotate by seed
  const repo = makeTempGitRepo('ag-vn-reg-');
  const subDir = join(repo, 'src');
  mkdirSync(subDir, { recursive: true });
  try {
    const ledgerDir = join(repo, '.git', 'brain-coordinator');
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(
      join(ledgerDir, 'task-ledger.jsonl'),
      JSON.stringify({ eventType: 'AUDIT_VERDICT', seq: 1, timestamp: nowIso, candidateHash: 'X1', actor: 'codex', family: 'openai', verdict: 'PASS' }) + '\n',
    );
    // Reading from subdirectory must still find the ledger via coordinator.project()
    const subBoard = buildEmpiricalLeaderboard({
      repoRoots: [subDir],
      nowMs,
      policy: {
        activeAdapters: ['codex', 'coldA', 'coldB'],
        adapters: {
          freeInactive: { family: 'mistral', costTier: 'free-cli', enabled: true },
          freeDisabled: { family: 'google', costTier: 'free-cli', enabled: false },
          codex: { family: 'openai', costTier: 'subscription', enabled: true },
          coldA: { family: 'deepseek', costTier: 'api-low', enabled: true },
          coldB: { family: 'kimi', costTier: 'subscription', enabled: true },
        },
      },
      health: { adapters: {} },
    });
    assert.equal(subBoard.totalEvents, 1);
    const rec = recommendForDomain(subBoard, 'general', { optimizeFor: 'efficiency', exploreRate: 0 });
    assert.notEqual(rec.adapter, 'freeDisabled');
    assert.notEqual(rec.adapter, 'freeInactive');

    const exp1 = recommendForDomain(subBoard, 'general', { exploreRate: 0.2, exploreSeed: 0.01 });
    const exp2 = recommendForDomain(subBoard, 'general', { exploreRate: 0.2, exploreSeed: 0.19 });
    assert.equal(exp1.mode, 'explore');
    assert.equal(exp2.mode, 'explore');
    assert.notEqual(exp1.adapter, exp2.adapter);

    // LockBackend.acquire() pins absolute root and release() refuses missing fencingToken even if force is passed
    const backend = createLocalPosixBackend({ nodeId: 'reg-node' });
    const lease = backend.acquire({ cwd: subDir, owner: 'GEMINI' });
    assert.ok(lease.root && lease.root.endsWith(repo.split('/').pop()));
    assert.equal(backend.release({ cwd: repo, token: lease.token, force: true }), false);
    assert.ok(backend.status({ cwd: repo }) !== null);
    assert.equal(lease.release(), true);

    // Read-only invariant: scanning a repo without a ledger must NEVER create .git/brain-coordinator
    const cleanRepo = makeTempGitRepo('ag-vn-readonly-');
    try {
      const cleanBoard = buildEmpiricalLeaderboard({ repoRoots: [cleanRepo], nowMs, policy: { adapters: {} }, health: { adapters: {} } });
      assert.equal(cleanBoard.totalEvents, 0);
      assert.equal(existsSync(join(cleanRepo, '.git', 'brain-coordinator')), false);
    } finally {
      rmSync(cleanRepo, { recursive: true, force: true });
    }
    // Overflow safety on validateFencingToken
    assert.equal(validateFencingToken(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).ok, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('VN6+LB4+AD1: Phase 2 fallback queue (quota/privacy/quarantine), LockBackend.publish CAS, Vibe concrete-model preference, and local runtime loopback guard', async () => {
  const nowIso = '2026-12-28T20:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const futureIso = '2026-12-28T23:00:00.000Z';

  // Capability fingerprint changes when driverVersion or effort changes
  const fp1 = computeCapabilityFingerprint({ adapter: 'dsh', model: 'pro.yml', effort: 'high', driverVersion: '0.3.0' });
  const fp2 = computeCapabilityFingerprint({ adapter: 'dsh', model: 'pro.yml', effort: 'high', driverVersion: '0.4.0-rc.1' });
  assert.notEqual(fp1, fp2);

  // Lifecycle state transitions
  assert.equal(deriveLifecycleState({ driverProbe: { invariantsOk: false } }), 'QUARANTINED');
  assert.equal(deriveLifecycleState({ driverProbe: { invariantsOk: true, versionDrifted: true } }), 'PROBATION');
  assert.equal(deriveLifecycleState({ healthEntry: { consecutiveFailures: 3 } }), 'DEGRADED');
  assert.equal(deriveLifecycleState({ healthEntry: { consecutiveFailures: 0 }, coldStart: false }), 'QUALIFIED');

  // Fallback queue eliminates quota-exhausted, privacy-blocked, and quarantined adapters
  const repo = makeTempGitRepo('ag-p2-');
  try {
    const board = buildEmpiricalLeaderboard({
      repoRoots: [repo],
      nowMs,
      policy: {
        privacy: { allowExternalApi: false },
        activeAdapters: ['quotaHit', 'extBlocked', 'quarantined', 'healthy1', 'healthy2'],
        adapters: {
          quotaHit: { family: 'openai', costTier: 'subscription', privacy: 'local-cli', enabled: true },
          extBlocked: { family: 'meta', costTier: 'free-cli', privacy: 'external-api', enabled: true },
          quarantined: { family: 'mistral', costTier: 'free-cli', privacy: 'local-cli', enabled: true },
          healthy1: { family: 'minimax', costTier: 'subscription', privacy: 'local-cli', enabled: true },
          healthy2: { family: 'deepseek', costTier: 'api-low', privacy: 'local-cli', enabled: true },
        },
      },
      health: {
        adapters: {
          quotaHit: { successes: 10, failures: 1, reliabilityPrior: 0.95, quotaRefreshAt: futureIso },
          quarantined: { successes: 1, failures: 6, consecutiveFailures: 6, reliabilityPrior: 0.3 },
          healthy1: { successes: 10, failures: 0, reliabilityPrior: 0.95 },
          healthy2: { successes: 5, failures: 0, reliabilityPrior: 0.9 },
        },
      },
    });
    const fb = buildFallbackOrder(board, 'general', { optimizeFor: 'efficiency', nowMs });
    assert.deepEqual(fb.candidates.map((c) => c.adapter), ['healthy1', 'healthy2']);

    // Uninstalled drivers (via probe OR generic-cli missing binary without probe) are excluded from fallbackOrder
    const uninstalledBoard = buildEmpiricalLeaderboard({
      repoRoots: [repo],
      nowMs,
      policy: {
        activeAdapters: ['healthy1', 'missingBin', 'customMissingCli'],
        adapters: {
          healthy1: { family: 'minimax', costTier: 'subscription', privacy: 'local-cli', enabled: true },
          missingBin: { family: 'openai', costTier: 'subscription', privacy: 'local-cli', enabled: true },
          customMissingCli: { app: 'generic-cli', bin: 'nonexistent-custom-auditor-xyz', family: 'custom', costTier: 'free-cli', privacy: 'local-cli', enabled: true },
        },
      },
      health: { adapters: {} },
      driverProbes: {
        healthy1: { installed: true, cliVersion: '0.9.2', versionDrifted: false, invariantsOk: true },
        missingBin: { installed: false, cliVersion: 'unknown', versionDrifted: false, invariantsOk: true },
        customMissingCli: { installed: true, cliVersion: '0.0.1', versionDrifted: false, invariantsOk: true },
      },
    });
    const fbInstalled = buildFallbackOrder(uninstalledBoard, 'general', { nowMs });
    assert.deepEqual(fbInstalled.candidates.map((c) => c.adapter), ['healthy1']);
    assert.equal(uninstalledBoard.overall.find((r) => r.adapter === 'customMissingCli')?.installed, false);

    // LockBackend.publish() enforces fencing token + Git Ref CAS
    const backend = createLocalPosixBackend({ nodeId: 'p2-node' });
    const lease = backend.acquire({ cwd: repo, owner: 'GEMINI' });
    const badRev = backend.publish({
      cwd: repo,
      token: lease.token,
      fencingToken: lease.fencingToken,
      expectedRevision: 'deadbeef',
    });
    assert.equal(badRev.ok, false);
    assert.equal(badRev.reason, 'REVISION_MISMATCH');

    let executed = false;
    const okPub = backend.publish({
      cwd: repo,
      token: lease.token,
      fencingToken: lease.fencingToken,
      action: () => {
        executed = true;
        return 'ok';
      },
    });
    assert.equal(okPub.ok, true);
    assert.equal(executed, true);
    assert.equal(lease.release(), true);

    // Vibe catalog prefers concrete versioned models over legacy *-latest aliases
    const vibeModels = [
      { id: 'mistral-medium-latest' },
      { id: 'mistral-5-0-flash' },
      { id: 'mistral-large-4-0' },
      { id: 'mistral-5-0-nano' },
    ];
    assert.equal(resolveVibeFromCatalog(vibeModels, 'frontier'), 'mistral-large-4-0');
    assert.equal(resolveVibeFromCatalog(vibeModels, 'standard'), 'mistral-5-0-flash');
    assert.equal(resolveVibeFromCatalog(vibeModels, 'reflex'), 'mistral-5-0-nano');

    // Local runtime adapter hard-blocks non-loopback hosts (clear BRAIN_AUDITOR_DEPTH so it passes inside governed auditor runs too)
    const prevDepth = process.env.BRAIN_AUDITOR_DEPTH;
    delete process.env.BRAIN_AUDITOR_DEPTH;
    try {
      await assert.rejects(
        () => invokeAdapter('ollama', { app: 'ollama', baseUrl: 'http://192.168.1.50:11434' }, { mode: 'council', root: repo, prompt: 'hi' }),
        /LOCAL_FIRST_VIOLATION/,
      );
    } finally {
      if (prevDepth !== undefined) process.env.BRAIN_AUDITOR_DEPTH = prevDepth;
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
