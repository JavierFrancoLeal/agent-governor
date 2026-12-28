import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isAdapterAvailable } from './adapters.mjs';
import { loadHealth } from './health.mjs';
import { inferFamilyFromModel, listResolvedModels } from './models.mjs';
import { isAdapterEligible, isAdapterEnabled, loadPolicy } from './policy.mjs';

export const DEFAULT_HALF_LIFE_DAYS = 21;
export const DEFAULT_EXPLORE_RATE = 0.15;
export const COLD_START_MIN_SAMPLES = 3;

export const COST_TIER_WEIGHTS = Object.freeze({
  free: 1.0,
  'free-cli': 1.0,
  subscription: 0.85,
  'api-low': 0.72,
  'pay-per-use': 0.65,
  'api-payg': 0.65,
});

const PASS_VERDICTS = new Set(['PASS', 'APPROVE', 'APPROVED', 'APROBADO', 'OK']);
const REJECT_VERDICTS = new Set([
  'REJECT',
  'BLOCK',
  'REQUEST_CHANGES',
  'FAIL',
  'FALLO',
  'RECHAZADO',
  'BLOQUEADO',
  'SOLICITAR_CAMBIOS',
  'CAMBIOS_REQUERIDOS',
]);

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

export function normalizeVerdictKind(rawVerdict) {
  const v = String(rawVerdict || '').trim().toUpperCase().replace(/\s+/g, '_');
  if (PASS_VERDICTS.has(v)) return 'PASS';
  if (REJECT_VERDICTS.has(v)) return 'REJECT';
  return 'UNPARSED';
}

export function inferDomainFromRepo(repoPath = '', taskId = '') {
  const name = basename(String(repoPath || '')).toLowerCase();
  const task = String(taskId || '').toLowerCase();
  if (/\b(lock|mutex|reclaim|concurrency|fencing)\b/.test(task)) return 'concurrency_locks';
  if (/(agent-governor|dotfiles-governance|selfcheck|governor)/.test(name)) return 'security_governance';
  if (/\b(harness|cockpit|meta-?harness)\b/.test(name)) return 'harness_orchestration';
  if (/\b(lsq|drones?|vision|ml|audio|3d)\b/.test(name)) return 'ml_spatial_systems';
  if (/\b(artificio|fanal|uber|web|app)\b/.test(name)) return 'product_app';
  return 'general';
}

export function decayWeight(timestampIso, nowMs = Date.now(), halfLifeDays = DEFAULT_HALF_LIFE_DAYS) {
  const parsed = Date.parse(String(timestampIso || ''));
  if (!Number.isFinite(parsed) || halfLifeDays <= 0) return 1;
  const ageDays = Math.max(0, (nowMs - parsed) / (24 * 60 * 60 * 1000));
  return Math.pow(0.5, ageDays / halfLifeDays);
}

