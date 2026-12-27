// Deterministic 0-token Stratum-0 Task-Type -> { tier, effort } Classifier.
// Combines declared prompt intent (mirroring shadow-router.mjs SIGNAL_RULES),
// real Git diff paths (staged, unstaged, untracked, and BOTH sides of renames),
// and diff size. Always takes max(promptTier, diffTier, sizeTier) — never downgrades
// security, hook, policy, or renamed sensitive files to reflex.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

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

const FRONTIER_PATH_RE =
  /(?:^|\/)(?:hooks|rules|security|auth|crypto|contracts|schemas)\/|(?:^|\/)(?:policy\.json|hooks\.json|CONSTITUTION\.md|AGENTS\.md|GEMINI\.md|PROTOCOLO\.md|SKILL\.md|UPSTREAM_MANIFEST\.json|adapters\.mjs|coordinator\.mjs|brain-coordinator-[^/]+\.mjs|minimax-dispatch\.mjs|antigravity-dispatch\.mjs)$/i;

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

  const reasons = [];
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
