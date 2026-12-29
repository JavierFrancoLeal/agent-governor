/**
 * @forensic-contract
 * @id M-SYNTH-01
 * @origin 6-brain council lossless synthesis invariant (2026-12-29)
 * @invariant Every P0/P1 claim emitted by any ok council member must be explicitly accounted for (ADOPTED, REJECTED_WITH_REASON, or DEFERRED) before implementation or user presentation; fail closed on malformed claims, missing claims array, multiple JSON blocks, unknown severities, invalid location/evidence types, digest mismatch, or unaccounted > 0.
 * @blast-radius pure
 * @golden-test test/council-coverage.test.mjs
 */

import crypto from 'node:crypto';

export const VALID_DISPOSITION_STATUSES = Object.freeze([
  'ADOPTED',
  'REJECTED_WITH_REASON',
  'DEFERRED',
]);

const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2']);

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasDuplicateClaimsKey(jsonText) {
  const matches = jsonText.match(/"claims"\s*:/g);
  return Boolean(matches && matches.length > 1);
}

function parseMemberJson(raw) {
  if (isPlainObject(raw)) return { ok: true, value: raw };
  if (raw !== null && typeof raw === 'object') return { ok: false, reason: 'UNPARSEABLE_MEMBER_OUTPUT' };
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: 'UNPARSEABLE_MEMBER_OUTPUT' };
  try {
    if (hasDuplicateClaimsKey(text)) return { ok: false, reason: 'DUPLICATE_CLAIMS_KEY' };
    const parsed = JSON.parse(text);
    return isPlainObject(parsed)
      ? { ok: true, value: parsed }
      : { ok: false, reason: 'UNPARSEABLE_MEMBER_OUTPUT' };
  } catch {
    // Reject multiple fenced JSON blocks OR a fenced block accompanied by unfenced JSON braces outside it
    const fencedRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    const fencedMatches = [...text.matchAll(fencedRe)];
    if (fencedMatches.length > 1) {
      return { ok: false, reason: 'AMBIGUOUS_MULTIPLE_JSON_BLOCKS' };
    }
    if (fencedMatches.length === 1) {
      const outside = text.replace(fencedRe, '');
      if (/[{}]/.test(outside)) {
        return { ok: false, reason: 'AMBIGUOUS_MULTIPLE_JSON_BLOCKS' };
      }
    }
    const candidate = fencedMatches.length === 1 ? fencedMatches[0][1].trim() : text;
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = candidate.slice(firstBrace, lastBrace + 1);
      if (hasDuplicateClaimsKey(slice)) return { ok: false, reason: 'DUPLICATE_CLAIMS_KEY' };
      try {
        const parsed = JSON.parse(slice);
        return isPlainObject(parsed)
          ? { ok: true, value: parsed }
          : { ok: false, reason: 'UNPARSEABLE_MEMBER_OUTPUT' };
      } catch {
        return { ok: false, reason: 'UNPARSEABLE_MEMBER_OUTPUT' };
      }
    }
    return { ok: false, reason: 'UNPARSEABLE_MEMBER_OUTPUT' };
  }
}

