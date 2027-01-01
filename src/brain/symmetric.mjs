import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { canonicalJson } from '../envelope.mjs';
import { resolveGovernorHome } from './health.mjs';

export const SYMMETRIC_SCHEMA_VERSION = '1.0.0';
export const SYMMETRIC_CLASSIFIER_VERSION = '1.0.0';
export const DEFAULT_SYMMETRIC_MEMBERS = Object.freeze(['antigravity', 'codex', 'dsh']);
export const DEFAULT_MEMBER_TIERS = Object.freeze({
  antigravity: 'standard',
  codex: 'standard',
  dsh: 'reflex',
});
export const DEFAULT_DEVIATIONS_LEDGER = join(resolveGovernorHome(), 'deviations-ledger.jsonl');

const VALID_VERDICTS = new Set(['APPROVE', 'CONCERN', 'BLOCK']);

function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
}

/**
 * @forensic-contract
 * @id symmetric-parse-verdict
 * @origin agent-governor/src/brain/symmetric.mjs
 * @invariant Deterministically extracts structured verdict JSON or degrades cleanly to UNPARSED
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test test/brain-symmetric.test.mjs
 */
export function parseStructuredCouncilOutput(rawOutput) {
  const text = String(rawOutput || '').trim();
  if (!text) {
    return { parsed: false, verdict: 'UNPARSED', horizon_risks: [], claims: [], assumptions: [], rawExcerpt: '' };
  }
  const candidates = [text];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rawVerdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
        const verdict = VALID_VERDICTS.has(rawVerdict) ? rawVerdict : 'UNPARSED';
        return {
          parsed: verdict !== 'UNPARSED',
          verdict,
          horizon_risks: Array.isArray(obj.horizon_risks) ? obj.horizon_risks.map(String) : [],
          claims: Array.isArray(obj.claims) ? obj.claims : [],
          assumptions: Array.isArray(obj.assumptions) ? obj.assumptions.map(String) : [],
          rawExcerpt: text.slice(0, 400),
        };
      }
    } catch {
      // try next candidate
    }
  }
  return { parsed: false, verdict: 'UNPARSED', horizon_risks: [], claims: [], assumptions: [], rawExcerpt: text.slice(0, 400) };
}

/**
 * @forensic-contract
 * @id symmetric-deviation-classifier
 * @origin agent-governor/src/brain/symmetric.mjs
 * @invariant Never majority-votes away a dissenting BLOCK/CONCERN; computes integer basis-point deviation deterministically
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test test/brain-symmetric.test.mjs
 */
export function classifyDeviations(results) {
  const okMembers = (results || []).filter((r) => r && r.status === 'ok');
  const distinctFamilies = [...new Set(okMembers.map((r) => r.family).filter(Boolean))].sort();
  const structured = okMembers.map((r) => ({
    adapter: r.adapter,
    family: r.family,
    tier: r.tier || 'standard',
    model: r.model || '',
    ...parseStructuredCouncilOutput(r.output),
  }));

  const degraded = okMembers.length < 3 || distinctFamilies.length < 3;
  const counts = { APPROVE: 0, CONCERN: 0, BLOCK: 0, UNPARSED: 0 };
  for (const m of structured) {
    counts[m.verdict] = (counts[m.verdict] || 0) + 1;
  }

  const validMembers = structured.filter((m) => VALID_VERDICTS.has(m.verdict));
  if (degraded || validMembers.length < 3) {
    return {
      classifierVersion: SYMMETRIC_CLASSIFIER_VERSION,
      classification: 'DEGRADED',
      deviationBp: 10000,
      verdictCounts: counts,
      distinctFamilies,
      escalateToHuman: true,
      minorityReport: structured.filter((m) => m.verdict !== 'APPROVE'),
    };
  }

  const uniqueVerdicts = [...new Set(validMembers.map((m) => m.verdict))];
  if (uniqueVerdicts.length === 1) {
    const sole = uniqueVerdicts[0];
    return {
      classifierVersion: SYMMETRIC_CLASSIFIER_VERSION,
      classification: sole === 'APPROVE' ? 'ALIGNED' : `ALIGNED_${sole}`,
      deviationBp: 0,
      verdictCounts: counts,
      distinctFamilies,
      escalateToHuman: sole !== 'APPROVE',
      minorityReport: [],
    };
  }

  if (uniqueVerdicts.length === 3) {
    return {
      classifierVersion: SYMMETRIC_CLASSIFIER_VERSION,
      classification: 'NO_CONSENSUS',
      deviationBp: 6667,
      verdictCounts: counts,
      distinctFamilies,
      escalateToHuman: true,
      minorityReport: validMembers,
    };
  }

  // Split consensus (e.g. 2-1 or 3-1): pick strictly largest verdict group and NEVER majority-vote away dissenters
  const sortedVerdicts = [...uniqueVerdicts].sort((a, b) => (counts[b] - counts[a]) || a.localeCompare(b));
  const majorityVerdict = sortedVerdicts[0];
  const dissenters = validMembers.filter((m) => m.verdict !== majorityVerdict);
  const hasBlock = dissenters.some((m) => m.verdict === 'BLOCK') || majorityVerdict === 'BLOCK';
  return {
    classifierVersion: SYMMETRIC_CLASSIFIER_VERSION,
    classification: hasBlock ? 'MAJOR_DEVIATION' : 'MINOR_DEVIATION',
    deviationBp: Math.round((dissenters.length * 10000) / validMembers.length),
    verdictCounts: counts,
    distinctFamilies,
    escalateToHuman: true,
    minorityReport: dissenters.map((m) => ({
      adapter: m.adapter,
      family: m.family,
      verdict: m.verdict,
      horizon_risks: m.horizon_risks,
      claims: m.claims,
      assumptions: m.assumptions,
    })),
  };
}

