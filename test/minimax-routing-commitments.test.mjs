import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPolicy, getEconomicRoutingAdvice, isDeepSeekOffPeakUtc } from '../src/brain/policy.mjs';
import { inferFamilyFromModel, resolveModelForAdapter } from '../src/brain/models.mjs';
import { addCommitment, closeCommitment, formatOpenLoopsHint, getCommitmentsSummary } from '../src/brain/commitments.mjs';

test('MiniMax adapter: registered in defaultPolicy, resolves reflex/frontier tiers and family', () => {
  const pol = defaultPolicy();
  const mm = pol.adapters.minimax;
  assert.ok(mm, 'minimax adapter must exist in defaultPolicy');
  assert.equal(mm.app, 'mcode');
  assert.equal(mm.family, 'minimax');
  assert.equal(mm.costTier, 'subscription');

  assert.equal(resolveModelForAdapter(mm, 'reflex').model, 'minimax/MiniMax-M3.1-Flash');
  assert.equal(resolveModelForAdapter(mm, 'standard').model, 'minimax/MiniMax-M4');
  assert.equal(resolveModelForAdapter(mm, 'frontier').model, 'minimax/MiniMax-M4');
  assert.equal(inferFamilyFromModel('minimax/MiniMax-M4'), 'minimax');
  assert.equal(inferFamilyFromModel('devstral-small'), 'mistral');
});

test('DeepSeek dynamic off-peak UTC window (16:30–00:30 UTC) and economic routing order', () => {
  const peakBefore = Date.UTC(2026, 11, 22, 16, 29, 0);
  const offPeakStart = Date.UTC(2026, 11, 22, 16, 30, 0);
  const offPeakMidnight = Date.UTC(2026, 11, 23, 0, 29, 0);
  const peakAfter = Date.UTC(2026, 11, 23, 0, 30, 0);

  assert.equal(isDeepSeekOffPeakUtc(peakBefore).offPeak, false);
  assert.equal(isDeepSeekOffPeakUtc(peakBefore).discountPct, 0);
  assert.equal(isDeepSeekOffPeakUtc(offPeakStart).offPeak, true);
  assert.equal(isDeepSeekOffPeakUtc(offPeakStart).discountPct, 50);
  assert.equal(isDeepSeekOffPeakUtc(offPeakMidnight).offPeak, true);
  assert.equal(isDeepSeekOffPeakUtc(peakAfter).offPeak, false);

  const pol = defaultPolicy();
  pol.activeAdapters = ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'minimax'];

  const peakAdvice = getEconomicRoutingAdvice(pol, { nowMs: peakBefore });
  const offPeakAdvice = getEconomicRoutingAdvice(pol, { nowMs: offPeakStart });
  const byIdPeak = Object.fromEntries(peakAdvice.rankedAdapters.map(a => [a.id, a]));
  const byIdOff = Object.fromEntries(offPeakAdvice.rankedAdapters.map(a => [a.id, a]));

  assert.equal(byIdPeak.minimax.priority, 1);
  assert.equal(byIdPeak['mistral-vibe'].priority, 2);
  assert.equal(byIdPeak.dsh.priority, 4);
  assert.equal(byIdOff.dsh.priority, 3);
  assert.equal(offPeakAdvice.deepseekOffPeak, true);
  assert.equal(peakAdvice.deepseekOffPeak, false);
});

test('Open-Loops Commitments Ledger: double-entry conservation, dedup, and zero-token empty hint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-commitments-'));
  const ledger = join(dir, 'commitments.jsonl');
  try {
    assert.equal(formatOpenLoopsHint(ledger), '', 'empty ledger must emit 0-token empty string');

    const a1 = addCommitment({ id: 'minimax-enable', title: 'Enable minimax in policy.json', owner: 'founder' }, ledger);
    assert.equal(a1.added, true);
    const a1Dup = addCommitment({ id: 'minimax-enable', title: 'Duplicate ignored' }, ledger);
    assert.equal(a1Dup.duplicate, true);

    addCommitment({ id: 'step-5', title: 'Migrate repos to $HOME/Trasunto', owner: 'agent' }, ledger);
    const mid = getCommitmentsSummary(ledger);
    assert.equal(mid.totalCreated, 2);
    assert.equal(mid.openCount, 2);
    assert.equal(mid.conservationOk, true);
    assert.match(formatOpenLoopsHint(ledger), /\[OPEN LOOPS \(2\)\].*#minimax-enable/);

    closeCommitment('minimax-enable', 'DONE', 'policy.json updated', ledger);
    closeCommitment('step-5', 'DROPPED', 'deferred to next session', ledger);
    const done = getCommitmentsSummary(ledger);
    assert.equal(done.totalCreated, 2);
    assert.equal(done.totalDone, 1);
    assert.equal(done.totalDropped, 1);
    assert.equal(done.openCount, 0);
    assert.equal(done.conservationOk, true);
    assert.equal(formatOpenLoopsHint(ledger), '');

    assert.throws(() => closeCommitment('step-5', 'DONE', 'already closed', ledger), /No OPEN commitment/);
    assert.throws(
      () => addCommitment({ id: 'minimax-enable', title: 'Reuse closed id must fail' }, ledger),
      /Commitment id already exists with status DONE/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
