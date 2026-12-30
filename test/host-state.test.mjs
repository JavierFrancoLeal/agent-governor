import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HOST_STATE_SCHEMA_VERSION,
  buildHostState,
  clearAdapterQuota,
  evaluateHostAlerts,
  loadCachedHostState,
  refreshHostState,
  setAdapterQuota,
} from '../src/brain/host-state.mjs';

function makeFixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'ag-host-state-'));
  const gov = join(home, '.agent-governor');
  mkdirSync(gov, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(gov, 'policy.json'),
    JSON.stringify({
      version: 2,
      activeAdapters: ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'minimax'],
      roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(gov, 'health.json'),
    JSON.stringify({
      version: 1,
      adapters: {
        codex: {
          successes: 10,
          failures: 1,
          consecutiveFailures: 0,
          reliabilityPrior: 0.875,
          circuitOpenUntil: null,
          lastErrorClass: null,
          lastSuccessAt: '2026-12-24T16:00:00.000Z',
        },
        antigravity: {
          successes: 2,
          failures: 1,
          consecutiveFailures: 1,
          reliabilityPrior: 0.75,
          circuitOpenUntil: '2026-12-24T18:00:00.000Z',
          lastErrorClass: 'QUOTA_EXHAUSTED',
          lastErrorAt: '2026-12-24T16:25:00.000Z',
        },
      },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(gov, 'failures.jsonl'),
    [
      JSON.stringify({ ts: '2026-12-24T15:00:00.000Z', adapterId: 'dsh', errorClass: 'TIMEOUT', patternKey: 'dsh:TIMEOUT' }),
      JSON.stringify({ ts: '2026-12-24T16:00:00.000Z', adapterId: 'dsh', errorClass: 'TIMEOUT', patternKey: 'dsh:TIMEOUT' }),
    ].join('\n') + '\n',
    { mode: 0o600 },
  );
  writeFileSync(
    join(gov, 'radar-state.json'),
    JSON.stringify({
      version: 1,
      weeklyWindowStart: '2026-12-10T00:00:00.000Z',
      weeklySurfacedCount: 3,
      maxCandidates: 3,
      updatedAt: '2026-12-10T00:00:00.000Z',
      snapshot: { codex: { cliVersion: '0.179.0', models: ['gpt-6.3-astra'] } },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(gov, 'commitments.jsonl'),
    JSON.stringify({ type: 'OPEN', id: 'loop-004', title: 'Host state', owner: 'agent', createdAt: '2026-12-24T12:00:00.000Z' }) + '\n',
    { mode: 0o600 },
  );
  return { home, gov };
}

test('buildHostState unifies fragmented state honestly with off-peak window and alerts', () => {
  const { home, gov } = makeFixtureHome();
  try {
    const nowOffPeak = Date.UTC(2026, 11, 24, 17, 0, 0);
    const state = buildHostState({ governorHome: gov, nowMs: nowOffPeak });

    assert.equal(state.schemaVersion, HOST_STATE_SCHEMA_VERSION);
    assert.equal(state.updatedAt, new Date(nowOffPeak).toISOString());
    assert.equal(state.offPeak.deepseek.offPeak, true);
    assert.equal(state.offPeak.deepseek.discountPct, 50);
    assert.ok(state.offPeak.deepseek.nextTransitionAt);
    assert.ok(state.offPeak.deepseek.minutesUntilTransition > 0);

    // Never fabricate percentages for unrecorded adapters
    assert.equal(state.adapters.codex.quota.remainingPct, null);
    assert.equal(state.adapters.codex.quota.verified, false);

    // Circuit-open QUOTA_EXHAUSTED infers exhausted status and resetAt
    assert.equal(state.adapters.antigravity.health.circuitOpen, true);
    assert.equal(state.adapters.antigravity.quota.remainingPct, 0);
    assert.equal(state.adapters.antigravity.quota.resetAt, '2026-12-24T18:00:00.000Z');
    assert.equal(state.adapters.antigravity.effectiveAvailable, false);

    // Alerts cover exhaustion, circuit-open, 2x recurring failure, stale radar, off-peak
    const codes = new Set(state.alerts.map((a) => a.code));
    assert.ok(codes.has('QUOTA_EXHAUSTED'));
    assert.ok(codes.has('CIRCUIT_OPEN'));
    assert.ok(codes.has('RECURRING_FAILURE_PROMOTE_3R'));
    assert.ok(codes.has('RADAR_STALE'));
    assert.ok(codes.has('OFF_PEAK_ACTIVE'));
    assert.ok(codes.has('QUOTA_UNVERIFIED'));

    // Open loops summary included
    assert.equal(state.openLoops.openCount, 1);
    assert.equal(state.openLoops.conservationOk, true);

    // Routing demotes exhausted/circuit-open antigravity to rank 99
    const byId = Object.fromEntries(state.routing.rankedAdapters.map((a) => [a.id, a]));
    assert.equal(byId.antigravity.priority, 99);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setAdapterQuota, refreshHostState, expiry/low alerts, and atomic 0600 persistence', () => {
  const { home, gov } = makeFixtureHome();
  try {
    const nowMs = Date.UTC(2026, 11, 24, 15, 0, 0); // DeepSeek peak
    setAdapterQuota(
      'codex',
      {
        remainingPct: 12,
        creditsRemaining: 1,
        creditsUnit: 'windows',
        windowKind: 'weekly',
        expiresAt: new Date(nowMs + 6 * 3600 * 1000).toISOString(),
        source: 'operator-recorded',
      },
      { governorHome: gov, nowMs },
    );
    setAdapterQuota(
      'dsh',
      {
        remainingPct: 0,
        creditsRemaining: 0,
        creditsUnit: 'usd',
        windowKind: 'prepaid',
        source: 'operator-recorded',
      },
      { governorHome: gov, nowMs },
    );
    setAdapterQuota(
      'minimax',
      {
        remainingPct: 80,
        windowKind: 'monthly',
        expiresAt: new Date(nowMs - 3600 * 1000).toISOString(),
        source: 'operator-recorded',
      },
      { governorHome: gov, nowMs },
    );

    const refreshed = refreshHostState({ governorHome: gov, nowMs });
    const hostStatePath = join(gov, 'host-state.json');
    assert.ok(existsSync(hostStatePath));
    assert.equal(statSync(hostStatePath).mode & 0o777, 0o600);

    const persisted = JSON.parse(readFileSync(hostStatePath, 'utf8'));
    assert.equal(persisted.schemaVersion, HOST_STATE_SCHEMA_VERSION);
    assert.equal(persisted.adapters.codex.quota.remainingPct, 12);
    assert.equal(persisted.adapters.codex.quota.verified, true);
    assert.equal(persisted.adapters.dsh.effectiveAvailable, false);
    assert.equal(persisted.offPeak.deepseek.offPeak, false);

    // Quota-aware routing pushes exhausted dsh to rank 99 even without circuit open
    const byId = Object.fromEntries(refreshed.routing.rankedAdapters.map((a) => [a.id, a]));
    assert.equal(byId.dsh.priority, 99);
    assert.equal(byId.dsh.note, 'quota-exhausted');

    // Low quota, expiring soon, and expired alerts fire accurately
    const alertCodes = refreshed.alerts.map((a) => `${a.adapterId || '*'}:${a.code}`);
    assert.ok(alertCodes.includes('codex:QUOTA_LOW'));
    assert.ok(alertCodes.includes('codex:QUOTA_EXPIRING_SOON'));
    assert.ok(alertCodes.includes('dsh:QUOTA_EXHAUSTED'));
    assert.ok(alertCodes.includes('minimax:QUOTA_EXPIRED'));

    // Validation rejects out-of-range percentage and boolean missing-value flags (F5)
    assert.throws(() => setAdapterQuota('codex', { remainingPct: 120 }, { governorHome: gov, nowMs }), /remainingPct/i);
    assert.throws(() => setAdapterQuota('codex', { remainingPct: -5 }, { governorHome: gov, nowMs }), /remainingPct/i);
    assert.throws(() => setAdapterQuota('codex', { remainingPct: true }, { governorHome: gov, nowMs }), /missing numeric value/i);
    assert.throws(() => setAdapterQuota('codex', { remainingPct: '   ' }, { governorHome: gov, nowMs }), /remainingPct/i);
    assert.throws(() => setAdapterQuota('codex', { creditsRemaining: true }, { governorHome: gov, nowMs }), /missing numeric value/i);
    assert.throws(() => setAdapterQuota('codex', { creditsRemaining: '   ' }, { governorHome: gov, nowMs }), /creditsRemaining/i);

    // Exhausted quota whose resetAt has already passed no longer locks adapter at priority 99 (F6)
    setAdapterQuota(
      'mistral-vibe',
      {
        remainingPct: 0,
        windowKind: '5h',
        resetAt: new Date(nowMs - 3600 * 1000).toISOString(),
        source: 'operator-recorded',
      },
      { governorHome: gov, nowMs },
    );
    const afterReset = buildHostState({ governorHome: gov, nowMs });
    assert.equal(afterReset.adapters['mistral-vibe'].quota.remainingPct, null);
    assert.equal(afterReset.adapters['mistral-vibe'].quota.verified, false);
    assert.equal(afterReset.adapters['mistral-vibe'].quota.stale, true);
    assert.equal(afterReset.adapters['mistral-vibe'].effectiveAvailable, true);
    const afterResetById = Object.fromEntries(afterReset.routing.rankedAdapters.map((a) => [a.id, a]));
    assert.notEqual(afterResetById['mistral-vibe'].priority, 99);

    // F04: creditsRemaining: 0 without remainingPct marks adapter exhausted and unavailable
    setAdapterQuota(
      'dsh',
      { creditsRemaining: 0, creditsUnit: 'usd', windowKind: 'prepaid', source: 'operator-recorded' },
      { governorHome: gov, nowMs },
    );
    const zeroCredState = buildHostState({ governorHome: gov, nowMs });
    assert.equal(zeroCredState.adapters.dsh.effectiveAvailable, false);
    const zeroCredById = Object.fromEntries(zeroCredState.routing.rankedAdapters.map((a) => [a.id, a]));
    assert.equal(zeroCredById.dsh.priority, 99);
    assert.ok(zeroCredState.alerts.some((a) => a.adapterId === 'dsh' && a.code === 'QUOTA_EXHAUSTED'));

    // F05/F10: circuit-open adapter with non-quota error (TIMEOUT) keeps priority 99 even at 12% quota
    setAdapterQuota(
      'codex',
      { remainingPct: 12, windowKind: '5h', source: 'operator-recorded' },
      { governorHome: gov, nowMs },
    );
    writeFileSync(
      join(gov, 'health.json'),
      JSON.stringify({
        version: 1,
        adapters: {
          codex: {
            successes: 10,
            failures: 1,
            consecutiveFailures: 1,
            reliabilityPrior: 0.875,
            circuitOpenUntil: new Date(nowMs + 3600 * 1000).toISOString(),
            lastErrorClass: 'TIMEOUT',
            lastErrorAt: new Date(nowMs).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const openCircuitState = buildHostState({ governorHome: gov, nowMs });
    const openCircuitById = Object.fromEntries(openCircuitState.routing.rankedAdapters.map((a) => [a.id, a]));
    assert.equal(openCircuitById.codex.circuitOpen, true);
    assert.equal(openCircuitState.adapters.codex.quota.remainingPct, 12);
    assert.equal(openCircuitById.codex.priority, 99);

    // F07: corrupt quotas.json fails closed on writes and surfaces QUOTAS_READ_ERROR alert on reads
    const savedQuotas = readFileSync(join(gov, 'quotas.json'), 'utf8');
    writeFileSync(join(gov, 'quotas.json'), '{CORRUPT_JSON', { mode: 0o600 });
    assert.throws(() => clearAdapterQuota('dsh', { governorHome: gov, nowMs }), /QUOTAS_PARSE_FAILED/);
    assert.throws(() => setAdapterQuota('dsh', { remainingPct: 50 }, { governorHome: gov, nowMs }), /QUOTAS_PARSE_FAILED/);
    const errReadState = buildHostState({ governorHome: gov, nowMs });
    assert.ok(errReadState.alerts.some((a) => a.code === 'QUOTAS_READ_ERROR'));

    // DSH F2: past expiresAt on an exhausted quota stays exhausted (never replenished as available)
    writeFileSync(join(gov, 'quotas.json'), savedQuotas, { mode: 0o600 });
    setAdapterQuota(
      'minimax',
      { remainingPct: 0, windowKind: 'prepaid', expiresAt: new Date(nowMs - 3600 * 1000).toISOString(), source: 'operator-recorded' },
      { governorHome: gov, nowMs },
    );
    const expExhState = buildHostState({ governorHome: gov, nowMs });
    assert.equal(expExhState.adapters.minimax.quota.remainingPct, 0);
    assert.equal(expExhState.adapters.minimax.effectiveAvailable, false);

    // Clearing quota removes recorded override without touching others
    clearAdapterQuota('dsh', { governorHome: gov, nowMs });
    const afterClear = buildHostState({ governorHome: gov, nowMs });
    assert.equal(afterClear.adapters.dsh.quota.remainingPct, null);
    assert.equal(afterClear.adapters.codex.quota.remainingPct, 12);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('evaluateHostAlerts filters stale quotas deterministically', () => {
  const { home, gov } = makeFixtureHome();
  try {
    const oldMs = Date.UTC(2026, 11, 20, 0, 0, 0);
    const nowMs = Date.UTC(2026, 11, 24, 15, 0, 0);
    setAdapterQuota('codex', { remainingPct: 50, windowKind: '5h', source: 'cli-probe' }, { governorHome: gov, nowMs: oldMs });
    const state = buildHostState({ governorHome: gov, nowMs });
    assert.equal(state.adapters.codex.quota.stale, true);
    const alerts = evaluateHostAlerts(state, { severity: 'WARN' });
    assert.ok(alerts.every((a) => a.severity === 'WARN'));
    assert.ok(alerts.some((a) => a.code === 'QUOTA_STALE' && a.adapterId === 'codex'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadCachedHostState invalidates expired caches and caches whose inputs changed', () => {
  const { home, gov } = makeFixtureHome();
  try {
    refreshHostState({ governorHome: gov });
    const cached = loadCachedHostState({ governorHome: gov });
    assert.ok(cached);
    assert.equal(cached.schemaVersion, HOST_STATE_SCHEMA_VERSION);
    assert.equal(
      loadCachedHostState({ governorHome: gov, maxAgeMs: 1, nowMs: Date.now() + 5000 }),
      null,
      'a cache older than maxAgeMs must not be served',
    );
    const policyPath = join(gov, 'policy.json');
    const future = new Date(Date.now() + 5000);
    utimesSync(policyPath, future, future);
    assert.equal(
      loadCachedHostState({ governorHome: gov }),
      null,
      'a policy.json change after the cached snapshot must invalidate it',
    );
    refreshHostState({ governorHome: gov });
    rmSync(join(gov, 'radar-state.json'));
    assert.equal(
      loadCachedHostState({ governorHome: gov }),
      null,
      'deleting an input after the cached snapshot must invalidate it',
    );
    refreshHostState({ governorHome: gov });
    writeFileSync(join(gov, 'quotas.json'), JSON.stringify({ schemaVersion: 'host-quotas-v1', updatedAt: new Date().toISOString(), adapters: {} }), { mode: 0o600 });
    assert.equal(
      loadCachedHostState({ governorHome: gov }),
      null,
      'creating a previously absent input after the cached snapshot must invalidate it',
    );
    refreshHostState({ governorHome: gov });
    const cachePath = join(gov, 'host-state.json');
    const corruptCache = JSON.parse(readFileSync(cachePath, 'utf8'));
    corruptCache.cacheInputs.healthPath = 'not-a-number';
    writeFileSync(cachePath, JSON.stringify(corruptCache), { mode: 0o600 });
    assert.equal(
      loadCachedHostState({ governorHome: gov }),
      null,
      'a non-numeric recorded mtime must fail closed instead of producing NaN comparisons',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