function canonicalPath(p) {
  const abs = resolve(String(p || '.'));
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolveGitContextReadOnly(repoRoot) {
  const absRoot = canonicalPath(repoRoot);
  const direct = join(absRoot, '.git', 'brain-coordinator', 'task-ledger.jsonl');
  if (existsSync(direct)) {
    return { ledgerPath: canonicalPath(direct), topLevel: absRoot };
  }
  try {
    const out = execFileSync(
      'git',
      ['-C', absRoot, 'rev-parse', '--absolute-git-dir', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const [gitDir, topLevel] = out.split(/\r?\n/);
    if (gitDir) {
      const candidate = join(gitDir.trim(), 'brain-coordinator', 'task-ledger.jsonl');
      if (existsSync(candidate)) {
        return {
          ledgerPath: canonicalPath(candidate),
          topLevel: canonicalPath((topLevel || absRoot).trim()),
        };
      }
    }
  } catch {
    // Not a git repository or git unavailable; strictly read-only, never mkdirSync
  }
  return { ledgerPath: '', topLevel: absRoot };
}

function resolveLedgerPath(repoRoot) {
  return resolveGitContextReadOnly(repoRoot).ledgerPath;
}

export function discoverLocalRepoRoots(searchDirs = []) {
  const defaults = searchDirs.length > 0
    ? searchDirs
    : [
        join(homedir(), 'Documents'),
        join(homedir(), 'Trasunto'),
      ];
  const found = [];
  const seen = new Set();

  function walk(dir, depth) {
    if (depth > 4 || !dir || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const gitMarker = join(dir, '.git');
    if (existsSync(gitMarker)) {
      const ledgerFile = resolveLedgerPath(dir);
      if (ledgerFile) {
        let real = dir;
        try {
          real = realpathSync(dir);
        } catch {
          real = resolve(dir);
        }
        if (!seen.has(real)) {
          seen.add(real);
          found.push(real);
        }
      }
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const n = ent.name;
      if (
        n === '.git' ||
        n === 'node_modules' ||
        n === 'tmp' ||
        n === 'replay-tmp' ||
        n === '.venv' ||
        n === 'dist' ||
        n === 'build' ||
        n.startsWith('.')
      ) {
        continue;
      }
      walk(join(dir, n), depth + 1);
    }
  }

  for (const root of defaults) {
    walk(root, 0);
  }
  return found.sort();
}

export function readTaskLedgerEvents(repoRoot) {
  const ledgerPath = resolveLedgerPath(repoRoot);
  if (!ledgerPath) return [];
  let raw;
  try {
    raw = readFileSync(ledgerPath, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {
      // Skip malformed line without crashing telemetry aggregation
    }
  }
  return events;
}

function emptyBucket(adapter, family = '', domain = 'all') {
  return {
    adapter,
    family,
    families: family ? [family] : [],
    domain,
    raw: {
      totalVerdicts: 0,
      trueCatches: 0,
      falsePositives: 0,
      pendingVetoes: 0,
      cleanPasses: 0,
      escapedBugs: 0,
      unparsed: 0,
    },
    decayed: {
      totalVerdicts: 0,
      trueCatches: 0,
      falsePositives: 0,
      pendingVetoes: 0,
      cleanPasses: 0,
      escapedBugs: 0,
      unparsed: 0,
    },
    lastEventAt: null,
  };
}

function addToBucket(bucket, kind, weight, timestamp) {
  bucket.raw.totalVerdicts += 1;
  bucket.decayed.totalVerdicts += weight;
  bucket.raw[kind] += 1;
  bucket.decayed[kind] += weight;
  const tsMs = timestamp ? Date.parse(timestamp) : NaN;
  const curMs = bucket.lastEventAt ? Date.parse(bucket.lastEventAt) : NaN;
  if (Number.isFinite(tsMs) && (!Number.isFinite(curMs) || tsMs > curMs)) {
    bucket.lastEventAt = timestamp;
  }
}

/**
 * Reality-verifies AUDIT_VERDICT events using Wittgenstein's Ruler:
 * - A REJECT on revision H1 followed by CANDIDATE_CHANGED(baseRevision=H1 -> H2) is a True Catch.
 * - A PASS on revision H1 while another independent family's REJECT triggered CANDIDATE_CHANGED is an Escaped Bug.
 * - A REJECT on revision H1 that never caused a change while another family passed H1 (or H1 was superseded) is a False Positive.
 */
export function analyzeLedgerEvents(
  events,
  { repoRoot = '', nowMs = Date.now(), halfLifeDays = DEFAULT_HALF_LIFE_DAYS } = {},
) {
  // Record the chronological index of each CANDIDATE_CHANGED(base -> next) so only changes
  // that occur AFTER a verdict can count as causal evidence for that verdict.
  const changeIndicesByBase = new Map();
  const verdictsByCandidate = new Map();

  // Note: AUDIT_VERDICT_SELF events are intentionally excluded from independent empirical
  // scoring because self-audits must never earn verifier quality credit.
  for (let idx = 0; idx < events.length; idx += 1) {
    const ev = events[idx];
    if (!ev || typeof ev !== 'object') continue;
    const taskScope = String(ev.taskId || '').trim();
    if (ev.eventType === 'CANDIDATE_CHANGED') {
      const base = String(ev.baseRevision || '').trim();
      const next = String(ev.candidateHash || '').trim();
      if (base && next && base !== next) {
        const key = `${taskScope}::${base}`;
        if (!changeIndicesByBase.has(key)) changeIndicesByBase.set(key, []);
        changeIndicesByBase.get(key).push(idx);
      }
    } else if (ev.eventType === 'AUDIT_VERDICT') {
      const cand = String(ev.candidateHash || '').trim() || `seq-${ev.seq || idx}`;
      const key = `${taskScope}::${cand}`;
      if (!verdictsByCandidate.has(key)) verdictsByCandidate.set(key, []);
      verdictsByCandidate.get(key).push({ ev, idx });
    }
  }

  const byAdapter = new Map();
  const byDomainAdapter = new Map();
  const byModelTier = new Map();

  function getBuckets(actor, family, domain, meta = null) {
    if (!byAdapter.has(actor)) byAdapter.set(actor, emptyBucket(actor, family, 'all'));
    const overall = byAdapter.get(actor);
    if (!overall.family && family) overall.family = family;
    if (family && !overall.families.includes(family)) overall.families.push(family);

    const dk = `${domain}::${actor}`;
    if (!byDomainAdapter.has(dk)) byDomainAdapter.set(dk, emptyBucket(actor, family, domain));
    const dom = byDomainAdapter.get(dk);
    if (!dom.family && family) dom.family = family;
    if (family && !dom.families.includes(family)) dom.families.push(family);

    const out = [overall, dom];
    const model = String(meta?.model || '').trim();
    if (model) {
      const tier = String(meta?.tier || '').trim().toLowerCase() || 'unknown';
      const effort = String(meta?.effort || '').trim().toLowerCase() || 'medium';
      const mk = JSON.stringify([actor, model, tier, effort]);
      if (!byModelTier.has(mk)) {
        const b = emptyBucket(actor, family, 'all');
        b.model = model;
        b.tier = tier;
        b.effort = effort;
        byModelTier.set(mk, b);
      }
      const mb = byModelTier.get(mk);
      if (!mb.family && family) mb.family = family;
      if (family && !mb.families.includes(family)) mb.families.push(family);
      out.push(mb);
    }
    return out;
  }

  for (const [cand, entries] of verdictsByCandidate.entries()) {
    const changeIndices = changeIndicesByBase.get(cand) || [];
    const maxChangeIdx = changeIndices.length > 0 ? changeIndices[changeIndices.length - 1] : -1;

    // Collect families whose REJECT actually preceded a subsequent CANDIDATE_CHANGED
    const causalRejectFamilies = new Set();
    const passingFamilies = new Set();
    for (const { ev, idx } of entries) {
      const actor = String(ev.actor || '').trim().toLowerCase();
      if (!actor || actor === 'worktree') continue;
      const kind = normalizeVerdictKind(ev.verdict);
      const fam = String(ev.family || ev.actor || '').trim().toLowerCase();
      if (kind === 'REJECT' && maxChangeIdx > idx) causalRejectFamilies.add(fam);
      if (kind === 'PASS') passingFamilies.add(fam);
    }

    for (const { ev, idx } of entries) {
      const actor = String(ev.actor || '').trim().toLowerCase();
      if (!actor || actor === 'worktree') continue;
      const family = String(ev.family || '').trim().toLowerCase();
      const domain = inferDomainFromRepo(repoRoot || ev.worktree || '', ev.taskId || '');
      const w = decayWeight(ev.timestamp, nowMs, halfLifeDays);
      const kind = normalizeVerdictKind(ev.verdict);
      const famKey = family || actor;
      const buckets = getBuckets(actor, family, domain, ev.meta);

      let outcome;
      if (kind === 'UNPARSED') {
        outcome = 'unparsed';
      } else if (kind === 'REJECT') {
        const causedLaterChange = maxChangeIdx > idx;
        if (causedLaterChange) {
          outcome = 'trueCatches';
        } else {
          // Only mark as falsePositive when another independent family explicitly PASSED
          // the same candidate revision without a subsequent change; otherwise keep as pendingVeto.
          const otherFamilyPassed = [...passingFamilies].some((f) => f !== famKey);
          outcome = otherFamilyPassed ? 'falsePositives' : 'pendingVetoes';
        }
      } else {
        // PASS: escapedBug if another independent family's REJECT on the same revision
        // subsequently triggered a real CANDIDATE_CHANGED after this PASS.
        const otherFamilyRejectedAndFixed = maxChangeIdx > idx && [...causalRejectFamilies].some((f) => f !== famKey);
        outcome = otherFamilyRejectedAndFixed ? 'escapedBugs' : 'cleanPasses';
      }

      for (const b of buckets) {
        addToBucket(b, outcome, w, ev.timestamp);
      }
    }
  }

  return {
    byAdapter,
    byDomainAdapter,
    byModelTier,
    eventCount: events.length,
    candidateCount: verdictsByCandidate.size,
  };
}

function mergeBuckets(targetMap, sourceMap) {
  for (const [key, src] of sourceMap.entries()) {
    if (!targetMap.has(key)) {
      targetMap.set(key, {
        adapter: src.adapter,
        family: src.family,
        families: [...(src.families || (src.family ? [src.family] : []))],
        domain: src.domain,
        ...(src.model ? { model: src.model, tier: src.tier || '', effort: src.effort || '' } : {}),
        raw: { ...src.raw },
        decayed: { ...src.decayed },
        lastEventAt: src.lastEventAt,
      });
      continue;
    }
    const dst = targetMap.get(key);
    if (!dst.family && src.family) dst.family = src.family;
    for (const f of src.families || (src.family ? [src.family] : [])) {
      if (f && !dst.families.includes(f)) dst.families.push(f);
    }
    for (const field of Object.keys(dst.raw)) {
      dst.raw[field] += src.raw[field];
      dst.decayed[field] += src.decayed[field];
    }
    if (src.lastEventAt && (!dst.lastEventAt || Date.parse(src.lastEventAt) > Date.parse(dst.lastEventAt))) {
      dst.lastEventAt = src.lastEventAt;
    }
  }
}

export function computeCapabilityFingerprint({
  adapter = '',
  model = '',
  effort = 'medium',
  driverVersion = 'unknown',
} = {}) {
  const payload = JSON.stringify({
    adapter: String(adapter || '').trim().toLowerCase(),
    model: String(model || '').trim(),
    effort: String(effort || 'medium').trim().toLowerCase(),
    driverVersion: String(driverVersion || 'unknown').trim(),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function deriveLifecycleState({ healthEntry = null, driverProbe = null, coldStart = false } = {}) {
  if (driverProbe && driverProbe.invariantsOk === false) return 'QUARANTINED';
  const consec = Number(healthEntry?.consecutiveFailures || 0);
  if (consec >= 5) return 'QUARANTINED';
  if (consec >= 2) return 'DEGRADED';
  if (driverProbe && driverProbe.versionDrifted === true) return 'PROBATION';
  if (coldStart) return 'PROBATION';
  return 'QUALIFIED';
}

export function scoreBucket(
  bucket,
  {
    healthEntry = null,
    costTier = 'subscription',
    resolvedModels = null,
    enabled = true,
    privacyEligible = true,
    effectiveFamily = '',
    driverProbe = null,
    installedOverride = null,
  } = {},
) {
  const d = bucket.decayed;
  const r = bucket.raw;
  const catchPrecision = (d.trueCatches + 1.5) / (d.trueCatches + d.falsePositives + 3.0);
  const passSafety = (d.cleanPasses + 1.5) / (d.cleanPasses + d.escapedBugs * 2.5 + 3.0);
  const parseCleanliness = (d.totalVerdicts - d.unparsed + 1.5) / (d.totalVerdicts + 1.5);
  const catchYield = d.totalVerdicts > 0
    ? Math.min(1, (d.trueCatches + 0.5) / (d.totalVerdicts * 0.4 + 1.5))
    : 0.5;

  const qualityScore = round1(
    100 * (0.40 * catchPrecision + 0.30 * passSafety + 0.15 * parseCleanliness + 0.15 * catchYield),
  );
  const reliabilityPrior = typeof healthEntry?.reliabilityPrior === 'number'
    ? round3(healthEntry.reliabilityPrior)
    : 0.75;
  const costWeight = COST_TIER_WEIGHTS[costTier] ?? 0.75;
  const efficiencyScore = round1(qualityScore * reliabilityPrior * costWeight);
  const coldStart = r.totalVerdicts < COLD_START_MIN_SAMPLES;
  const primaryFamily = effectiveFamily || bucket.family || '';
  const families = [...new Set([primaryFamily, ...(bucket.families || [])].filter(Boolean))];
  const driverVersion = driverProbe?.cliVersion || 'unknown';
  const installed = typeof installedOverride === 'boolean'
    ? installedOverride
    : (driverProbe && Object.hasOwn(driverProbe, 'installed') ? driverProbe.installed !== false : true);
  const lifecycleState = deriveLifecycleState({ healthEntry, driverProbe, coldStart });
  const capabilityFingerprint = computeCapabilityFingerprint({
    adapter: bucket.adapter,
    model: bucket.model || resolvedModels?.standard || resolvedModels?.frontier || '',
    effort: bucket.effort || 'medium',
    driverVersion,
  });

  return {
    adapter: bucket.adapter,
    family: primaryFamily,
    families,
    domain: bucket.domain,
    ...(bucket.model ? { model: bucket.model, tier: bucket.tier || '', effort: bucket.effort || '' } : {}),
    enabled: enabled !== false,
    installed,
    privacyEligible: privacyEligible !== false,
    lifecycleState,
    driverVersion,
    capabilityFingerprint,
    costTier,
    costWeight,
    models: resolvedModels || null,
    coldStart,
    qualityScore,
    efficiencyScore,
    reliabilityPrior,
    health: healthEntry
      ? {
          successes: healthEntry.successes || 0,
          failures: healthEntry.failures || 0,
          consecutiveFailures: healthEntry.consecutiveFailures || 0,
          circuitOpenUntil: healthEntry.circuitOpenUntil || null,
          quotaRefreshAt: healthEntry.quotaRefreshAt || null,
          lastErrorClass: healthEntry.lastErrorClass || null,
        }
      : null,
    counts: { ...r },
    metrics: {
      catchPrecision: round3(catchPrecision),
      passSafety: round3(passSafety),
      parseCleanliness: round3(parseCleanliness),
    },
    lastEventAt: bucket.lastEventAt,
  };
}

export function buildEmpiricalLeaderboard({
  repoRoots = [],
  allRepos = false,
  searchDirs = [],
  domainFilter = '',
  halfLifeDays = DEFAULT_HALF_LIFE_DAYS,
  exploreRate = DEFAULT_EXPLORE_RATE,
  nowMs = Date.now(),
  policy = null,
  health = null,
  driverProbes = null,
} = {}) {
  const effectivePolicy = policy || loadPolicy();
  const effectiveHealth = health || loadHealth();
  const resolvedModels = listResolvedModels(effectivePolicy);

  const roots = allRepos
    ? discoverLocalRepoRoots(searchDirs)
    : (repoRoots.length > 0 ? repoRoots : [process.cwd()]);

  const mergedOverall = new Map();
  const mergedByDomain = new Map();
  const mergedByModelTier = new Map();
  let totalEvents = 0;
  const scannedRepos = [];
  const seenLedgers = new Set();

  for (const root of roots) {
    const ctx = resolveGitContextReadOnly(root);
    if (!ctx.ledgerPath || seenLedgers.has(ctx.ledgerPath)) continue;
    seenLedgers.add(ctx.ledgerPath);
    const events = readTaskLedgerEvents(root);
    if (events.length === 0) continue;
    const canonicalRoot = ctx.topLevel || canonicalPath(root);
    scannedRepos.push({ repo: canonicalRoot, domain: inferDomainFromRepo(canonicalRoot), events: events.length });
    totalEvents += events.length;
    const analyzed = analyzeLedgerEvents(events, { repoRoot: canonicalRoot, nowMs, halfLifeDays });
    mergeBuckets(mergedOverall, analyzed.byAdapter);
    mergeBuckets(mergedByDomain, analyzed.byDomainAdapter);
    mergeBuckets(mergedByModelTier, analyzed.byModelTier);
  }

  // Ensure all configured adapters appear (as coldStart if they have 0 verdicts yet)
  for (const [adapterId, spec] of Object.entries(effectivePolicy.adapters || {})) {
    if (!mergedOverall.has(adapterId)) {
      mergedOverall.set(adapterId, emptyBucket(adapterId, spec?.family || '', 'all'));
    }
  }

  function enrichRow(bucket) {
    const spec = effectivePolicy.adapters?.[bucket.adapter] || {};
    const healthEntry = effectiveHealth?.adapters?.[bucket.adapter] || null;
    const modelInfo = resolvedModels?.[bucket.adapter] || null;
    const compactModels = modelInfo
      ? {
          reflex: modelInfo.reflex?.model || null,
          standard: modelInfo.standard?.model || null,
          frontier: modelInfo.frontier?.model || null,
        }
      : null;
    const elig = isAdapterEligible(effectivePolicy, bucket.adapter, { isAvailable: () => true });
    const privacyEligible = !(spec.privacy === 'external-api' && !effectivePolicy?.privacy?.allowExternalApi) &&
      (elig.ok || !/allowExternalApi/i.test(String(elig.reason || '')));
    const effectiveFamily = inferFamilyFromModel(
      bucket.model || compactModels?.frontier || compactModels?.standard || '',
      bucket.family || spec.family || '',
    );
    const driverProbe = driverProbes?.[bucket.adapter] || null;
    const installedOverride =
      spec.app === 'generic-cli' || spec.bin
        ? isAdapterAvailable(bucket.adapter, spec)
        : (driverProbe && Object.hasOwn(driverProbe, 'installed')
            ? driverProbe.installed !== false
            : (spec.app ? isAdapterAvailable(bucket.adapter, spec) : true));
    return scoreBucket(bucket, {
      healthEntry,
      costTier: spec.costTier || 'subscription',
      resolvedModels: compactModels,
      enabled: isAdapterEnabled(effectivePolicy, bucket.adapter),
      privacyEligible,
      effectiveFamily,
      driverProbe,
      installedOverride,
    });
  }

  const overall = [...mergedOverall.values()]
    .map(enrichRow)
    .sort((a, b) => b.qualityScore - a.qualityScore || b.efficiencyScore - a.efficiencyScore);

  const efficiencyRanking = [...overall].sort(
    (a, b) => b.efficiencyScore - a.efficiencyScore || b.qualityScore - a.qualityScore,
  );

  const domainsMap = new Map();
  for (const bucket of mergedByDomain.values()) {
    if (domainFilter && bucket.domain !== domainFilter) continue;
    if (!domainsMap.has(bucket.domain)) domainsMap.set(bucket.domain, []);
    domainsMap.get(bucket.domain).push(enrichRow(bucket));
  }

  const byDomain = {};
  for (const [dom, rows] of [...domainsMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const byQuality = [...rows].sort((a, b) => b.qualityScore - a.qualityScore || b.counts.totalVerdicts - a.counts.totalVerdicts);
    const byEfficiency = [...rows].sort((a, b) => b.efficiencyScore - a.efficiencyScore || b.qualityScore - a.qualityScore);
    byDomain[dom] = {
      bestQuality: byQuality[0] || null,
      bestEfficiency: byEfficiency[0] || null,
      rankings: byQuality,
    };
  }

  const byModelTier = [...mergedByModelTier.values()]
    .map(enrichRow)
    .sort((a, b) => b.qualityScore - a.qualityScore || b.efficiencyScore - a.efficiencyScore);

  return {
    schemaVersion: 'via-negativa-leaderboard.v1',
    generatedAt: new Date(nowMs).toISOString(),
    halfLifeDays,
    exploreRate,
    scannedRepos,
    totalEvents,
    overall,
    efficiencyRanking,
    byModelTier,
    byDomain,
  };
}

/**
 * Builds the full ordered fallback queue for dispatch (Via Negativa elimination first):
 * eliminates disabled, privacy-blocked, QUARANTINED, circuit-open, quota-exhausted,
 * and forbidden-family adapters, then returns all remaining eligible candidates ordered
 * by quality or efficiency with auditable axes.
 */
export function buildFallbackOrder(
  leaderboard,
  domain = 'general',
  {
    optimizeFor = 'quality',
    forbidFamilies = [],
    nowMs = Date.now(),
  } = {},
) {
  const forbidden = new Set(forbidFamilies.map((f) => String(f || '').trim().toLowerCase()).filter(Boolean));
  const domainRows = leaderboard?.byDomain?.[domain]?.rankings || [];
  const overallRows = leaderboard?.overall || [];
  const isEligibleRow = (r) => {
    if (r.enabled === false || r.installed === false || r.privacyEligible === false) return false;
    if (r.lifecycleState === 'QUARANTINED') return false;
    const circuitUntil = r.health?.circuitOpenUntil ? Date.parse(r.health.circuitOpenUntil) : NaN;
    if (Number.isFinite(circuitUntil) && circuitUntil > nowMs) return false;
    const quotaUntil = r.health?.quotaRefreshAt ? Date.parse(r.health.quotaRefreshAt) : NaN;
    if (Number.isFinite(quotaUntil) && quotaUntil > nowMs) return false;
    const rowFamilies = Array.isArray(r.families) && r.families.length > 0 ? r.families : [r.family];
    return !rowFamilies.some((f) => forbidden.has(String(f || '').trim().toLowerCase()));
  };
  const eligibleDomain = domainRows.filter(isEligibleRow);
  const seenAdapters = new Set(eligibleDomain.map((r) => r.adapter));
  const extraOverall = overallRows.filter((r) => isEligibleRow(r) && !seenAdapters.has(r.adapter));
  const sortFn = (a, b) =>
    optimizeFor === 'efficiency'
      ? b.efficiencyScore - a.efficiencyScore || b.qualityScore - a.qualityScore
      : b.qualityScore - a.qualityScore || b.efficiencyScore - a.efficiencyScore;
  const sorted = [...[...eligibleDomain].sort(sortFn), ...[...extraOverall].sort(sortFn)];
  return {
    domain,
    optimizeFor,
    candidates: sorted.map((r, idx) => ({
      rank: idx + 1,
      adapter: r.adapter,
      family: r.family,
      lifecycleState: r.lifecycleState || 'QUALIFIED',
      capabilityFingerprint: r.capabilityFingerprint || null,
      models: r.models || null,
      costTier: r.costTier,
      qualityScore: r.qualityScore,
      efficiencyScore: r.efficiencyScore,
      reliabilityPrior: r.reliabilityPrior,
    })),
  };
}

export function recommendForDomain(
  leaderboard,
  domain = 'general',
  {
    optimizeFor = 'quality',
    exploreRate = typeof leaderboard?.exploreRate === 'number' ? leaderboard.exploreRate : DEFAULT_EXPLORE_RATE,
    exploreSeed = null,
    forbidFamilies = [],
    nowMs = Date.now(),
  } = {},
) {
  const ordered = buildFallbackOrder(leaderboard, domain, { optimizeFor, forbidFamilies, nowMs });
  if (ordered.candidates.length === 0) {
    return { adapter: null, mode: 'none', reason: 'NO_ELIGIBLE_ADAPTER', fallbackQueue: [] };
  }

  const forbidden = new Set(forbidFamilies.map((f) => String(f || '').trim().toLowerCase()).filter(Boolean));
  const isColdEligible = (r) => {
    if (!r.coldStart || r.enabled === false || r.installed === false || r.privacyEligible === false || r.lifecycleState === 'QUARANTINED') return false;
    const circuitUntil = r.health?.circuitOpenUntil ? Date.parse(r.health.circuitOpenUntil) : NaN;
    if (Number.isFinite(circuitUntil) && circuitUntil > nowMs) return false;
    const quotaUntil = r.health?.quotaRefreshAt ? Date.parse(r.health.quotaRefreshAt) : NaN;
    if (Number.isFinite(quotaUntil) && quotaUntil > nowMs) return false;
    const rowFamilies = Array.isArray(r.families) && r.families.length > 0 ? r.families : [r.family];
    return !rowFamilies.some((f) => forbidden.has(String(f || '').trim().toLowerCase()));
  };

  const seed = typeof exploreSeed === 'number' && Number.isFinite(exploreSeed)
    ? exploreSeed
    : Math.random();

  if (exploreRate > 0 && seed < exploreRate) {
    const coldCandidates = (leaderboard?.overall || []).filter(isColdEligible);
    if (coldCandidates.length > 0) {
      const idx = Math.min(
        coldCandidates.length - 1,
        Math.max(0, Math.floor((seed / exploreRate) * coldCandidates.length)),
      );
      const pick = coldCandidates[idx];
      return {
        adapter: pick.adapter,
        family: pick.family,
        mode: 'explore',
        reason: 'COLD_START_EXPLORATION',
        qualityScore: pick.qualityScore,
        efficiencyScore: pick.efficiencyScore,
        fallbackQueue: ordered.candidates,
      };
    }
  }

  const best = ordered.candidates[0];
  return {
    adapter: best.adapter,
    family: best.family,
    mode: 'exploit',
    reason: optimizeFor === 'efficiency' ? 'EMPIRICAL_BEST_EFFICIENCY' : 'EMPIRICAL_BEST_QUALITY',
    qualityScore: best.qualityScore,
    efficiencyScore: best.efficiencyScore,
    fallbackQueue: ordered.candidates,
  };
}
