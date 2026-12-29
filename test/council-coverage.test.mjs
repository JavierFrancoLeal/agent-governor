import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('M-SYNTH-01: extractCouncilClaims produces injective content-stable IDs, parses Kimi bullet JSON, and skips non-ok members', async () => {
  const { extractCouncilClaims } = await import(path.join(REPO_ROOT, 'src/brain/council-coverage.mjs'));
  const c1 = { file: 'src/a.mjs', line: 10, severity: 'P0', falsifiable_check: 'Enforce exactly-once delivery' };
  const c2 = { file: 'src/b.mjs', line: 20, severity: 'P2', falsifiable_check: 'Measure p95 latency' };
  const envelopeA = {
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'CONCERN', claims: [c1, c2] }) },
      { adapter: 'kimi', family: 'moonshot', status: 'ok', output: '• ' + JSON.stringify({ verdict: 'CONCERN', claims: [{ file: 'src/c.mjs', line: 5, severity: 'P1', falsifiable_check: 'Reject unverified capabilities' }] }) },
      { adapter: 'dsh', family: 'deepseek', status: 'circuit-open', output: '' },
    ],
  };
  const envelopeReordered = {
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'CONCERN', claims: [c2, c1] }) },
    ],
  };

  const { claims, parseErrors } = extractCouncilClaims(envelopeA);
  assert.equal(parseErrors.length, 0);
  assert.equal(claims.length, 3);
  assert.match(claims[0].claimId, /^OPENAI-P0-[0-9a-f]{16}$/);
  assert.match(claims[2].claimId, /^MOONSHOT-P1-[0-9a-f]{16}$/);

  // Reordering claims must preserve exact content-stable claimId
  const reordered = extractCouncilClaims(envelopeReordered).claims;
  assert.equal(reordered[1].claimId, claims[0].claimId, 'claimId must be invariant under claim reordering');

  // Delimiter collision check: ("x|1", 2, "z") vs ("x", 1, "2|z") must produce distinct digests
  const colRes = extractCouncilClaims({
    results: [{
      adapter: 'codex',
      family: 'openai',
      status: 'ok',
      output: JSON.stringify({
        verdict: 'CONCERN',
        claims: [
          { file: 'x|1', line: 2, severity: 'P1', falsifiable_check: 'z' },
          { file: 'x', line: 1, severity: 'P1', falsifiable_check: '2|z' },
        ],
      }),
    }],
  });
  assert.equal(colRes.parseErrors.length, 0);
  assert.notEqual(colRes.claims[0].claimId, colRes.claims[1].claimId, 'injective digest must prevent delimiter collisions');
});

test('M-SYNTH-01: evaluateSynthesisCoverage fails closed on dropped claims, non-string evidence, digest mismatch, missing claims, multi-JSON, non-plain objects, and invalid locations', async () => {
  const { extractCouncilClaims, evaluateSynthesisCoverage } = await import(path.join(REPO_ROOT, 'src/brain/council-coverage.mjs'));
  const envelope = {
    results: [
      {
        adapter: 'minimax',
        family: 'minimax',
        status: 'ok',
        output: JSON.stringify({
          verdict: 'CONCERN',
          claims: [
            { file: '', line: 0, severity: 'P0', falsifiable_check: 'Reply mutex per turn_id' },
            { file: '', line: 0, severity: 'P1', falsifiable_check: 'Hard fan-out budget in hooks' },
            { file: '', line: 0, severity: 'P2', falsifiable_check: 'Optional latency telemetry' },
          ],
        }),
      },
    ],
  };
  const [p0, p1, p2] = extractCouncilClaims(envelope).claims;

  // 1. Missing P1 -> fail closed
  const missing = evaluateSynthesisCoverage(envelope, {
    [p0.claimId]: { status: 'ADOPTED', target: 'src/hooks/antigravity-dispatch.mjs' },
  });
  assert.equal(missing.pass, false);
  assert.equal(missing.unaccountedCount, 1);

  // 2. Non-string evidence ({}, true) -> fail closed
  const badTypes = evaluateSynthesisCoverage(envelope, {
    [p0.claimId]: { status: 'ADOPTED', target: {} },
    [p1.claimId]: { status: 'REJECTED_WITH_REASON', reason: true },
  });
  assert.equal(badTypes.pass, false);
  assert.equal(badTypes.invalidDispositions[0].reason, 'ADOPTED_REQUIRES_STRING_TARGET');
  assert.equal(badTypes.invalidDispositions[1].reason, 'REJECTED_REQUIRES_STRING_REASON');

  // 3. Stale digest mismatch -> fail closed
  const stale = evaluateSynthesisCoverage(envelope, {
    [p0.claimId]: { status: 'ADOPTED', target: 'src/a.mjs', digest: '0000000000000000' },
    [p1.claimId]: { status: 'DEFERRED', ticket: 'loop-009' },
  });
  assert.equal(stale.pass, false);
  assert.equal(stale.invalidDispositions[0].reason, 'DIGEST_MISMATCH');

  // 4. All P0/P1 validly disposed (plus invalid P2 recorded without silent drop) -> pass
  const complete = evaluateSynthesisCoverage(envelope, {
    [p0.claimId]: { status: 'ADOPTED', target: 'src/hooks/antigravity-dispatch.mjs', digest: p0.digest },
    [p1.claimId]: { status: 'DEFERRED', ticket: 'loop-009' },
    [p2.claimId]: { status: 'ADOPTED', target: '' },
  });
  assert.equal(complete.pass, true);
  assert.equal(complete.unaccountedCount, 0);
  assert.equal(complete.coveragePct, 100);
  assert.equal(complete.accounted.length, 2);
  assert.equal(complete.invalidDispositions.length, 1);

  // 5. Malformed schemas / missing claims / multiple JSON blocks / non-plain objects / invalid locations -> MUST fail closed
  for (const badOut of [
    JSON.stringify(['not-an-object']),
    JSON.stringify({ verdict: 'CONCERN' }), // missing claims array
    JSON.stringify({ claims: 'invalid' }),
    JSON.stringify({ claims: [{ severity: 'HIGH', falsifiable_check: 'Unknown severity' }] }),
    JSON.stringify({ claims: [{ severity: 'P0', falsifiable_check: '' }] }),
    JSON.stringify({ claims: [{ severity: 'P0', file: {}, line: 0, falsifiable_check: 'Bad file type' }] }),
    JSON.stringify({ claims: [{ severity: 'P0', file: 'a.mjs', line: '1', falsifiable_check: 'Bad line type' }] }),
    '```json\n{"claims":[]}\n```\n```json\n{"claims":[{"severity":"P0","falsifiable_check":"hidden"}]}\n```',
    '{"claims":[{"severity":"P0","falsifiable_check":"hidden"}]}\n```json\n{"claims":[]}\n```',
    '{"claims":[{"severity":"P0","falsifiable_check":"shadowed"}],"claims":[]}',
    new Map(),
  ]) {
    const res = evaluateSynthesisCoverage({
      results: [{ adapter: 'dsh', family: 'deepseek', status: 'ok', output: badOut }],
    }, {});
    assert.equal(res.pass, false, `must fail closed for malformed output: ${String(badOut)}`);
    assert.ok(res.parseErrors.length > 0);
  }

  // 6. Non-plain member entry in results[] -> MUST fail closed
  const badMember = evaluateSynthesisCoverage({ results: [new Map()] }, {});
  assert.equal(badMember.pass, false);
  assert.equal(badMember.parseErrors[0].reason, 'MALFORMED_MEMBER_ENTRY');
});
