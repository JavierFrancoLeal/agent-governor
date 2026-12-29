// Deterministic 0-token Stratum-0 Task-Type -> { tier, effort } Classifier.
// Combines declared prompt intent (mirroring shadow-router.mjs SIGNAL_RULES),
// real Git diff paths (staged, unstaged, untracked, and BOTH sides of renames),
// and diff size. Always takes max(promptTier, diffTier, sizeTier) — never downgrades
// security, hook, policy, or renamed sensitive files to reflex.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseStructuredCouncilOutput, verifySymmetricEnvelope } from './symmetric.mjs';

export const TIER_ORDER = Object.freeze(['reflex', 'standard', 'frontier']);
export const TIER_RANK = Object.freeze({ reflex: 0, standard: 1, frontier: 2 });
export const EFFORT_FOR_TIER = Object.freeze({
  reflex: 'low',
  standard: 'medium',
  frontier: 'high',
});

const PROMPT_SIGNAL_RULES = [
  {
    tag: 'security_crypto',
    tier: 'frontier',
    re: /\b(ed25519|sha-?256|hmac|jwt|oauth|csrf|ssrf|xss|sql\s*injection|cve|vulnerab\w*|cripto\w*|crypto\w*|seguridad|security|auth(?:entic|oriz)\w*|secret\w*|private\s*key|keystore|sandbox|rls|firewall|tamper|bypass)\b/i,
  },
  {
    tag: 'legal_financial',
    tier: 'frontier',
    re: /\b(legal\w*|jur[ií]dic\w*|contrat\w*|liability|e&o|sla|crown\s*copyright|revenu\s*qu[eé]bec|imp[oô]t\w*|fiscal\w*|tax\w*|tps\/tvq|ircc|mifi|canlii|soquij|regulat\w*|normativ\w*)\b/i,
  },
  {
    tag: 'architecture_design',
    tier: 'standard',
    re: /\b(arquitectur\w*|architecture|dise[ñn]\w*|design\w*|refactor\w*|migrat\w*|migraci[oó]n\w*|protocolo|protocol|orchestrat\w*|pipeline|multi-?file|system\s*design|schema|webhook\w*|mcp\s*server|hook\w*|solow|unit-drive|shadow[- ]mode)\b/i,
  },
  {
    tag: 'bug_debug',
    tier: 'standard',
    re: /\b(bug\w*|error\w*|exception|crash\w*|stack\s*trace|traceback|fail(?:ed|ing|ure)?|fallo\w*|roto|broken|deadlock|race\s*condition|memory\s*leak|timeout|debug\w*)\b/i,
  },
  {
    tag: 'git_release',
    tier: 'standard',
    re: /\b(git\s+(?:commit|push|merge|rebase|cherry-pick|tag)|release|deploy\w*|publish|pull\s*request|changelog)\b/i,
  },
  {
    tag: 'code_edit',
    tier: 'standard',
    re: /\b(implement\w*|crea(?:r)?\s+(?:el|la|un|una)?\s*(?:m[oó]dulo|archivo|script|cli|hook|test|funci[oó]n)|write\s+(?:code|a\s+script|tests?)|edit(?:a|ar|ing)?|fix\w*|add\s+(?:a\s+)?(?:test|feature|endpoint)|node\s+--test|npm\s+test)\b/i,
  },
  {
    tag: 'docs_prose',
    tier: 'reflex',
    re: /\b(readme|resum\w*|summariz\w*|traduc\w*|translat\w*|ortograf[ií]a|redact\w*|explic\w*|explain\w*|qu[eé]\s+es|what\s+is)\b/i,
  },
];

