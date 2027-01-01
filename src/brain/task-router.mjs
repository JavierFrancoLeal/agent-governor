// Deterministic 0-token Stratum-0 Task-Type -> { tier, effort } Classifier.
// Combines declared prompt intent (mirroring shadow-router.mjs SIGNAL_RULES),
// real Git diff paths (staged, unstaged, untracked, and BOTH sides of renames),
// and diff size. Always takes max(promptTier, diffTier, sizeTier) — never downgrades
// security, hook, policy, or renamed sensitive files to reflex.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseStructuredCouncilOutput, verifySymmetricEnvelope } from './symmetric.mjs';
import { evaluateSynthesisCoverage } from './council-coverage.mjs';
import { adapterQuarantineState, isAdapterEnabled, isDeepSeekOffPeakUtc } from './policy.mjs';
import { isCircuitOpen } from './health.mjs';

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
  /(?:^|\/)(?:hooks|rules|security|auth|crypto|contracts|schemas|prompts)\/|(?:^|\/)(?:policy\.json|hooks\.json|CONSTITUTION\.md|AGENTS\.md|GEMINI\.md|PROTOCOLO\.md|SKILL\.md|UPSTREAM_MANIFEST\.json|adapters\.mjs|coordinator\.mjs|task-router\.mjs|shadow-router\.mjs|shadow-scorecard\.mjs|mutation-evidence\.mjs|brain-coordinator-[^/]+\.mjs|minimax-dispatch\.mjs|antigravity-dispatch\.mjs)$/i;

const STRUCTURAL_PROMPT_SIGNAL_RULES = [
  {
    tag: 'structural_router_containment',
    re: /\b(router|routing|stop[- ]?gate|containment|tier[- ]?inversion|quorum|council|governance|audit[- ]?obligation|policy\.json|hooks?\.json|fail[- ]?closed|toctou|blast[- ]?radius|red[- ]?first)\b/i,
  },
  {
    tag: 'structural_architecture',
    re: /\b(arquitectur\w*|architecture|redesign\w*|redise[ñn]\w*|system\s+design|protocolo|protocol|orchestrat\w*|multi-?brain|cross-?family|migration\s+plan|plan\s+de\s+migraci[oó]n|refactor\s+(?:core|engine|pipeline))\b/i,
  },
  {
    tag: 'structural_security_legal',
    re: /\b(ed25519|sha-?256|hmac|jwt|oauth|csrf|ssrf|xss|sql\s*injection|cve|vulnerab\w*|cripto\w*|crypto\w*|seguridad|security|auth(?:entic|oriz)\w*|secret\w*|private\s*key|sandbox|rls|firewall|tamper|bypass|legal\w*|jur[ií]dic\w*|contrat\w*|liability|fiscal\w*|tax\w*|revenu\s*qu[eé]bec|imp[oô]t\w*|regulat\w*|normativ\w*)\b/i,
  },
];

const COMMIT_PUSH_PROMPT_RE = /\b(git\s+(?:commit|push|merge|rebase|cherry-pick|tag)|commit\s+and\s+push|push\s+to\s+(?:origin|main|remote))\b/i;

export function detectStructuralPromptSignals(prompt = '') {
  const text = String(prompt || '');
  const matched = [];
  for (const rule of STRUCTURAL_PROMPT_SIGNAL_RULES) {
    if (rule.re.test(text)) matched.push(rule.tag);
  }
  return matched;
}

/**
 * Single Core Stratum-0 Risk -> Persisted Audit Obligation function.
 * Fail-closed by default:
 * - Any sensitive path (router, gates, policies, prompts, security, legal/fiscal), multi-file edit,
 *   commit/push, ambiguous scope, structural question (even with 0 writes), or non-passing Stratum-0
 *   requires `frontier` (2 independent families).
 * - Bounded `standard` lane: single local utility script edit (non-sensitive, <=250 lines, non-ambiguous)
 *   with Stratum-0 tests passing releases with 2 independent `standard` receipts.
 */