/**
 * @forensic-contract
 * @id symmetric-sealed-envelope
 * @origin agent-governor/src/brain/symmetric.mjs
 * @invariant Produces canonical SHA-256 sealed council envelope and fails closed on arbiter conflict-of-interest
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test test/brain-symmetric.test.mjs
 */
export function buildSymmetricEnvelope({
  question,
  requestedMembers = DEFAULT_SYMMETRIC_MEMBERS,
  results = [],
  arbiterResolution = null,
  synthesisCoverage = null,
  dispositions = null,
  createdAt = new Date().toISOString(),
}) {
  const inputPayload = {
    schemaVersion: SYMMETRIC_SCHEMA_VERSION,
    mode: 'symmetric-council',
    question: String(question || ''),
    requestedMembers: [...requestedMembers],
  };
  const inputSha256 = sha256Hex(inputPayload);
  const deviationMatrix = classifyDeviations(results);
  const participatingFamilies = [...new Set(results.filter((r) => r?.status === 'ok').map((r) => r.family).filter(Boolean))].sort();
  const okResults = results.filter((r) => r?.status === 'ok');
  const answeredAdapters = new Set(okResults.map((r) => r?.adapter));
  const coverage = {
    requested: requestedMembers.length,
    responded: okResults.length,
    complete: requestedMembers.every((id) => answeredAdapters.has(id)),
    missing: requestedMembers.filter((id) => !answeredAdapters.has(id)),
  };

  const arbiterFamily =
    arbiterResolution && typeof arbiterResolution.family === 'string' && arbiterResolution.family.trim()
      ? arbiterResolution.family.trim()
      : null;

  const arbiterPolicy =
    arbiterResolution && arbiterResolution.id && arbiterFamily && !participatingFamilies.includes(arbiterFamily)
      ? {
          status: 'available',
          arbiter: arbiterResolution.id,
          family: arbiterFamily,
          forbidArbiterFamilies: participatingFamilies,
          escalateToHuman: deviationMatrix.escalateToHuman,
        }
      : {
          status: 'vacant',
          arbiter: null,
          family: null,
          forbidArbiterFamilies: participatingFamilies,
          escalateToHuman: true,
          reason: 'All participating council families are forbidden from self-arbitration; escalate to human or 4th independent family.',
        };

  const body = {
    schemaVersion: SYMMETRIC_SCHEMA_VERSION,
    mode: 'symmetric-council',
    isolation: 'silo',
    parallel: true,
    createdAt,
    inputSha256,
    coverage,
    question: String(question || ''),
    requestedMembers: [...requestedMembers],
    results,
    deviationMatrix,
    arbiterPolicy,
    ...(dispositions ? { dispositions } : {}),
    ...(synthesisCoverage ? { synthesisCoverage } : {}),
  };
  const envelopeSha256 = sha256Hex(body);
  return { ...body, envelopeSha256 };
}

/**
 * @forensic-contract
 * @id symmetric-verify-envelope
 * @origin agent-governor/src/brain/symmetric.mjs
 * @invariant Recomputes canonical SHA-256 over envelope body and rejects any tampered payload
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test test/brain-symmetric.test.mjs
 */
