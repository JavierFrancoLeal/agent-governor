import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ENVELOPE_SCHEMA_VERSION = "1.0.0";
export const VALID_VERDICTS = new Set(["PASS", "WARN", "BLOCK"]);

/**
 * @forensic-contract
 * @id GOV-ENV-001
 * @origin CoDesigned-With-Founder
 * @invariant Deterministic recursive key-sorted JSON serialization for SHA-256 signing
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test canonicalJson({ b: 1, a: 2 }) -> '{"a":2,"b":1}'
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k]))
      .join(",") +
    "}"
  );
}

/**
 * @forensic-contract
 * @id GOV-ENV-002
 * @origin CoDesigned-With-Founder
 * @invariant Every verdict envelope carries deterministic SHA-256 over canonical payload
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test createVerdictEnvelope({ oracle: "casebook", verdict: "PASS" }).schemaVersion -> "1.0.0"
 */
export function createVerdictEnvelope({
  oracle,
  verdict,
  stratum = 0,
  tokensUsed = 0,
  summary = "",
  findings = [],
  metrics = {},
  timestamp = new Date().toISOString(),
} = {}) {
  const normOracle = String(oracle || "").trim();
  const normVerdict = String(verdict || "").trim().toUpperCase();
  if (!normOracle) {
    throw new Error("createVerdictEnvelope requires a non-empty oracle identifier");
  }
  if (!VALID_VERDICTS.has(normVerdict)) {
    throw new Error(`Invalid verdict "${verdict}" (expected PASS, WARN, or BLOCK)`);
  }

  const corePayload = {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    oracle: normOracle,
    verdict: normVerdict,
    stratum: Number(stratum),
    tokensUsed: Number(tokensUsed),
    timestamp: String(timestamp),
    summary: String(summary || ""),
    findings: Array.isArray(findings) ? findings : [],
    metrics: metrics && typeof metrics === "object" ? metrics : {},
  };

  const sha256 = createHash("sha256").update(canonicalJson(corePayload), "utf8").digest("hex");
  return { ...corePayload, sha256 };
}

/**
 * @forensic-contract
 * @id GOV-ENV-003
 * @origin CoDesigned-With-Founder
 * @invariant Detects any payload mutation or schema violation in VerdictEnvelope v1.0.0
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test validateVerdictEnvelope({ ...env, verdict: "BLOCK" }).valid -> false
 */
export function validateVerdictEnvelope(envelope) {
  const errors = [];
  if (!envelope || typeof envelope !== "object") {
    return { valid: false, errors: ["Envelope must be an object"] };
  }
  if (envelope.schemaVersion !== ENVELOPE_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion: ${envelope.schemaVersion}`);
  }
  if (!envelope.oracle || typeof envelope.oracle !== "string") {
    errors.push("Missing oracle string");
  }
  if (!VALID_VERDICTS.has(envelope.verdict)) {
    errors.push(`Invalid verdict: ${envelope.verdict}`);
  }
  if (typeof envelope.stratum !== "number" || Number.isNaN(envelope.stratum) || envelope.stratum < 0) {
    errors.push("Invalid stratum number");
  }
  if (typeof envelope.tokensUsed !== "number" || Number.isNaN(envelope.tokensUsed) || envelope.tokensUsed < 0) {
    errors.push("Invalid tokensUsed number");
  }
  if (!Array.isArray(envelope.findings)) {
    errors.push("findings must be an array");
  }
  if (typeof envelope.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(envelope.sha256)) {
    errors.push("Missing or malformed sha256 digest");
  } else {
    const { sha256, ...rest } = envelope;
    const expected = createHash("sha256").update(canonicalJson(rest), "utf8").digest("hex");
    if (expected !== sha256) {
      errors.push(`SHA-256 integrity mismatch (expected ${expected}, got ${sha256})`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * @forensic-contract
 * @id GOV-ENV-004
 * @origin CoDesigned-With-Founder
 * @invariant Appends validated verdict envelopes to local-only JSONL ledger
 * @blast-radius zero-network, local-fs-write, no-shell
 * @golden-test appendVerdictLedger(ledgerFile, env) -> true
 */
export function appendVerdictLedger(ledgerPath, envelope) {
  const check = validateVerdictEnvelope(envelope);
  if (!check.valid) {
    throw new Error(`Refusing to persist invalid verdict envelope: ${check.errors.join("; ")}`);
  }
  const resolved = path.resolve(ledgerPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.appendFileSync(resolved, JSON.stringify(envelope) + "\n", "utf8");
  return true;
}

/**
 * @forensic-contract
 * @id GOV-ENV-005
 * @origin CoDesigned-With-Founder
 * @invariant Reads and integrity-checks local JSONL verdict history without network access
 * @blast-radius zero-network, read-only, no-shell
 * @golden-test readVerdictLedger(missingFile).valid -> true
 */
export function readVerdictLedger(ledgerPath, { limit = 50 } = {}) {
  const resolved = path.resolve(ledgerPath);
  if (!fs.existsSync(resolved)) {
    return { valid: true, total: 0, entries: [], errors: [] };
  }
  const lines = fs
    .readFileSync(resolved, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const entries = [];
  const errors = [];
  lines.forEach((line, idx) => {
    try {
      const parsed = JSON.parse(line);
      const v = validateVerdictEnvelope(parsed);
      if (!v.valid) {
        errors.push(`Line ${idx + 1}: ${v.errors.join(", ")}`);
      }
      entries.push({ ...parsed, integrityValid: v.valid });
    } catch (err) {
      errors.push(`Line ${idx + 1}: Invalid JSON (${err.message})`);
    }
  });

  return {
    valid: errors.length === 0,
    total: entries.length,
    entries: entries.slice(-Math.max(1, Number(limit) || 50)),
    errors,
  };
}