export const FRONTIER_PATH_RE =
  /(?:^|\/)(?:hooks|rules|security|auth|crypto|contracts|schemas)\/|(?:^|\/)(?:policy\.json|hooks\.json|CONSTITUTION\.md|AGENTS\.md|GEMINI\.md|PROTOCOLO\.md|SKILL\.md|UPSTREAM_MANIFEST\.json|adapters\.mjs|coordinator\.mjs|task-router\.mjs|shadow-router\.mjs|shadow-scorecard\.mjs|mutation-evidence\.mjs|brain-coordinator-[^/]+\.mjs|minimax-dispatch\.mjs|antigravity-dispatch\.mjs)$/i;

const LOW_RISK_DOC_EXTS = new Set(['.md', '.markdown', '.txt', '.rst']);

function maxTier(a, b) {
  return (TIER_RANK[a] ?? 1) >= (TIER_RANK[b] ?? 1) ? a : b;
}

export function inspectRepoDiffForRouting(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) {
    return { ok: false, files: [], addedLines: 0, deletedLines: 0 };
  }
  const runGit = (args) =>
    spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', repoRoot, ...args], {
      encoding: 'utf8',
      timeout: 4000,
    });

  const statusRes = runGit(['status', '--porcelain', '-z', '-uall']);
  if (statusRes.status !== 0) {
    return { ok: false, files: [], addedLines: 0, deletedLines: 0 };
  }

  // Parse NUL-separated porcelain records, preserving BOTH old and new paths on renames/copies,
  // and expanding untracked directories (`-uall`) so new files inside new dirs are inspected (F-07).
  const files = new Set();
  const untrackedFiles = [];
  const tokens = String(statusRes.stdout || '').split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) {
      files.add(filePath);
      if (xy === '??') untrackedFiles.push(filePath);
    }
    if ((xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') && i + 1 < tokens.length) {
      const origPath = tokens[i + 1];
      if (origPath) files.add(origPath);
      i += 1;
    }
  }

  let addedLines = 0;
  let deletedLines = 0;
  const numstat = runGit(['diff', '--numstat', 'HEAD']);
  const statText = numstat.status === 0 ? String(numstat.stdout || '') : String(runGit(['diff', '--numstat']).stdout || '');
  for (const line of statText.split(/\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m) {
      addedLines += Number(m[1]);
      deletedLines += Number(m[2]);
    }
  }
  for (const rel of untrackedFiles) {
    try {
      const abs = join(repoRoot, rel);
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) continue;
      const content = readFileSync(abs, 'utf8');
      if (content) addedLines += content.split(/\r?\n/).length;
    } catch {
      // skip unreadable untracked files
    }
  }

  return {
    ok: true,
    files: [...files],
    addedLines,
    deletedLines,
  };
}

