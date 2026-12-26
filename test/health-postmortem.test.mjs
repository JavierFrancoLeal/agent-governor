import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyAdapterError,
  detectCreditExhaustion,
  loadHealth,
  recordFailure,
  recordSuccess,
} from '../src/brain/health.mjs';
import { buildHostState } from '../src/brain/host-state.mjs';

test('postmortem: DeepSeek ACCOUNT_QUOTA / Insufficient Balance classifies as QUOTA_EXHAUSTED', () => {
  const msg = '[llm-deepseek-account] model listing loaded\ndsh: ACCOUNT_QUOTA: Insufficient Balance (request_id: abc)';
  assert.equal(classifyAdapterError(msg), 'QUOTA_EXHAUSTED');
  const credit = detectCreditExhaustion(msg, { provider: 'dsh' });
  assert.equal(credit.exhausted, true);
});

test('postmortem: Codex "try again at Dec 27th, 2026 9:29 AM." parses exact reset date and infers weekly window', () => {
  const msg = 'ERROR: You’ve hit your usage limit. Upgrade to Pro or try again at Dec 27th, 2026 9:29 AM.';
  assert.equal(classifyAdapterError(msg), 'QUOTA_EXHAUSTED');
  const credit = detectCreditExhaustion(msg, { provider: 'codex', nowMs: Date.UTC(2026, 11, 25, 6, 0, 0) });
  assert.equal(credit.exhausted, true);
  assert.ok(credit.refreshAt instanceof Date);
  assert.equal(credit.refreshAt.getFullYear(), 2026);
  assert.equal(credit.refreshAt.getMonth(), 11);
  assert.equal(credit.refreshAt.getDate(), 27);
  assert.equal(credit.refreshAt.getHours(), 9);
  assert.equal(credit.refreshAt.getMinutes(), 29);
  assert.equal(credit.windowHint, 'weekly');

  // Benign informational account quota message must NOT false-positive as QUOTA_EXHAUSTED (P1-3)
  assert.equal(classifyAdapterError('Info: Your account quota resets daily (100 remaining).'), 'UNKNOWN');
});

test('postmortem: noisy Codex stderr banner + trailing weekly refreshAt preserves tail, classifies QUOTA_EXHAUSTED, and propagates to host-state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-health-pm-'));
  const gov = join(dir, '.agent-governor');
  const prevGovHome = process.env.AGENT_GOVERNOR_HOME;
  process.env.AGENT_GOVERNOR_HOME = gov;
  try {
    const nowMs = Date.UTC(2026, 11, 25, 6, 0, 0);
    const refreshIso = '2026-12-29T14:30:00Z';
    const noisyPrefix = 'WARNING: This thread is configured to ask a human for approval. ' + 'x'.repeat(500);
    const fullMsg = `${noisyPrefix}\nError: You have hit your weekly usage limit. Your quota refreshes on ${refreshIso}.`;

    // Benign auth/login warning must NOT mask hard quota exhaustion
    assert.equal(classifyAdapterError(`Login required hint? ${fullMsg}`), 'QUOTA_EXHAUSTED');
    assert.equal(classifyAdapterError(fullMsg), 'QUOTA_EXHAUSTED');

    const res = recordFailure('codex', fullMsg, { revision: 'rev-pm', nowMs });
    assert.equal(res.errorClass, 'QUOTA_EXHAUSTED');
    assert.equal(res.windowHint, 'weekly');
    assert.equal(res.refreshAt, new Date(refreshIso).toISOString());
    assert.equal(res.entry.circuitOpenUntil, new Date(refreshIso).toISOString());

    // failures.jsonl must preserve trailing weekly refreshAt (not only first 400 chars)
    const logRaw = readFileSync(join(gov, 'failures.jsonl'), 'utf8').trim();
    const ev = JSON.parse(logRaw);
    assert.equal(ev.windowHint, 'weekly');
    assert.equal(ev.refreshAt, new Date(refreshIso).toISOString());
    assert.match(ev.message, /refreshes on 2026-12-29T14:30:00Z/);

    // Dynamic resolveGovernorHome() wrote inside temp dir, NOT real ~/.agent-governor
    const loaded = loadHealth();
    assert.equal(loaded.adapters.codex.quotaWindowHint, 'weekly');
    assert.equal(loaded.adapters.codex.quotaRefreshAt, new Date(refreshIso).toISOString());

    // host-state.json automatically inherits weekly window + exact refreshAt
    writeFileSync(join(gov, 'policy.json'), JSON.stringify({ version: 2, activeAdapters: ['antigravity', 'codex', 'dsh'] }));
    const hs = buildHostState({ governorHome: gov, nowMs });
    assert.equal(hs.adapters.codex.quota.windowKind, 'weekly');
    assert.equal(hs.adapters.codex.quota.resetAt, new Date(refreshIso).toISOString());
    assert.equal(hs.adapters.codex.quota.remainingPct, 0);

    // Recovery clears stale quota metadata cleanly
    const ok = recordSuccess('codex', { nowMs: nowMs + 1000 });
    assert.equal(ok.quotaWindowHint, null);
    assert.equal(ok.quotaRefreshAt, null);
  } finally {
    if (prevGovHome === undefined) delete process.env.AGENT_GOVERNOR_HOME;
    else process.env.AGENT_GOVERNOR_HOME = prevGovHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