export function deriveAuditObligation({
  prompt = '',
  diffFiles = [],
  addedLines = 0,
  deletedLines = 0,
  repoRoot = '',
  evidenceDigest = '',
  policyVersion = '2',
  hasGitCommitOrPush = false,
  stratum0Passed = false,
  ambiguousScope = false,
  hasMutations = false,
  source = 'core',
  nowIso = new Date().toISOString(),
} = {}) {
  let files = Array.isArray(diffFiles) ? diffFiles.map((f) => String(f || '').replace(/\\/g, '/')).filter(Boolean) : [];
  let added = Number(addedLines) || 0;
  let deleted = Number(deletedLines) || 0;
  let repoInspectionFailed = false;

  // F06: For 0-write prompt/council obligations (hasMutations=false), repoRoot only binds workspace_root
  // and must NOT pull dirty working-tree files into the prompt obligation.
  const shouldInspectRepo = Boolean(repoRoot) && (Boolean(hasMutations) || (source !== 'prompt' && source !== 'council'));
  if (shouldInspectRepo && (files.length === 0 || (added === 0 && deleted === 0))) {
    const inspected = inspectRepoDiffForRouting(repoRoot);
    if (inspected.ok) {
      if (files.length === 0) files = inspected.files;
      if (added === 0 && deleted === 0) {
        added = inspected.addedLines;
        deleted = inspected.deletedLines;
      }
    } else {
      // Fail-closed (F06): if repoRoot was supplied and inspection failed, never allow standard lane.
      repoInspectionFailed = true;
    }
  }

  const reasons = [];
  const structuralSignals = detectStructuralPromptSignals(prompt);
  for (const tag of structuralSignals) reasons.push(`prompt:${tag}`);

  const commitOrPush = Boolean(hasGitCommitOrPush) || COMMIT_PUSH_PROMPT_RE.test(String(prompt || ''));
  if (commitOrPush) reasons.push('action:commit-or-push');

  const effectiveHasMutations = Boolean(hasMutations) || files.length > 0;
  const totalChangedLines = Math.max(0, added) + Math.max(0, deleted);
  const sensitiveFiles = files.filter((f) => FRONTIER_PATH_RE.test(f));
  if (sensitiveFiles.length > 0) reasons.push(`path:frontier:${sensitiveFiles[0]}`);
  if (files.length > 1) reasons.push(`scope:multi-file(${files.length})`);
  if (totalChangedLines > 250) reasons.push(`size:large(${totalChangedLines}L)`);
  if (ambiguousScope || repoInspectionFailed || (effectiveHasMutations && files.length === 0)) {
    reasons.push('scope:ambiguous-fail-closed');
  }

  let tier = 'none';
  const isAmbiguous = Boolean(ambiguousScope) || repoInspectionFailed;
  if (isAmbiguous) {
    // Fail-closed: ambiguous scope or failed repo inspection ALWAYS requires frontier.
    tier = 'frontier';
  } else if (!effectiveHasMutations && !commitOrPush) {
    if (structuralSignals.length > 0) {
      tier = 'frontier';
      reasons.push('obligation:structural-no-write');
    } else {
      tier = 'none';
      reasons.push('obligation:none');
    }
  } else {
    const forcesFrontier =
      sensitiveFiles.length > 0 ||
      structuralSignals.length > 0 ||
      commitOrPush ||
      files.length !== 1 ||
      totalChangedLines > 250 ||
      stratum0Passed !== true;

    if (forcesFrontier) {
      tier = 'frontier';
      if (stratum0Passed !== true && files.length === 1 && sensitiveFiles.length === 0) {
        reasons.push('stratum0:not-passed');
      }
    } else {
      tier = 'standard';
      reasons.push('lane:bounded-single-utility-stratum0-pass');
    }
  }

  const normPolicyVersion = String(policyVersion || '2');
  const trimmedPrompt = String(prompt || '').trim();
  const baseDigest = String(evidenceDigest || '').trim();
  // Bind 0-write prompt/council obligations to both workspace digest and prompt hash
  // so receipts from structural question A can never satisfy structural question B.
  const normDigest =
    !effectiveHasMutations && (source === 'prompt' || source === 'council') && trimmedPrompt
      ? createHash('sha256').update(`${source}|${baseDigest}|${trimmedPrompt}`).digest('hex')
      : (baseDigest || createHash('sha256').update(`${source}|${trimmedPrompt}|${files.join(',')}`).digest('hex'));
  const obligationId = createHash('sha256')
    .update(`${normPolicyVersion}|${tier}|${normDigest}|${source}`)
    .digest('hex')
    .slice(0, 24);

  return {
    obligation_id: obligationId,
    tier,
    min_families: tier === 'none' ? 0 : 2,
    evidence_digest: normDigest,
    workspace_revision: baseDigest,
    workspace_root: String(repoRoot || '').trim(),
    policy_version: normPolicyVersion,
    reasons,
    source: String(source || 'core'),
    created_at: nowIso,
    status: tier === 'none' ? 'satisfied' : 'open',
  };
}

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