export function verifySymmetricEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, reason: 'invalid envelope object' };
  }
  if (
    envelope.schemaVersion !== SYMMETRIC_SCHEMA_VERSION ||
    envelope.mode !== 'symmetric-council' ||
    typeof envelope.inputSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(envelope.inputSha256) ||
    !Array.isArray(envelope.results) ||
    !envelope.deviationMatrix ||
    !envelope.arbiterPolicy ||
    typeof envelope.envelopeSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(envelope.envelopeSha256)
  ) {
    return { ok: false, reason: 'missing or malformed required symmetric envelope fields' };
  }
  const { envelopeSha256, ...body } = envelope;
  const expected = sha256Hex(body);
  if (expected !== envelopeSha256) {
    return { ok: false, reason: `envelopeSha256 mismatch (expected ${expected}, got ${envelopeSha256})` };
  }
  return { ok: true };
}

/**
 * @forensic-contract
 * @id symmetric-deviations-ledger
 * @origin agent-governor/src/brain/symmetric.mjs
 * @invariant Maintains monotonic hash-chained JSONL deviations ledger and rejects corrupted or tampered entries
 * @blast-radius zero-network, no-shell
 * @golden-test test/brain-symmetric.test.mjs
 */
export function readDeviationsLedger(ledgerPath = DEFAULT_DEVIATIONS_LEDGER) {
  if (!existsSync(ledgerPath)) {
    return { ok: true, count: 0, entries: [], lastSha256: null };
  }
  const raw = readFileSync(ledgerPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const entries = [];
  let prevSha = 'GENESIS';

  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      return { ok: false, count: entries.length, error: `Corrupted JSON at line ${i + 1}: ${err.message}` };
    }
    const expectedSeq = i + 1;
    if (parsed.sequence !== expectedSeq) {
      return { ok: false, count: entries.length, error: `Non-monotonic sequence at line ${i + 1}: expected ${expectedSeq}, got ${parsed.sequence}` };
    }
    if (parsed.previousSha256 !== prevSha) {
      return { ok: false, count: entries.length, error: `Broken hash chain at line ${i + 1}` };
    }
    const { entrySha256, ...body } = parsed;
    const expectedHash = sha256Hex(body);
    if (entrySha256 !== expectedHash) {
      return { ok: false, count: entries.length, error: `Tampered entrySha256 at line ${i + 1}` };
    }
    entries.push(parsed);
    prevSha = entrySha256;
  }

  return { ok: true, count: entries.length, entries, lastSha256: entries.length ? prevSha : null };
}

/**
 * @forensic-contract
 * @id symmetric-append-ledger
 * @origin agent-governor/src/brain/symmetric.mjs
 * @invariant Appends a single SHA-256 chained entry to deviations-ledger.jsonl after verifying existing chain integrity
 * @blast-radius zero-network, no-shell
 * @golden-test test/brain-symmetric.test.mjs
 */
function withLedgerLock(ledgerPath, fn) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lockPath = `${ledgerPath}.lock`;
  const deadline = Date.now() + 3000;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err) {
      if (err && err.code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
        continue;
      }
      throw new Error(`Unable to acquire deviations ledger lock (${lockPath}): ${err.message}`);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

export function appendDeviationsLedger(envelope, ledgerPath = DEFAULT_DEVIATIONS_LEDGER) {
  const seal = verifySymmetricEnvelope(envelope);
  if (!seal.ok) {
    throw new Error(`Refusing to append unsealed or invalid envelope: ${seal.reason}`);
  }
  return withLedgerLock(ledgerPath, () => {
    const existing = readDeviationsLedger(ledgerPath);
    if (!existing.ok) {
      throw new Error(`Refusing to append to corrupted deviations ledger: ${existing.error}`);
    }
    const sequence = existing.count + 1;
    const previousSha256 = existing.lastSha256 || 'GENESIS';
    const body = {
      schemaVersion: SYMMETRIC_SCHEMA_VERSION,
      sequence,
      previousSha256,
      recordedAt: new Date().toISOString(),
      envelopeSha256: envelope.envelopeSha256,
      inputSha256: envelope.inputSha256,
      question: envelope.question,
      members: (envelope.results || []).map((r) => ({
        adapter: r.adapter,
        family: r.family || null,
        tier: r.tier || null,
        model: r.model || null,
        status: r.status,
      })),
      classification: envelope.deviationMatrix?.classification || 'DEGRADED',
      deviationBp: envelope.deviationMatrix?.deviationBp ?? 10000,
      minorityReport: envelope.deviationMatrix?.minorityReport || [],
      escalateToHuman: Boolean(
        envelope.deviationMatrix?.escalateToHuman || envelope.arbiterPolicy?.escalateToHuman,
      ),
      reviewDate: null,
      observedOutcome: null,
    };
    const entrySha256 = sha256Hex(body);
    const entry = { ...body, entrySha256 };
    appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  });
}
