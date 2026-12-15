/**
 * @franco/agent-governor — Casebook 4-Tier Bounded-Entropy Memory Engine
 * Derived from https://github.com/JavierFrancoLeal/casebook (Apache-2.0)
 * Hardened per Solow Gate (CASE-001): Tier-0 token budget breach is a HARD BLOCK
 * even when docs/ENGINEERING_POSTMORTEMS.md is absent.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * @forensic-contract
 * @id GOV-CBK-001
 * @origin CoDesigned-With-Founder (CASE-001)
 * @invariant Deterministic UTF-8 byte ceiling heuristic (ceil(bytes / 4))
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test approxTokens("abcd") -> 1
 */
export function approxTokens(str) {
  return Math.ceil(Buffer.byteLength(String(str || ""), "utf8") / 4);
}

/**
 * @forensic-contract
 * @id GOV-CBK-002
 * @origin CoDesigned-With-Founder (CASE-001)
 * @invariant Tier-0 AGENTS.md > maxTier0Tokens MUST return status BLOCK regardless of Tier-3 presence
 * @blast-radius zero-network, read-only, no-shell
 * @golden-test evaluateCasebook(bloatedRepo, { maxTier0Tokens: 900 }).status -> "BLOCK"
 */
export function evaluateCasebook(rawRepo, options = {}) {
  const repoRoot = path.resolve(String(rawRepo || process.cwd()));
  const maxTier0Tokens = Number(options.maxTier0Tokens ?? 900);
  const failures = [];
  const warnings = [];

  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    return {
      status: "BLOCK",
      repoRoot,
      maxTier0Tokens,
      tier0Present: false,
      tier0Tokens: 0,
      tier3Present: false,
      tier3Tokens: 0,
      counts: { compiled: 0, prose: 0, open: 0, total: 0 },
      recurrence: [],
      failures: [`Repository directory does not exist: ${repoRoot}`],
      warnings: [],
    };
  }

  const tier0Candidates = [
    { label: "AGENTS.md", fullPath: path.join(repoRoot, "AGENTS.md") },
    { label: "rules/AGENTS.md", fullPath: path.join(repoRoot, "rules", "AGENTS.md") },
  ];
  const pmPath = path.join(repoRoot, "docs", "ENGINEERING_POSTMORTEMS.md");

  let tier0Present = false;
  let tier0Tokens = 0;
  for (const cand of tier0Candidates) {
    if (fs.existsSync(cand.fullPath)) {
      tier0Present = true;
      const text = fs.readFileSync(cand.fullPath, "utf8");
      tier0Tokens += approxTokens(text);
    }
  }
  if (tier0Present && tier0Tokens > maxTier0Tokens) {
    failures.push(
      `AGENTS.md Tier-0 constitution (~${tier0Tokens} tok) exceeds Tier-0 hard ceiling (${maxTier0Tokens} tok). Compile recurring rules to Tier-2 tests or move case-law to Tier-3.`
    );
  }

  if (!fs.existsSync(pmPath)) {
    if (fs.existsSync(path.join(repoRoot, ".git"))) {
      warnings.push(
        "Missing docs/ENGINEERING_POSTMORTEMS.md in git repository. Bootstrap a case-law-v1 Tier-3 Casebook so resolved incidents are captured."
      );
    }
    return {
      status: failures.length > 0 ? "BLOCK" : "PASS",
      repoRoot,
      maxTier0Tokens,
      tier0Present,
      tier0Tokens,
      tier3Present: false,
      tier3Tokens: 0,
      counts: { compiled: 0, prose: 0, open: 0, total: 0 },
      recurrence: [],
      failures,
      warnings,
    };
  }

  const pmText = fs.readFileSync(pmPath, "utf8");
  const tier3Tokens = approxTokens(pmText);
  const fmMatch = pmText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    failures.push("Missing YAML front-matter index at top of docs/ENGINEERING_POSTMORTEMS.md");
  }

  const frontMatterTags = new Set();
  if (fmMatch) {
    let inTags = false;
    for (const line of fmMatch[1].split(/\r?\n/)) {
      if (/^tags:\s*$/.test(line)) {
        inTags = true;
        continue;
      }
      if (inTags) {
        const m = line.match(/^\s+-\s+([a-z0-9-]+)\s*$/);
        if (m) frontMatterTags.add(m[1]);
        else if (/^\S/.test(line)) inTags = false;
      }
    }
  }

  const caseHeaderRe =
    /^- \*\*(CASE-\d{3})\*\*\s+`\[([^\]]+)\]`(?:\s+·\s+`([^`]+)`)?\s+·\s+`status:\s*(compiled|prose|open)`/;
  const malformedCaseRe = /^- \*\*(case-\d+|CASE-(?!\d{3}\*\*)\d+)\*\*/;
  const seenIds = new Set();
  const tagToDistinctCases = new Map();
  const counts = { compiled: 0, prose: 0, open: 0 };
  const uncommentedPmText = pmText.replace(/<!--[\s\S]*?-->/g, "");

  for (const line of uncommentedPmText.split(/\r?\n/)) {
    const bad = line.match(malformedCaseRe);
    if (bad) {
      failures.push(`Malformed case ID "${bad[1]}" (must match 3-digit CASE-NNN, e.g., CASE-001)`);
      continue;
    }
    const m = line.match(caseHeaderRe);
    if (!m) continue;
    const [, id, rawTags, , status] = m;
    if (seenIds.has(id)) {
      failures.push(`Duplicate case ID detected: ${id}`);
      continue;
    }
    seenIds.add(id);
    counts[status] += 1;

    const tags = rawTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    for (const tag of tags) {
      if (fmMatch && !frontMatterTags.has(tag)) {
        failures.push(`Tag "${tag}" used in ${id} is missing from YAML front-matter tags index`);
      }
      if (!tagToDistinctCases.has(tag)) tagToDistinctCases.set(tag, new Set());
      tagToDistinctCases.get(tag).add(id);
    }
  }

  const recurrence = [];
  for (const [tag, ids] of [...tagToDistinctCases.entries()].sort((a, b) => b[1].size - a[1].size)) {
    const count = ids.size;
    const action = count >= 5 ? "COMPACT_5_TO_1" : count >= 2 ? "PROMOTE_TO_TIER2_ORACLE" : "COLD_1X";
    if (count >= 5) {
      warnings.push(`Tag "${tag}" has ${count} distinct cases — compact 5->1 into a deterministic Tier-2 test.`);
    }
    recurrence.push({ tag, count, cases: [...ids], action });
  }

  return {
    status: failures.length > 0 ? "BLOCK" : "PASS",
    repoRoot,
    maxTier0Tokens,
    tier0Present,
    tier0Tokens,
    tier3Present: true,
    tier3Tokens,
    counts: { ...counts, total: seenIds.size },
    recurrence,
    failures,
    warnings,
  };
}
