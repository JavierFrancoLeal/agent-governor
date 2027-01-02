import test from 'node:test';
import assert from 'node:assert/strict';
import { councilProviderReadiness } from '../src/brain/council-preflight.mjs';

const base = {
  enabled: true,
  available: true,
  circuitOpen: false,
  quarantined: false,
  quota: { source: 'unavailable', ok: true, exhausted: false, windows: [] },
};

test('PREF1: a stale QUOTA_EXHAUSTED error is not reported ready after the breaker expires', () => {
  const stale = councilProviderReadiness({
    ...base,
    entry: {
      lastErrorClass: 'QUOTA_EXHAUSTED',
      lastErrorAt: '2027-01-02T00:00:00.000Z',
      lastSuccessAt: '2027-01-01T23:00:00.000Z',
    },
  });
  assert.deepEqual(stale, { ready: false, reason: 'quota-suspected', quotaSource: 'unavailable' });
  const recovered = councilProviderReadiness({
    ...base,
    entry: {
      lastErrorClass: 'QUOTA_EXHAUSTED',
      lastErrorAt: '2027-01-02T00:00:00.000Z',
      lastSuccessAt: '2027-01-02T00:05:00.000Z',
    },
  });
  assert.equal(recovered.ready, true);
  assert.equal(recovered.reason, 'ready');
});

test('PREF2: a real quota probe can clear a stale quota error, or block an exhausted quota', () => {
  const healthyProbe = {
    ...base,
    quota: { source: 'agy-usage', ok: true, exhausted: false, windows: [{ remainingPct: 98 }] },
    entry: { lastErrorClass: 'QUOTA_EXHAUSTED', lastErrorAt: '2027-01-02T00:00:00.000Z', lastSuccessAt: null },
  };
  assert.equal(councilProviderReadiness(healthyProbe).ready, true);
  assert.equal(councilProviderReadiness(healthyProbe).reason, 'quota-probe-ok');
  const exhaustedProbe = {
    ...base,
    quota: { source: 'agy-usage', ok: true, exhausted: true, windows: [{ remainingPct: 0 }] },
  };
  const blocked = councilProviderReadiness(exhaustedProbe);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.reason, 'quota-exhausted');
});

test('PREF3: disabled, unavailable, open circuit, and quarantine keep fail-closed priority', () => {
  assert.equal(councilProviderReadiness({ ...base, enabled: false }).reason, 'disabled');
  assert.equal(councilProviderReadiness({ ...base, available: false }).reason, 'cli-unavailable');
  assert.equal(councilProviderReadiness({ ...base, circuitOpen: true }).reason, 'circuit-open');
  assert.equal(councilProviderReadiness({ ...base, quarantined: true }).reason, 'quarantined');
});