function effectiveCostRank(adapter) {
  const ct = String(adapter?.costTier || '');
  if (ct === 'api-low') {
    return adapter?.offPeak === true ? 2 : 2.5;
  }
  return COST_TIER_RANK[ct] ?? 2.5;
}

function adapterMeetsCapacityFloor(adapter, requiredTier) {
  const reqRank = TIER_RANK[requiredTier] ?? 1;
  if (typeof adapter?.maxTier === 'string' && adapter.maxTier.trim()) {
    const maxRank = TIER_RANK[adapter.maxTier.trim().toLowerCase()];
    if (maxRank === undefined || maxRank < reqRank) return false;
  }
  if (Array.isArray(adapter?.supportedTiers)) {
    const ranks = adapter.supportedTiers
      .map((t) => TIER_RANK[String(t).trim().toLowerCase()])
      .filter((r) => r !== undefined);
    if (ranks.length === 0 || Math.max(...ranks) < reqRank) return false;
  }
  return true;
}

function isQuotaExhaustedAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') return true;
  if (adapter.quotaPct === 0) return true;
  if (Number(adapter.priority) >= 99) return true;
  if (/quota[-_ ]?exhausted/i.test(String(adapter.note || ''))) return true;
  return false;
}

/**
 * Build a single frozen, versioned `rankedAdapters` snapshot shared by Router & Stop Gate.
 * Both consumers read the exact same snapshot per decision (no drift between routing and gating).
 */