export function classifyTaskTier({
  prompt = '',
  diffFiles = [],
  addedLines = 0,
  deletedLines = 0,
  repoRoot = '',
} = {}) {
  let files = Array.isArray(diffFiles) ? diffFiles.map((f) => String(f || '').replace(/\\/g, '/')).filter(Boolean) : [];
  let added = Number(addedLines) || 0;
  let deleted = Number(deletedLines) || 0;

  const reasons = [];
  let repoInspectionFailed = false;
  if (files.length === 0 && repoRoot) {
    const inspected = inspectRepoDiffForRouting(repoRoot);
    if (inspected.ok) {
      files = inspected.files;
      added = inspected.addedLines;
      deleted = inspected.deletedLines;
    } else {
      repoInspectionFailed = true;
      reasons.push('repo:inspection-failed');
    }
  }

  let promptTier = null;
  const text = String(prompt || '');
  for (const rule of PROMPT_SIGNAL_RULES) {
    if (rule.re.test(text)) {
      reasons.push(`prompt:${rule.tag}`);
      promptTier = promptTier ? maxTier(promptTier, rule.tier) : rule.tier;
    }
  }

  let diffTier = null;
  if (files.length > 0) {
    let allLowRiskDocs = true;
    for (const f of files) {
      if (FRONTIER_PATH_RE.test(f)) {
        diffTier = 'frontier';
        allLowRiskDocs = false;
        reasons.push(`path:frontier:${f}`);
        break;
      }
      const ext = extname(f).toLowerCase();
      if (!LOW_RISK_DOC_EXTS.has(ext)) {
        allLowRiskDocs = false;
      }
    }
    if (!diffTier) {
      if (allLowRiskDocs) {
        diffTier = 'reflex';
        reasons.push('diff:docs-only');
      } else {
        diffTier = 'standard';
        reasons.push('diff:code-or-config');
      }
    }
  }

  const totalChangedLines = Math.max(0, added) + Math.max(0, deleted);
  let sizeTier = 'reflex';
  if (totalChangedLines > 250 || files.length > 8) {
    sizeTier = 'frontier';
    reasons.push(`size:large(${totalChangedLines}L/${files.length}F)`);
  } else if (totalChangedLines > 80 || files.length > 3) {
    sizeTier = 'standard';
    reasons.push(`size:medium(${totalChangedLines}L/${files.length}F)`);
  }

  // Combine deterministically: never downgrade below any detected tier;
  // uncertain/empty scope defaults to standard unless explicitly verified docs/reflex.
  let tier;
  if (repoInspectionFailed) {
    tier = maxTier(maxTier(promptTier || 'standard', 'standard'), sizeTier);
  } else if (!diffTier && !promptTier) {
    tier = 'standard';
    reasons.push('scope:default-standard');
  } else {
    tier = maxTier(maxTier(promptTier || 'reflex', diffTier || 'reflex'), sizeTier);
  }

  return {
    tier,
    effort: EFFORT_FOR_TIER[tier] || 'medium',
    changedFiles: files.length,
    totalChangedLines,
    reasons,
  };
}

const COST_TIER_RANK = Object.freeze({
  'free-cli': 0,
  subscription: 1,
  'api-low': 2,
  'api-payg': 3,
});

function isQuotaExhaustedAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') return true;
  if (adapter.quotaPct === 0) return true;
  if (Number(adapter.priority) >= 99) return true;
  if (/quota[-_ ]?exhausted/i.test(String(adapter.note || ''))) return true;
  return false;
}

/**
 * Resolve eligible cross-family providers AFTER requiredTier and minFamilies have been decided.
 * Enforces P0 anti-inversion: quota exhaustion NEVER downgrades a frontier requirement to reflex.
 */
export function selectTierMatchedQuorum({
  requiredTier = 'standard',
  minFamilies = 2,
  rankedAdapters = [],
  executorFamily = '',
} = {}) {
  const normTier = String(requiredTier || 'standard').toLowerCase();
  if (normTier === 'none') {
    return {
      satisfied: true,
      status: 'NO_AUDIT_REQUIRED',
      requiredTier: 'none',
      minFamilies: 0,
      selected: [],
      excluded: [],
      escalateToHuman: false,
    };
  }

  const targetCount = Math.max(1, Number(minFamilies) || 2);
  const execFam = String(executorFamily || '').trim().toLowerCase();
  const excluded = [];
  const eligible = [];

  for (const adapter of Array.isArray(rankedAdapters) ? rankedAdapters : []) {
    if (!adapter || !adapter.id) continue;
    const fam = normalizeStrictFamily(adapter.family);
    if (!fam) {
      excluded.push({ id: adapter.id, family: '', reason: 'missing-family' });
      continue;
    }
    if (adapter.circuitOpen) {
      excluded.push({ id: adapter.id, family: fam, reason: 'circuit-open' });
      continue;
    }
    if (isQuotaExhaustedAdapter(adapter)) {
      excluded.push({ id: adapter.id, family: fam, reason: 'quota-exhausted' });
      continue;
    }
    if (execFam && fam === execFam) {
      excluded.push({ id: adapter.id, family: fam, reason: 'same-family-as-executor' });
      continue;
    }
    if (Array.isArray(adapter.supportedTiers)) {
      const tiers = adapter.supportedTiers.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
      if (!tiers.includes(normTier)) {
        excluded.push({ id: adapter.id, family: fam, reason: `tier-unsupported:${normTier}` });
        continue;
      }
    }
    eligible.push({ ...adapter, family: fam });
  }

  eligible.sort((a, b) => {
    const costA = COST_TIER_RANK[String(a.costTier || '')] ?? 2;
    const costB = COST_TIER_RANK[String(b.costTier || '')] ?? 2;
    if (costA !== costB) return costA - costB;
    const prioA = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 50;
    const prioB = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 50;
    if (prioA !== prioB) return prioA - prioB;
    return String(a.id).localeCompare(String(b.id));
  });

  const selected = [];
  const seenFamilies = new Set();
  for (const adapter of eligible) {
    const fam = adapter.family;
    if (seenFamilies.has(fam)) continue;
    seenFamilies.add(fam);
    selected.push({
      id: adapter.id,
      family: fam,
      tier: normTier,
      costTier: adapter.costTier || 'unknown',
      priority: Number(adapter.priority) || 1,
    });
    if (selected.length >= targetCount) break;
  }

  const satisfied = selected.length >= targetCount;
  const status = satisfied
    ? 'QUORUM_ELIGIBLE'
    : normTier === 'frontier'
      ? 'QUORUM_BLOCKED_INSUFFICIENT_FRONTIER'
      : 'QUORUM_BLOCKED_INSUFFICIENT_FAMILIES';

  return {
    satisfied,
    status,
    requiredTier: normTier,
    minFamilies: targetCount,
    selected,
    excluded,
    escalateToHuman: !satisfied,
  };
}

