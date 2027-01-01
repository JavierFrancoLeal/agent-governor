import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('BGS1: background council evaluator rejects unsealed/tampered envelopes without crediting votes', async () => {
  const { buildSymmetricEnvelope } = await import(path.join(REPO_ROOT, 'src/brain/symmetric.mjs'));
  const { evaluateCouncilOutput } = await import(path.join(REPO_ROOT, 'src/hooks/brain-coordinator-state.mjs'));
  const envelope = buildSymmetricEnvelope({
    question: 'Background seal parity',
    requestedMembers: ['codex', 'dsh'],
    results: [
      {
        adapter: 'codex',
        family: 'openai',
        status: 'ok',
        output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }),
      },
      {
        adapter: 'dsh',
        family: 'deepseek',
        status: 'ok',
        output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }),
      },
    ],
  });
  const policy = {
    verifiers: ['codex', 'dsh'],
    families: { codex: 'openai', dsh: 'deepseek' },
    council: { defaultMembers: ['codex', 'dsh'], memberTiers: {} },
  };
  const meta = { requestedMembers: ['codex', 'dsh'] };
  const valid = evaluateCouncilOutput(meta, JSON.stringify(envelope), policy);
  assert.equal(valid.ok, true, 'the sealed control envelope must be evaluable');
  assert.equal(valid.audits.length, 2, 'the sealed control envelope must credit both members');

  const tampered = { ...envelope, envelopeSha256: 'b'.repeat(64) };
  const rejected = evaluateCouncilOutput(meta, JSON.stringify(tampered), policy);
  assert.equal(rejected.ok, false, 'an unsealed/tampered envelope must be unusable');
  assert.equal(rejected.audits.length, 0, 'an unsealed/tampered envelope must never credit votes');
});

test('BGS2: a minimax member returning the structured council schema is credited', async () => {
  const { buildSymmetricEnvelope } = await import(path.join(REPO_ROOT, 'src/brain/symmetric.mjs'));
  const { evaluateCouncilOutput } = await import(path.join(REPO_ROOT, 'src/hooks/brain-coordinator-state.mjs'));
  const envelope = buildSymmetricEnvelope({
    question: 'MiniMax council structured parity',
    requestedMembers: ['codex', 'minimax'],
    results: [
      {
        adapter: 'codex',
        family: 'openai',
        status: 'ok',
        tier: 'standard',
        model: 'gpt-5-sol',
        output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }),
      },
      {
        adapter: 'minimax',
        family: 'minimax',
        status: 'ok',
        tier: 'standard',
        model: 'MiniMax-M4',
        output: JSON.stringify({
          output: { verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] },
        }),
      },
    ],
  });
  const policy = {
    verifiers: ['codex', 'minimax'],
    families: { codex: 'openai', minimax: 'minimax' },
    council: { defaultMembers: ['codex', 'minimax'], memberTiers: {} },
  };
  const meta = { requestedMembers: ['codex', 'minimax'] };
  const evaluated = evaluateCouncilOutput(meta, JSON.stringify(envelope), policy);
  assert.equal(evaluated.ok, true);
  const minimaxAudit = evaluated.audits.find((entry) => entry.provider === 'minimax');
  assert.ok(minimaxAudit, 'a structured minimax council member must produce a vote');
  assert.equal(minimaxAudit.uncreditableReason, undefined);
});