export function buildRankedAdaptersSnapshot({
  policy = null,
  health = null,
  nowMs = Date.now(),
  hostState = null,
  isAvailable = null,
} = {}) {
  const deepseekWindow = isDeepSeekOffPeakUtc(nowMs);
  const policyVersion = String(policy?.version || '2');
  const activeIds = Array.isArray(policy?.activeAdapters) ? policy.activeAdapters : Object.keys(policy?.adapters || {});

  const rawAdapters = [];
  for (const id of activeIds) {
    const spec = policy?.adapters?.[id];
    if (!spec || (policy && !isAdapterEnabled(policy, id))) continue;
    const circuitOpen = Boolean(health && isCircuitOpen(health, id, nowMs));
    const quarantine = health ? adapterQuarantineState(health, id, nowMs) : { quarantined: false, until: null };
    const quarantined = Boolean(quarantine.quarantined);
    const quotaEntry = hostState?.quotas?.[id];
    const quotaPct = Number.isFinite(Number(quotaEntry?.remainingPct))
      ? Number(quotaEntry.remainingPct)
      : (Number.isFinite(Number(spec.quotaPct)) ? Number(spec.quotaPct) : null);
    const available = typeof isAvailable === 'function' ? Boolean(isAvailable(id, spec)) : true;
    const isDeepSeek = spec.family === 'deepseek';
    const offPeak = isDeepSeek ? deepseekWindow.offPeak : false;
    const supportedTiers = Array.isArray(spec.supportedTiers) && spec.supportedTiers.length > 0
      ? spec.supportedTiers.map((t) => String(t).trim().toLowerCase()).filter((t) => TIER_RANK[t] !== undefined)
      : [
          ...(spec.reflexModel ? ['reflex'] : []),
          ...(spec.standardModel ? ['standard'] : []),
          ...(spec.model ? ['frontier'] : []),
        ];
    const declaredMaxTier = typeof spec.maxTier === 'string' && TIER_RANK[spec.maxTier.trim().toLowerCase()] !== undefined
      ? spec.maxTier.trim().toLowerCase()
      : '';
    const declaredMaxRank = declaredMaxTier ? TIER_RANK[declaredMaxTier] : 2;
    const rawSupported = supportedTiers.length > 0 ? [...new Set(supportedTiers)] : ['reflex', 'standard', 'frontier'];
    const filteredSupported = rawSupported.filter((t) => (TIER_RANK[t] ?? 0) <= declaredMaxRank);
    // F07: If an adapter declares maxTier (e.g. 'standard') with only `model` configured, keep tiers up to declaredMaxRank.
    const effectiveSupported =
      filteredSupported.length > 0
        ? filteredSupported
        : TIER_ORDER.slice(0, declaredMaxRank + 1);
    const maxRank = Math.min(declaredMaxRank, Math.max(...effectiveSupported.map((t) => TIER_RANK[t] ?? 0)));
    const maxTier = TIER_ORDER[maxRank] || 'reflex';

    const ct = String(spec.costTier || 'api-payg');
    const priority = circuitOpen || quarantined || quotaPct === 0
      ? 99
      : ct === 'subscription'
        ? 1
        : ct === 'free-cli'
          ? 2
          : ct === 'api-low'
            ? (offPeak ? 3 : 4)
            : 5;

    rawAdapters.push(Object.freeze({
      id,
      family: String(spec.family || '').trim().toLowerCase(),
      costTier: ct,
      offPeak,
      circuitOpen,
      quarantined,
      quarantineUntil: quarantine.until || null,
      quotaPct,
      available,
      supportedTiers: Object.freeze(effectiveSupported),
      maxTier,
      priority,
      note: circuitOpen
        ? 'circuit-open'
        : quarantined
          ? 'quarantined'
        : quotaPct === 0
          ? 'quota-exhausted'
          : !available
            ? 'unavailable'
            : offPeak
              ? 'off-peak 50% discount active'
              : ct,
    }));
  }

  rawAdapters.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const snapshotId = createHash('sha256')
    .update(JSON.stringify({ v: 1, pv: policyVersion, offPeak: deepseekWindow.offPeak, a: rawAdapters }))
    .digest('hex')
    .slice(0, 16);

  return Object.freeze({
    snapshot_version: 1,
    snapshot_id: snapshotId,
    policy_version: policyVersion,
    created_at: new Date(nowMs).toISOString(),
    deepseek_off_peak: deepseekWindow.offPeak,
    rankedAdapters: Object.freeze(rawAdapters),
  });
}

/**
 * Resolve eligible cross-family providers AFTER requiredTier and minFamilies have been decided.
 * Enforces P0 anti-inversion:
 *   1. Filter FIRST by capacity floor (tier >= requiredTier), closed circuit, available quota, distinct family.
 *   2. Optimize ONLY within the eligible pool by economic tier + off-peak window + deterministic tie-breaker (priority -> id).
 */