/**
 * Council eligibility metadata: minimax (`mcode exec review`) only reviews diffs,
 * so open-ended non-diff architecture questions should skip it rather than fail.
 */
export function isCouncilEligibleAdapter(adapterId, { hasDiff = false } = {}) {
  const id = String(adapterId || '').toLowerCase();
  if (id === 'minimax' && !hasDiff) {
    return {
      eligible: false,
      reason: 'MINIMAX_PROMPT_UNSUPPORTED: mcode exec review only reviews the diff, so it cannot answer this request; name another family.',
    };
  }
  return { eligible: true, reason: 'ok' };
}

const VALID_FAMILY_RE = /^[a-z][a-z0-9_-]{0,63}$/i;

function normalizeStrictFamily(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  return VALID_FAMILY_RE.test(trimmed) ? trimmed : '';
}

function canonicalizeTargetPath(rawPath, repoRoot = '') {
  const raw = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  const isAbs = raw.startsWith('/');
  let cur = isAbs ? '/' : (repoRoot ? resolve(repoRoot) : process.cwd());
  try {
    cur = realpathSync(cur);
  } catch {
    // keep resolved base
  }
  const parts = raw.split('/').filter((seg) => seg && seg !== '.');
  let hops = 0;
  for (let idx = 0; idx < parts.length; idx += 1) {
    const seg = parts[idx];
    if (seg === '..') {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, seg);
    try {
      const st = lstatSync(next);
      if (st.isSymbolicLink() && hops < 40) {
        hops += 1;
        const linkTarget = readlinkSync(next).replace(/\\/g, '/');
        const linkParts = linkTarget.split('/').filter((s) => s && s !== '.');
        if (linkTarget.startsWith('/')) {
          cur = '/';
        }
        parts.splice(idx, 1, ...linkParts);
        idx -= 1;
        continue;
      }
      cur = next;
    } catch {
      cur = next;
    }
  }
  return cur.replace(/\\/g, '/');
}

/**
 * Pre-Write Council Gate (fail-closed) for protected governance/frontier surfaces.
 * Resolves symlinks (including dangling symlinks) and relative traversals via realpathSync.
 * Cryptographically verifies symmetric envelopes and rejects BLOCK/UNPARSED verdicts.
 */
