import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  clearQuotaGovernorAdapter,
  completeQuotaCall,
  loadQuotaGovernorState,
  markQuotaExhausted,
  recordQuotaInvalidation,
  reserveQuotaCall,
} from '../src/brain/quota-governor.mjs';
import {
  buildHostState,
  loadRecordedQuotas,
  setAdapterQuota,
} from '../src/brain/host-state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeGov() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-qg-'));
  const gov = path.join(root, '.agent-governor');
  fs.mkdirSync(gov, { recursive: true, mode: 0o700 });
  return { root, gov };
}

function waitForFile(file, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${file}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function spawnChild(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('QG1: reservation lifecycle reconciles success/failure/invalidation and preserves one-call budget', () => {
  const { root, gov } = makeGov();
  try {
    const quotaUpdatedAt = '2026-12-29T12:00:00.000Z';
    const nowMs = Date.UTC(2026, 11, 29, 12, 1, 0);
    const first = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt,
      owner: 'test-first',
      nowMs,
      governorHome: gov,
    });
    assert.equal(first.allowed, true);
    assert.ok(first.token);

    const blocked = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt,
      owner: 'test-second',
      nowMs: nowMs + 100,
      governorHome: gov,
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'QUOTA_GOVERNOR_CALL_BUDGET_EXHAUSTED');

    const failed = completeQuotaCall('codex', first.token, { outcome: 'failed', nowMs: nowMs + 200, governorHome: gov });
    assert.equal(failed.reconciled, true);
    assert.equal(failed.callsFailed, 1);
    assert.equal(failed.windowConsumed, 0, 'a failed call must release its reserved slot');

    const retry = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt,
      owner: 'test-retry',
      nowMs: nowMs + 300,
      governorHome: gov,
    });
    assert.equal(retry.allowed, true, 'a failed reservation must not consume the one-call budget');
    const success = completeQuotaCall('codex', retry.token, { outcome: 'success', nowMs: nowMs + 400, governorHome: gov });
    assert.equal(success.reconciled, true);
    assert.equal(success.callsSucceeded, 1);
    assert.equal(success.windowConsumed, 1);

    const afterSpend = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt,
      owner: 'test-after-spend',
      nowMs: nowMs + 500,
      governorHome: gov,
    });
    assert.equal(afterSpend.allowed, false);
    assert.equal(afterSpend.reason, 'QUOTA_GOVERNOR_CALL_BUDGET_EXHAUSTED');

    const staleSnapshot = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt: '2026-12-29T11:00:00.000Z',
      owner: 'test-stale-snapshot',
      nowMs: nowMs + 550,
      governorHome: gov,
    });
    assert.equal(staleSnapshot.allowed, false, 'an older quota snapshot must not reset the consumed window');
    assert.equal(staleSnapshot.reason, 'QUOTA_GOVERNOR_CALL_BUDGET_EXHAUSTED');
    assert.equal(loadQuotaGovernorState({ governorHome: gov }).adapters.codex.windowConsumed, 1);

    const newerSnapshot = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt: '2026-12-29T13:00:00.000Z',
      owner: 'test-new-snapshot',
      nowMs: nowMs + 560,
      governorHome: gov,
    });
    assert.equal(newerSnapshot.allowed, true, 'a newer provider snapshot must start a fresh budget window');
    completeQuotaCall('codex', newerSnapshot.token, { outcome: 'failed', nowMs: nowMs + 570, governorHome: gov });

    const invalidated = recordQuotaInvalidation('codex', {
      reason: 'WORKTREE_CHANGED_DURING_AUDIT',
      revision: 'rev-1',
      nowMs: nowMs + 600,
      governorHome: gov,
    });
    assert.equal(invalidated.recorded, true);
    assert.equal(invalidated.callsInvalidated, 1);
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.equal(state.adapters.codex.callsInvalidated, 1);
    assert.equal(state.adapters.codex.lastInvalidationReason, 'WORKTREE_CHANGED_DURING_AUDIT');
    assert.equal(state.adapters.codex.activeReservations, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG2: two OS processes racing for a one-call quota cannot both reserve it', async () => {
  const { root, gov } = makeGov();
  try {
    const nowMs = Date.UTC(2026, 11, 29, 13, 0, 0);
    setAdapterQuota('codex', { callsRemaining: 1, source: 'operator-recorded' }, { governorHome: gov, nowMs });
    const recorded = loadRecordedQuotas({ quotasPath: path.join(gov, 'quotas.json') });
    const quotaUpdatedAt = recorded.adapters.codex.updatedAt;
    const scriptPath = path.join(root, 'race.mjs');
    const startFile = path.join(root, 'start');
    const qgUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'brain', 'quota-governor.mjs')).href;
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        `import { reserveQuotaCall, completeQuotaCall } from ${JSON.stringify(qgUrl)};`,
        'fs.writeFileSync(process.env.READY_FILE, "ready");',
        'while (!fs.existsSync(process.env.START_FILE)) await new Promise((r) => setTimeout(r, 10));',
        'const res = reserveQuotaCall("codex", {',
        '  callsRemaining: 1,',
        '  quotaUpdatedAt: process.env.QUOTA_UPDATED_AT,',
        '  owner: "race-" + process.pid,',
        '});',
        'if (res.allowed && res.token) completeQuotaCall("codex", res.token, { outcome: "success" });',
        'process.stdout.write(JSON.stringify(res));',
      ].join('\n') + '\n',
    );
    const envA = {
      AGENT_GOVERNOR_HOME: gov,
      START_FILE: startFile,
      READY_FILE: path.join(root, 'ready-a'),
      QUOTA_UPDATED_AT: quotaUpdatedAt,
    };
    const envB = { ...envA, READY_FILE: path.join(root, 'ready-b') };
    const childA = spawnChild(scriptPath, envA);
    const childB = spawnChild(scriptPath, envB);
    await Promise.all([waitForFile(envA.READY_FILE), waitForFile(envB.READY_FILE)]);
    fs.writeFileSync(startFile, 'go');
    const [a, b] = await Promise.all([childA, childB]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const resultA = JSON.parse(a.stdout);
    const resultB = JSON.parse(b.stdout);
    const allowed = [resultA, resultB].filter((r) => r.allowed);
    const denied = [resultA, resultB].filter((r) => !r.allowed);
    assert.equal(allowed.length, 1, 'exactly one OS process may reserve the single remaining call');
    assert.equal(denied.length, 1);
    assert.equal(denied[0].reason, 'QUOTA_GOVERNOR_CALL_BUDGET_EXHAUSTED');
    assert.ok(allowed[0].token);
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.equal(state.adapters.codex.windowConsumed, 1);
    assert.equal(state.adapters.codex.callsSucceeded, 1);
    assert.equal(state.adapters.codex.activeReservations, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG3: QUOTA_EXHAUSTED blocks until reset and expired leases release concurrency', () => {
  const { root, gov } = makeGov();
  try {
    const baseMs = Date.UTC(2026, 11, 29, 14, 0, 0);
    const first = reserveQuotaCall('dsh', {
      callsRemaining: 5,
      quotaUpdatedAt: 'snap-1',
      nowMs: baseMs,
      governorHome: gov,
    });
    assert.equal(first.allowed, true);
    assert.equal(completeQuotaCall('dsh', first.token, { outcome: 'failed', nowMs: baseMs + 100, governorHome: gov }).reconciled, true);
    const marked = markQuotaExhausted('dsh', {
      until: new Date(baseMs + 5000).toISOString(),
      errorClass: 'QUOTA_EXHAUSTED',
      reason: 'usage limit reset at test timestamp',
      nowMs: baseMs + 200,
      governorHome: gov,
    });
    assert.equal(marked.recorded, true);
    const blocked = reserveQuotaCall('dsh', {
      callsRemaining: 5,
      quotaUpdatedAt: 'snap-1',
      nowMs: baseMs + 1000,
      governorHome: gov,
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'QUOTA_GOVERNOR_EXHAUSTED');
    const afterReset = reserveQuotaCall('dsh', {
      callsRemaining: 5,
      quotaUpdatedAt: 'snap-1',
      nowMs: baseMs + 6000,
      governorHome: gov,
    });
    assert.equal(afterReset.allowed, true, 'the breaker must clear after the recorded reset');

    const lease = reserveQuotaCall('minimax', {
      callsRemaining: 5,
      maxConcurrent: 1,
      quotaUpdatedAt: 'snap-2',
      ttlMs: 1000,
      nowMs: baseMs + 10_000,
      governorHome: gov,
    });
    assert.equal(lease.allowed, true);
    const busy = reserveQuotaCall('minimax', {
      callsRemaining: 5,
      maxConcurrent: 1,
      quotaUpdatedAt: 'snap-2',
      ttlMs: 1000,
      nowMs: baseMs + 10_500,
      governorHome: gov,
    });
    assert.equal(busy.allowed, false);
    assert.equal(busy.reason, 'QUOTA_GOVERNOR_CONCURRENCY_EXCEEDED');
    const recovered = reserveQuotaCall('minimax', {
      callsRemaining: 5,
      maxConcurrent: 1,
      quotaUpdatedAt: 'snap-2',
      ttlMs: 1000,
      nowMs: baseMs + 12_000,
      governorHome: gov,
    });
    assert.equal(recovered.allowed, true, 'an expired lease must release concurrency for the next caller');
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.ok(state.adapters.minimax.reservationsExpired >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG4: host-state exposes governor budget/breaker, alerts, and validates quota inputs', () => {
  const { root, gov } = makeGov();
  try {
    const baseMs = Date.UTC(2026, 11, 29, 15, 0, 0);
    fs.writeFileSync(
      path.join(gov, 'policy.json'),
      JSON.stringify({
        version: 2,
        activeAdapters: ['codex', 'dsh'],
        roles: { executor: 'codex', auditor: 'dsh', arbiter: 'minimax' },
      }),
      { mode: 0o600 },
    );
    setAdapterQuota(
      'codex',
      { callsRemaining: 2, maxConcurrent: 1, windowKind: '5h', source: 'operator-recorded' },
      { governorHome: gov, nowMs: baseMs },
    );
    setAdapterQuota(
      'dsh',
      { callsRemaining: 0, windowKind: '5h', source: 'operator-recorded' },
      { governorHome: gov, nowMs: baseMs },
    );
    const recorded = loadRecordedQuotas({ quotasPath: path.join(gov, 'quotas.json') });
    assert.equal(recorded.adapters.codex.callsRemaining, 2);
    assert.equal(recorded.adapters.codex.maxConcurrent, 1);
    assert.equal(recorded.adapters.codex.verified, true);
    assert.throws(
      () => setAdapterQuota('codex', { callsRemaining: -1 }, { governorHome: gov, nowMs: baseMs }),
      /callsRemaining/i,
    );
    assert.throws(
      () => setAdapterQuota('codex', { callsRemaining: 1.5 }, { governorHome: gov, nowMs: baseMs }),
      /callsRemaining/i,
    );
    assert.throws(
      () => setAdapterQuota('codex', { maxConcurrent: 0 }, { governorHome: gov, nowMs: baseMs }),
      /maxConcurrent/i,
    );

    const reservation = reserveQuotaCall('codex', {
      callsRemaining: 2,
      maxConcurrent: 1,
      quotaUpdatedAt: recorded.adapters.codex.updatedAt,
      nowMs: baseMs + 1000,
      governorHome: gov,
    });
    assert.equal(reservation.allowed, true);
    const live = buildHostState({ governorHome: gov, nowMs: baseMs + 2000 });
    assert.equal(live.adapters.codex.quotaGovernor.activeReservations, 1);
    assert.equal(live.adapters.codex.quotaGovernor.callsRemaining, 2);
    assert.equal(live.adapters.codex.quotaGovernor.maxConcurrent, 1);
    assert.equal(live.adapters.codex.effectiveAvailable, true);
    assert.equal(live.adapters.dsh.effectiveAvailable, false, 'callsRemaining=0 must be treated as exhausted');
    assert.ok(live.alerts.some((a) => a.adapterId === 'dsh' && a.code === 'QUOTA_EXHAUSTED'));

    markQuotaExhausted('codex', {
      until: new Date(baseMs + 3600_000).toISOString(),
      reason: 'provider quota hit',
      nowMs: baseMs + 3000,
      governorHome: gov,
    });
    const blocked = buildHostState({ governorHome: gov, nowMs: baseMs + 4000 });
    assert.equal(blocked.adapters.codex.effectiveAvailable, false);
    const route = blocked.routing.rankedAdapters.find((a) => a.id === 'codex');
    assert.equal(route.priority, 99);
    assert.equal(route.note, 'quota-governor-exhausted');
    assert.ok(blocked.alerts.some((a) => a.adapterId === 'codex' && a.code === 'QUOTA_GOVERNOR_EXHAUSTED'));
    assert.equal(clearQuotaGovernorAdapter('codex', { governorHome: gov }).cleared, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG5: invokeAdapter enforces the shared one-call budget before spawning a provider process', async () => {
  const { root, gov } = makeGov();
  try {
    const fakeBinDir = path.join(root, '.local', 'bin');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    const callsLog = path.join(root, 'codex-calls.log');
    fs.writeFileSync(
      path.join(fakeBinDir, 'codex'),
      [
        '#!' + process.execPath,
        'import fs from "node:fs";',
        'fs.readFileSync(0, "utf8");',
        `fs.appendFileSync(${JSON.stringify(callsLog)}, "call\\n");`,
        'process.stdout.write("VERDICT: PASS\\n");',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const nowMs = Date.UTC(2026, 11, 29, 16, 0, 0);
    setAdapterQuota('codex', { callsRemaining: 1, source: 'operator-recorded' }, { governorHome: gov, nowMs });
    const scriptPath = path.join(root, 'invoke.mjs');
    const startFile = path.join(root, 'start');
    const adaptersUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'brain', 'adapters.mjs')).href;
    fs.writeFileSync(
      scriptPath,
      [
        `import { invokeAdapter } from ${JSON.stringify(adaptersUrl)};`,
        'import fs from "node:fs";',
        'fs.writeFileSync(process.env.READY_FILE, "ready");',
        'while (!fs.existsSync(process.env.START_FILE)) await new Promise((r) => setTimeout(r, 10));',
        'const spec = { id: "codex", app: "codex", family: "openai", model: "gpt-test", capabilities: { write: true, read: true } };',
        'try {',
        '  const output = await invokeAdapter("codex", spec, { mode: "audit", root: process.env.REPO_ROOT, prompt: "review", tier: "reflex" });',
        '  process.stdout.write(JSON.stringify({ ok: true, output }));',
        '} catch (err) {',
        '  process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err), errorClass: err?.errorClass || null, quotaGovernorDenied: Boolean(err?.quotaGovernorDenied) }));',
        '}',
      ].join('\n') + '\n',
    );
    const envA = {
      HOME: root,
      AGENT_GOVERNOR_HOME: gov,
      START_FILE: startFile,
      READY_FILE: path.join(root, 'ready-a'),
      REPO_ROOT: repo,
    };
    const envB = { ...envA, READY_FILE: path.join(root, 'ready-b') };
    const childA = spawnChild(scriptPath, envA);
    const childB = spawnChild(scriptPath, envB);
    await Promise.all([waitForFile(envA.READY_FILE), waitForFile(envB.READY_FILE)]);
    fs.writeFileSync(startFile, 'go');
    const [a, b] = await Promise.all([childA, childB]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const resultA = JSON.parse(a.stdout);
    const resultB = JSON.parse(b.stdout);
    const ok = [resultA, resultB].filter((r) => r.ok);
    const denied = [resultA, resultB].filter((r) => !r.ok);
    assert.equal(ok.length, 1, 'only one process may invoke the provider');
    assert.equal(denied.length, 1);
    assert.equal(denied[0].quotaGovernorDenied, true);
    assert.equal(denied[0].errorClass, 'QUOTA_GOVERNOR_CALL_BUDGET_EXHAUSTED');
    assert.match(ok[0].output, /VERDICT: PASS/);
    const spawnedCalls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(spawnedCalls.length, 1, 'the denied process must not spawn the provider binary');
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.equal(state.adapters.codex.callsSucceeded, 1);
    assert.equal(state.adapters.codex.windowConsumed, 1);
    assert.equal(state.adapters.codex.activeReservations, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG6: a corrupt governor ledger fails closed instead of silently dropping reservations', () => {
  const { root, gov } = makeGov();
  try {
    fs.writeFileSync(path.join(gov, 'quota-governor.json'), '{CORRUPT_JSON', { mode: 0o600 });
    const denied = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt: 'snap',
      nowMs: Date.UTC(2026, 11, 29, 17, 0, 0),
      governorHome: gov,
    });
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, 'QUOTA_GOVERNOR_LEDGER_UNREADABLE');
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.match(state.readError || '', /QUOTA_GOVERNOR_READ_FAILED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG7: CLI host-state set-quota accepts --calls and --max-concurrent', () => {
  const { root, gov } = makeGov();
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'src', 'cli.mjs'), 'brain', 'host-state', 'set-quota', 'codex', '--calls', '2', '--max-concurrent', '1'],
      {
        env: { ...process.env, HOME: root, AGENT_GOVERNOR_HOME: gov },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.updated.quota.callsRemaining, 2);
    assert.equal(parsed.updated.quota.maxConcurrent, 1);
    assert.equal(parsed.updated.quota.verified, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG8: a lease owned by a dead process is reclaimed before its TTL expires', () => {
  const { root, gov } = makeGov();
  try {
    const scriptPath = path.join(root, 'reserve-then-die.mjs');
    const qgUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'brain', 'quota-governor.mjs')).href;
    fs.writeFileSync(
      scriptPath,
      [
        `import { reserveQuotaCall } from ${JSON.stringify(qgUrl)};`,
        'const res = reserveQuotaCall("codex", {',
        '  callsRemaining: 1,',
        '  quotaUpdatedAt: "snap-dead-pid",',
        '  ttlMs: 30 * 60 * 1000,',
        '  owner: "doomed-process",',
        '});',
        'process.stdout.write(JSON.stringify(res));',
      ].join('\n') + '\n',
    );
    const child = spawnSync(process.execPath, [scriptPath], {
      env: { ...process.env, HOME: root, AGENT_GOVERNOR_HOME: gov },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const childResult = JSON.parse(child.stdout);
    assert.equal(childResult.allowed, true);
    const recovered = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt: 'snap-dead-pid',
      owner: 'next-process',
      nowMs: Date.now() + 10,
      governorHome: gov,
    });
    assert.equal(recovered.allowed, true, 'a crashed owner must not hold the one-call budget for 30 minutes');
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.equal(state.adapters.codex.windowConsumed, 0);
    assert.ok(state.adapters.codex.reservationsExpired >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG9: host-state reflects budget exhaustion and clears stale ledger windows after set-quota', () => {
  const { root, gov } = makeGov();
  try {
    const baseMs = Date.UTC(2026, 11, 29, 18, 0, 0);
    fs.writeFileSync(
      path.join(gov, 'policy.json'),
      JSON.stringify({
        version: 2,
        activeAdapters: ['codex'],
        roles: { executor: 'codex', auditor: 'dsh', arbiter: 'minimax' },
      }),
      { mode: 0o600 },
    );
    setAdapterQuota(
      'codex',
      { callsRemaining: 1, windowKind: '5h', source: 'operator-recorded' },
      { governorHome: gov, nowMs: baseMs },
    );
    const recorded = loadRecordedQuotas({ quotasPath: path.join(gov, 'quotas.json') });
    const reservation = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt: recorded.adapters.codex.updatedAt,
      nowMs: baseMs + 1000,
      governorHome: gov,
    });
    assert.equal(reservation.allowed, true);
    completeQuotaCall('codex', reservation.token, { outcome: 'success', nowMs: baseMs + 2000, governorHome: gov });

    const exhausted = buildHostState({ governorHome: gov, nowMs: baseMs + 3000 });
    assert.equal(exhausted.adapters.codex.quotaGovernor.windowConsumed, 1);
    assert.equal(exhausted.adapters.codex.quotaGovernor.budgetExhausted, true);
    assert.equal(exhausted.adapters.codex.effectiveAvailable, false);
    const exhaustedRoute = exhausted.routing.rankedAdapters.find((a) => a.id === 'codex');
    assert.equal(exhaustedRoute.priority, 99);
    assert.equal(exhaustedRoute.note, 'quota-governor-budget-exhausted');
    assert.ok(exhausted.alerts.some((a) => a.adapterId === 'codex' && a.code === 'QUOTA_GOVERNOR_BUDGET_EXHAUSTED'));

    setAdapterQuota(
      'codex',
      { callsRemaining: 5, windowKind: '5h', source: 'operator-recorded' },
      { governorHome: gov, nowMs: baseMs + 5000 },
    );
    const refreshed = buildHostState({ governorHome: gov, nowMs: baseMs + 6000 });
    assert.equal(refreshed.adapters.codex.quotaGovernor.callsRemaining, 5);
    assert.equal(refreshed.adapters.codex.quotaGovernor.windowConsumed, 0);
    assert.equal(refreshed.adapters.codex.quotaGovernor.budgetExhausted, false);
    assert.equal(refreshed.adapters.codex.effectiveAvailable, true);
    assert.equal(
      refreshed.alerts.some((a) => a.adapterId === 'codex' && a.code === 'QUOTA_GOVERNOR_BUDGET_EXHAUSTED'),
      false,
      'a fresh set-quota snapshot must not be shown as exhausted because of the previous ledger window',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG10: QUOTA_EXHAUSTED opens the governor breaker even when no call budget is configured', () => {
  const { root, gov } = makeGov();
  try {
    const fakeBinDir = path.join(root, '.local', 'bin');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, 'codex'),
      [
        '#!' + process.execPath,
        'process.stderr.write("Error: You have hit your weekly usage limit. Your quota refreshes on 2030-01-01T00:00:00.000Z\\n");',
        'process.exit(1);',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const scriptPath = path.join(root, 'invoke-error.mjs');
    const adaptersUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'brain', 'adapters.mjs')).href;
    fs.writeFileSync(
      scriptPath,
      [
        `import { invokeAdapter } from ${JSON.stringify(adaptersUrl)};`,
        'const spec = { id: "codex", app: "codex", family: "openai", model: "gpt-test", capabilities: { write: true, read: true } };',
        'try {',
        '  await invokeAdapter("codex", spec, { mode: "audit", root: process.env.REPO_ROOT, prompt: "review", tier: "reflex" });',
        '  process.stdout.write(JSON.stringify({ ok: true }));',
        '} catch (err) {',
        '  process.stdout.write(JSON.stringify({ ok: false, errorClass: err?.errorClass || null, quotaExhausted: Boolean(err?.quotaExhausted) }));',
        '}',
      ].join('\n') + '\n',
    );
    const child = spawnSync(process.execPath, [scriptPath], {
      env: { ...process.env, HOME: root, AGENT_GOVERNOR_HOME: gov, REPO_ROOT: repo },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.errorClass, 'QUOTA_EXHAUSTED');
    assert.equal(result.quotaExhausted, true);
    const state = loadQuotaGovernorState({ governorHome: gov });
    assert.ok(state.adapters.codex?.exhaustedUntil, 'the governor must persist the QUOTA_EXHAUSTED breaker');
    assert.equal(state.adapters.codex.lastErrorClass, 'QUOTA_EXHAUSTED');
    const blocked = reserveQuotaCall('codex', { nowMs: Date.now() + 1000, governorHome: gov });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'QUOTA_GOVERNOR_EXHAUSTED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG11: corrupt quotas fail closed; an expired resetAt clears callsRemaining=0', () => {
  const { root, gov } = makeGov();
  try {
    const fakeBinDir = path.join(root, '.local', 'bin');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    const callsLog = path.join(root, 'codex-calls.log');
    fs.writeFileSync(
      path.join(fakeBinDir, 'codex'),
      [
        '#!' + process.execPath,
        'import fs from "node:fs";',
        'fs.readFileSync(0, "utf8");',
        `fs.appendFileSync(${JSON.stringify(callsLog)}, "call\\n");`,
        'process.stdout.write("VERDICT: PASS\\n");',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const scriptPath = path.join(root, 'invoke.mjs');
    const adaptersUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'brain', 'adapters.mjs')).href;
    fs.writeFileSync(
      scriptPath,
      [
        `import { invokeAdapter } from ${JSON.stringify(adaptersUrl)};`,
        'const spec = { id: "codex", app: "codex", family: "openai", model: "gpt-test", capabilities: { write: true, read: true } };',
        'try {',
        '  const output = await invokeAdapter("codex", spec, { mode: "audit", root: process.env.REPO_ROOT, prompt: "review", tier: "reflex" });',
        '  process.stdout.write(JSON.stringify({ ok: true, output }));',
        '} catch (err) {',
        '  process.stdout.write(JSON.stringify({ ok: false, errorClass: err?.errorClass || null, message: String(err?.message || err) }));',
        '}',
      ].join('\n') + '\n',
    );
    const env = { ...process.env, HOME: root, AGENT_GOVERNOR_HOME: gov, REPO_ROOT: repo };
    fs.writeFileSync(path.join(gov, 'quotas.json'), '{CORRUPT_JSON', { mode: 0o600 });
    const corrupt = spawnSync(process.execPath, [scriptPath], { env, encoding: 'utf8' });
    assert.equal(corrupt.status, 0, corrupt.stderr);
    const corruptResult = JSON.parse(corrupt.stdout);
    assert.equal(corruptResult.ok, false);
    assert.equal(corruptResult.errorClass, 'QUOTA_RECORD_UNREADABLE');
    assert.equal(fs.existsSync(callsLog), false, 'a corrupt quota record must not spawn the provider');

    fs.rmSync(path.join(gov, 'quotas.json'), { force: true });
    setAdapterQuota(
      'codex',
      {
        callsRemaining: 0,
        resetAt: new Date(Date.now() - 60_000).toISOString(),
        windowKind: '5h',
        source: 'operator-recorded',
      },
      { governorHome: gov },
    );
    const reset = spawnSync(process.execPath, [scriptPath], { env, encoding: 'utf8' });
    assert.equal(reset.status, 0, reset.stderr);
    const resetResult = JSON.parse(reset.stdout);
    assert.equal(resetResult.ok, true, 'a past resetAt must replenish callsRemaining=0 instead of blocking forever');
    assert.match(resetResult.output, /VERDICT: PASS/);
    assert.equal(fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QG12: host-state ignores expired reservations when computing governor availability', () => {
  const { root, gov } = makeGov();
  try {
    const baseMs = Date.UTC(2026, 11, 29, 19, 0, 0);
    fs.writeFileSync(
      path.join(gov, 'policy.json'),
      JSON.stringify({
        version: 2,
        activeAdapters: ['codex'],
        roles: { executor: 'codex', auditor: 'dsh', arbiter: 'minimax' },
      }),
      { mode: 0o600 },
    );
    setAdapterQuota(
      'codex',
      { callsRemaining: 1, windowKind: '5h', source: 'operator-recorded' },
      { governorHome: gov, nowMs: baseMs },
    );
    const recorded = loadRecordedQuotas({ quotasPath: path.join(gov, 'quotas.json') });
    const lease = reserveQuotaCall('codex', {
      callsRemaining: 1,
      quotaUpdatedAt: recorded.adapters.codex.updatedAt,
      ttlMs: 1000,
      nowMs: baseMs + 1000,
      governorHome: gov,
    });
    assert.equal(lease.allowed, true);
    const live = buildHostState({ governorHome: gov, nowMs: baseMs + 1500 });
    assert.equal(live.adapters.codex.quotaGovernor.activeReservations, 1);
    assert.equal(live.adapters.codex.quotaGovernor.budgetExhausted, true);
    assert.equal(live.adapters.codex.effectiveAvailable, false);
    const expired = buildHostState({ governorHome: gov, nowMs: baseMs + 3000 });
    assert.equal(expired.adapters.codex.quotaGovernor.activeReservations, 0, 'an expired lease must not count as in-flight');
    assert.equal(expired.adapters.codex.quotaGovernor.budgetExhausted, false);
    assert.equal(expired.adapters.codex.effectiveAvailable, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