export function selectTierMatchedQuorum({
  requiredTier = 'standard',
  minFamilies = 2,
  rankedAdapters = [],
  snapshot = null,
  executorFamily = '',
} = {}) {
  const sourceAdapters = snapshot && Array.isArray(snapshot.rankedAdapters) ? snapshot.rankedAdapters : rankedAdapters;
  const snapshotMeta = snapshot
    ? {
        snapshot_id: String(snapshot.snapshot_id || ''),
        snapshot_version: Number(snapshot.snapshot_version || 1),
        policy_version: String(snapshot.policy_version || '2'),
      }
    : {};

  const normTier = String(requiredTier || 'standard').toLowerCase();
  if (normTier === 'none') {
    return {
      ...snapshotMeta,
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

  for (const adapter of Array.isArray(sourceAdapters) ? sourceAdapters : []) {
    if (!adapter || !adapter.id) continue;
    const fam = normalizeStrictFamily(adapter.family);
    if (!fam) {
      excluded.push({ id: adapter.id, family: '', reason: 'missing-family' });
      continue;
    }
    if (adapter.available === false) {
      excluded.push({ id: adapter.id, family: fam, reason: 'unavailable' });
      continue;
    }
    if (adapter.circuitOpen) {
      excluded.push({ id: adapter.id, family: fam, reason: 'circuit-open' });
      continue;
    }
    if (adapter.quarantined) {
      excluded.push({ id: adapter.id, family: fam, reason: 'quarantined' });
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
    if (!adapterMeetsCapacityFloor(adapter, normTier)) {
      excluded.push({ id: adapter.id, family: fam, reason: `tier-unsupported:${normTier}` });
      continue;
    }
    eligible.push({ ...adapter, family: fam });
  }

  eligible.sort((a, b) => {
    const costA = effectiveCostRank(a);
    const costB = effectiveCostRank(b);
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
      offPeak: Boolean(adapter.offPeak),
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
    ...snapshotMeta,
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
 * Council eligibility metadata: driven by declared driver capability (never hardcoded per-family vetoes).
 * MiniMax supports clean-room councils via `mcode exec --no-ptc --mode lightweight` (adapters.mjs).
 */
export function isCouncilEligibleAdapter(adapterId, { hasDiff = false, supportsCouncilWithoutDiff } = {}) {
  const id = String(adapterId || '').trim().toLowerCase();
  if (!id) {
    return { eligible: false, reason: 'ADAPTER_ID_REQUIRED' };
  }
  if (supportsCouncilWithoutDiff === false && !hasDiff) {
    return {
      eligible: false,
      reason: `COUNCIL_WITHOUT_DIFF_UNSUPPORTED: adapter "${id}" does not declare supportsCouncilWithoutDiff`,
    };
  }
  return { eligible: true, reason: 'ok' };
}

/**
 * Quarantine gate for future 7th+ frontier models without a registered driver (G-MINIMAX-04).
 * Unclassified models default to read-only, zero write authority, and zero quorum credit until
 * identity, conformance fixtures, negative invariants, and independence checks pass.
 */
export function classifyUnclassifiedModelQuarantine(adapterId, { knownDrivers = [], hasVerifiedEvidence = false } = {}) {
  const id = String(adapterId || '').trim().toLowerCase();
  const known = new Set(
    (Array.isArray(knownDrivers) ? knownDrivers : []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean),
  );
  if (!id || !known.has(id)) {
    return {
      quarantined: true,
      mode: 'read-only',
      canWrite: false,
      quorumCredit: false,
      reason: 'UNCLASSIFIED_MODEL_QUARANTINE',
    };
  }
  if (!hasVerifiedEvidence) {
    return {
      quarantined: true,
      mode: 'read-only',
      canWrite: false,
      quorumCredit: false,
      reason: 'UNVERIFIED_DRIVER_EVIDENCE',
    };
  }
  return {
    quarantined: false,
    mode: 'admitted',
    canWrite: true,
    quorumCredit: true,
    reason: 'VERIFIED_DRIVER_ADMITTED',
  };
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
  dispositions = null,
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

  // M-SYNTH-01: fail closed if ok council members emitted unaccounted P0/P1 claims or parse errors.
  const coverage = evaluateSynthesisCoverage(councilEnvelope, dispositions || councilEnvelope.dispositions || {});
  if (!coverage.pass) {
    return {
      allowed: false,
      required: true,
      status: 'COUNCIL_GATE_BLOCKED',
      reason: `M-SYNTH-01 synthesis coverage failed: ${coverage.reason}`,
      synthesisCoverage: coverage,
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
    synthesisCoverage: coverage,
    protectedPaths,
  };
}