export function evaluateGovernanceCouncilGate({
  targetPaths = [],
  repoRoot = '',
  councilEnvelope = null,
  minIndependentFamilies = 2,
} = {}) {
  const list = Array.isArray(targetPaths) ? targetPaths : [targetPaths];
  const protectedPaths = [];

  for (const p of list) {
    if (typeof p !== 'string' || !p.trim() || p.includes('\0')) {
      return {
        allowed: false,
        required: true,
        status: 'COUNCIL_GATE_BLOCKED',
        reason: 'unresolvable or invalid target path (fail-closed)',
        distinctFamilies: [],
        protectedPaths: [{ raw: String(p), canonical: '' }],
      };
    }
    const rawNorm = p.replace(/\\/g, '/').trim();
    const canon = canonicalizeTargetPath(rawNorm, repoRoot);
    if (FRONTIER_PATH_RE.test(rawNorm) || (canon && FRONTIER_PATH_RE.test(canon))) {
      protectedPaths.push({ raw: rawNorm, canonical: canon });
    }
  }

  if (protectedPaths.length === 0) {
    return {
      allowed: true,
      required: false,
      status: 'NON_GOVERNANCE_PATH',
      reason: 'no protected governance paths targeted',
      protectedPaths: [],
    };
  }

  const requiredFamilies = Math.max(2, Number(minIndependentFamilies) || 2);
  const sha = String(councilEnvelope?.envelopeSha256 || '').trim();
  const hasValidSha = /^[0-9a-f]{64}$/i.test(sha);
  if (!hasValidSha || !councilEnvelope || typeof councilEnvelope !== 'object') {
    return {
      allowed: false,
      required: true,
      status: 'COUNCIL_GATE_BLOCKED',
      reason: 'missing valid 64-hex council envelopeSha256 before modifying protected governance paths',
      distinctFamilies: [],
      protectedPaths,
    };
  }

  // Always cryptographically verify the full symmetric envelope (fail-closed against synthetic/tampered objects).
  const verified = verifySymmetricEnvelope(councilEnvelope);
  if (!verified.ok) {
    return {
      allowed: false,
      required: true,
      status: 'COUNCIL_GATE_BLOCKED',
      reason: `council envelope integrity check failed: ${verified.reason || 'sha256 mismatch'}`,
      distinctFamilies: [],
      protectedPaths,
    };
  }

  const vc = councilEnvelope?.deviationMatrix?.verdictCounts;
  if (vc && Number(vc.BLOCK || 0) > 0) {
    return {
      allowed: false,
      required: true,
      status: 'COUNCIL_GATE_BLOCKED',
      reason: `council envelope contains ${vc.BLOCK} BLOCK veto(es)`,
      distinctFamilies: [],
      protectedPaths,
    };
  }

  const familiesSet = new Set();
  if (Array.isArray(councilEnvelope.results)) {
    for (const r of councilEnvelope.results) {
      if (!r || r.status !== 'ok' || !r.family) continue;
      const parsed = parseStructuredCouncilOutput(r.output);
      if (parsed.verdict === 'BLOCK') {
        return {
          allowed: false,
          required: true,
          status: 'COUNCIL_GATE_BLOCKED',
          reason: `council member ${r.adapter || r.family} issued BLOCK veto`,
          distinctFamilies: [],
          protectedPaths,
        };
      }
      if (parsed.verdict === 'APPROVE' || parsed.verdict === 'CONCERN') {
        const fam = normalizeStrictFamily(r.family);
        if (fam) familiesSet.add(fam);
      }
    }
  }
  const families = [...familiesSet];

  if (families.length < requiredFamilies) {
    return {
      allowed: false,
      required: true,
      status: 'COUNCIL_GATE_BLOCKED',
      reason: `insufficient non-blocking independent council families (${families.length}/${requiredFamilies})`,
      distinctFamilies: families,
      protectedPaths,
    };
  }

  return {
    allowed: true,
    required: true,
    status: 'COUNCIL_GATE_APPROVED',
    envelopeSha256: sha,
    distinctFamilies: families,
    protectedPaths,
  };
}