// Injective canonical serialization via JSON.stringify prevents delimiter collision attacks.
function contentDigest(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Deterministically extract all claims from a symmetric-council JSON envelope (0 tokens).
 * Fail-closed: malformed/missing claims arrays, non-plain objects, multiple fenced JSON blocks,
 * unknown severities, invalid location types, or empty claim texts are recorded in `parseErrors`.
 */
export function extractCouncilClaims(councilEnvelope) {
  const results = Array.isArray(councilEnvelope)
    ? councilEnvelope
    : Array.isArray(councilEnvelope?.results)
      ? councilEnvelope.results
      : [];

  const claims = [];
  const parseErrors = [];

  for (let mIdx = 0; mIdx < results.length; mIdx += 1) {
    const member = results[mIdx];
    if (!isPlainObject(member)) {
      parseErrors.push({ adapter: 'unknown', family: 'unknown', index: mIdx, reason: 'MALFORMED_MEMBER_ENTRY' });
      continue;
    }
    if (String(member.status || '').toLowerCase() !== 'ok') continue;
    const family = String(member.family || member.adapter || 'unknown').trim().toUpperCase();
    const adapter = String(member.adapter || family).trim().toLowerCase();
    const parsedRes = parseMemberJson(member.output);
    if (!parsedRes.ok) {
      parseErrors.push({ adapter, family, reason: parsedRes.reason });
      continue;
    }
    const parsed = parsedRes.value;
    if (!Array.isArray(parsed.claims)) {
      parseErrors.push({ adapter, family, reason: 'MISSING_OR_MALFORMED_CLAIMS_ARRAY' });
      continue;
    }
    const rawClaims = parsed.claims;
    for (let idx = 0; idx < rawClaims.length; idx += 1) {
      const c = rawClaims[idx];
      if (!isPlainObject(c)) {
        parseErrors.push({ adapter, family, index: idx, reason: 'MALFORMED_CLAIM_ENTRY' });
        continue;
      }
      const rawSev = typeof c.severity === 'string' ? c.severity.trim().toUpperCase() : '';
      if (!VALID_SEVERITIES.has(rawSev)) {
        parseErrors.push({ adapter, family, index: idx, reason: `UNKNOWN_SEVERITY:${String(c.severity ?? '')}` });
        continue;
      }
      if (c.file !== undefined && typeof c.file !== 'string') {
        parseErrors.push({ adapter, family, index: idx, reason: 'INVALID_CLAIM_FILE_TYPE' });
        continue;
      }
      if (c.line !== undefined && (typeof c.line !== 'number' || !Number.isInteger(c.line) || c.line < 0)) {
        parseErrors.push({ adapter, family, index: idx, reason: 'INVALID_CLAIM_LINE_TYPE' });
        continue;
      }
      const rawText = isNonEmptyString(c.falsifiable_check)
        ? c.falsifiable_check.trim()
        : isNonEmptyString(c.description)
          ? c.description.trim()
          : isNonEmptyString(c.claim)
            ? c.claim.trim()
            : '';
      if (!rawText) {
        parseErrors.push({ adapter, family, index: idx, severity: rawSev, reason: 'EMPTY_CLAIM_TEXT' });
        continue;
      }
      const file = c.file ?? '';
      const line = c.line ?? 0;
      const digest = contentDigest([family, rawSev, file, line, rawText]);
      // Content-stable claimId: reordering or inserting sibling claims never aliases a disposition.
      claims.push({
        claimId: `${family}-${rawSev}-${digest}`,
        digest,
        family: family.toLowerCase(),
        adapter,
        severity: rawSev,
        file,
        line,
        falsifiableCheck: rawText,
      });
    }
  }

  return { claims, parseErrors };
}

function validateDisposition(disp, expectedDigest) {
  if (!isPlainObject(disp)) return { ok: false, reason: 'MISSING_DISPOSITION' };
  const status = typeof disp.status === 'string' ? disp.status.trim().toUpperCase() : '';
  if (!VALID_DISPOSITION_STATUSES.includes(status)) {
    return { ok: false, reason: `INVALID_STATUS:${status || 'empty'}` };
  }
  if (disp.digest !== undefined && (!isNonEmptyString(disp.digest) || disp.digest.trim() !== expectedDigest)) {
    return { ok: false, reason: 'DIGEST_MISMATCH' };
  }
  if (status === 'ADOPTED' && !isNonEmptyString(disp.target)) {
    return { ok: false, reason: 'ADOPTED_REQUIRES_STRING_TARGET' };
  }
  if (status === 'REJECTED_WITH_REASON' && !isNonEmptyString(disp.reason)) {
    return { ok: false, reason: 'REJECTED_REQUIRES_STRING_REASON' };
  }
  if (status === 'DEFERRED' && !isNonEmptyString(disp.ticket)) {
    return { ok: false, reason: 'DEFERRED_REQUIRES_STRING_TICKET' };
  }
  return { ok: true, status };
}

/**
 * Fail-closed 0-token Synthesis Coverage Gate (M-SYNTH-01).
 * Verifies 100% of required-severity claims (default: P0, P1) from all ok council members
 * have an explicit, type-validated, content-bound disposition keyed by content-stable claimId or digest.
 */
export function evaluateSynthesisCoverage(
  councilEnvelope,
  dispositions = {},
  { requireSeverities = ['P0', 'P1'] } = {},
) {
  const { claims, parseErrors } = extractCouncilClaims(councilEnvelope);
  const reqSet = new Set(requireSeverities.map((s) => String(s).toUpperCase()));
  const dispMap =
    dispositions instanceof Map
      ? dispositions
      : new Map(
          Array.isArray(dispositions)
            ? dispositions.map((d) => [String(d?.claimId || d?.digest || ''), d])
            : Object.entries(dispositions || {}),
        );

  const accounted = [];
  const unaccounted = [];
  const invalidDispositions = [];
  const optionalUnaccounted = [];
  const byFamily = Object.create(null);

  for (const claim of claims) {
    if (!byFamily[claim.family]) {
      byFamily[claim.family] = { total: 0, required: 0, accounted: 0, unaccounted: 0 };
    }
    byFamily[claim.family].total += 1;
    const isRequired = reqSet.has(claim.severity);
    if (isRequired) byFamily[claim.family].required += 1;

    const disp = dispMap.get(claim.claimId) || dispMap.get(claim.digest);
    const check = validateDisposition(disp, claim.digest);
    if (check.ok) {
      accounted.push({ ...claim, disposition: check.status });
      if (isRequired) byFamily[claim.family].accounted += 1;
    } else if (isRequired) {
      byFamily[claim.family].unaccounted += 1;
      unaccounted.push({ ...claim, reason: check.reason });
      if (disp !== undefined) invalidDispositions.push({ claimId: claim.claimId, reason: check.reason });
    } else {
      optionalUnaccounted.push(claim);
      if (disp !== undefined) invalidDispositions.push({ claimId: claim.claimId, reason: check.reason });
    }
  }

  const requiredCount = claims.filter((c) => reqSet.has(c.severity)).length;
  const accountedRequiredCount = requiredCount - unaccounted.length;
  const coveragePct = requiredCount === 0 ? 100 : Math.round((accountedRequiredCount / requiredCount) * 10000) / 100;
  const pass = parseErrors.length === 0 && unaccounted.length === 0;

  return {
    pass,
    reason: pass
      ? 'ALL_REQUIRED_CLAIMS_ACCOUNTED'
      : parseErrors.length > 0
        ? `PARSE_ERRORS:${parseErrors.length}`
        : `UNACCOUNTED_REQUIRED_CLAIMS:${unaccounted.length}`,
    totalClaims: claims.length,
    requiredCount,
    accountedRequiredCount,
    unaccountedCount: unaccounted.length,
    coveragePct,
    parseErrors,
    accounted,
    unaccounted,
    invalidDispositions,
    optionalUnaccountedCount: optionalUnaccounted.length,
    byFamily,
  };
}
