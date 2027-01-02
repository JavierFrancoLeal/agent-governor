// Multi-app role policy, family-independence enforcement, and fallback/arbiter resolution.
// Stored at ~/.agent-governor/policy.json (global, with ~/.brain-coordinator fallback) and optional <repo>/.agent-governor/policy.json overrides.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { inferFamilyFromModel, resolveModelForAdapter } from './models.mjs';
import { isCircuitOpen, resolveGovernorHome } from './health.mjs';
import { signPolicy, verifyPolicyBytes } from './receipt-integrity.mjs';

export const HOME_DIR = resolveGovernorHome();
export const GLOBAL_POLICY_PATH = join(
  process.env.AGENT_GOVERNOR_HOME || process.env.BRAIN_COORDINATOR_HOME || join(homedir(), '.agent-governor'),
  'policy.json',
);

export function resolveOperatorPolicyPath(policyPath = GLOBAL_POLICY_PATH) {
  if (policyPath === GLOBAL_POLICY_PATH && !existsSync(policyPath) &&
      !process.env.AGENT_GOVERNOR_HOME && !process.env.BRAIN_COORDINATOR_HOME) {
    return join(homedir(), '.brain-coordinator', 'policy.json');
  }
  return policyPath;
}

function policyTrustRootForPath(policyPath) {
  if (policyPath === GLOBAL_POLICY_PATH) {
    return process.env.AGENT_GOVERNOR_HOME || join(homedir(), '.agent-governor');
  }
  return dirname(policyPath);
}

export function readOperatorPolicy(policyPath = GLOBAL_POLICY_PATH) {
  policyPath = resolveOperatorPolicyPath(policyPath);
  if (!existsSync(policyPath)) return {};
  const rawBytes = readFileSync(policyPath);
  const trustRoot = policyTrustRootForPath(policyPath);
  const hasPinnedPublicKey = existsSync(join(trustRoot, 'trust', 'receipt-signing-pub.pem'));
  if (hasPinnedPublicKey) {
    const verified = verifyPolicyBytes(rawBytes, { home: trustRoot, policyPath });
    if (!verified.ok) throw new Error(`AGENT_GOVERNOR_POLICY_INTEGRITY: ${verified.reason}`);
  }
  const parsed = JSON.parse(rawBytes.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid policy');
  if (parsed.activeAdapters !== undefined && !Array.isArray(parsed.activeAdapters)) {
    throw new Error('Invalid policy: activeAdapters must be an array of adapter IDs');
  }
  return parsed;
}

export function defaultPolicy() {
  return {
    version: 2,
    activeAdapters: ['antigravity', 'codex', 'dsh', 'glm-vibe'],
    quorum: { mode: 'perennial-3brain', minIndependentVerifiers: 2 },
    roles: {
      executor: 'antigravity',
      auditor: 'codex',
      arbiter: 'dsh',
      fallbacks: {
        executor: ['dsh', 'codex', 'claude'],
        auditor: ['dsh', 'mistral-vibe', 'glm-vibe', 'antigravity', 'claude', 'ember-openrouter'],
        arbiter: ['codex', 'mistral-vibe', 'glm-vibe', 'antigravity', 'claude', 'ember-openrouter'],
      },
    },
    privacy: {
      allowExternalApi: false,
    },
    adapters: {
      antigravity: {
        app: 'antigravity',
        model: 'auto:frontier',
        standardModel: 'auto:standard',
        reflexModel: 'auto:reflex',
        family: 'google',
        route: 'native-cli',
        ledgerOwner: 'GEMINI',
        costTier: 'subscription',
        costWeight: 3,
        privacy: 'local-cli',
        capabilities: { read: true, write: true, test: true, resume: true, auditOnly: false },
      },
      codex: {
        app: 'codex',
        model: 'auto:frontier',
        reflexModel: 'auto:reflex',
        standardModel: 'auto:standard',
        family: 'openai',
        route: 'native-cli',
        ledgerOwner: 'CODEX',
        costTier: 'subscription',
        costWeight: 2,
        privacy: 'local-cli',
        capabilities: { read: true, write: true, test: true, resume: true, auditOnly: false },
      },
      dsh: {
        app: 'dsh',
        model: 'auto:frontier',
        standardModel: 'auto:standard',
        reflexModel: 'auto:reflex',
        family: 'deepseek',
        route: 'native-cli',
        ledgerOwner: 'DEEPSEEK',
        costTier: 'api-low',
        costWeight: 1,
        privacy: 'local-cli',
        capabilities: { read: true, write: true, test: true, resume: true, auditOnly: false },
      },
      claude: {
        app: 'claude',
        model: 'auto:frontier',
        standardModel: 'auto:standard',
        reflexModel: 'auto:reflex',
        family: 'anthropic',
        route: 'native-cli',
        ledgerOwner: 'CLAUDE',
        costTier: 'subscription',
        costWeight: 2,
        privacy: 'local-cli',
        capabilities: { read: true, write: true, test: true, resume: true, auditOnly: false },
      },
      'ember-openrouter': {
        app: 'ember',
        model: 'auto:frontier',
        family: 'meta',
        route: 'openrouter',
        ledgerOwner: 'EMBER',
        costTier: 'api-payg',
        costWeight: 1,
        privacy: 'external-api',
        capabilities: { read: true, write: false, test: false, resume: false, auditOnly: true },
      },
      'mistral-vibe': {
        app: 'vibe',
        model: 'auto:standard',
        reflexModel: 'auto:reflex',
        family: 'mistral',
        route: 'native-cli',
        ledgerOwner: 'MISTRAL',
        costTier: 'free-cli',
        costWeight: 0,
        privacy: 'local-cli',
        capabilities: { read: true, write: false, test: false, resume: false, auditOnly: true },
      },
      'glm-vibe': {
        app: 'vibe',
        model: 'zai-glm-5-3',
        standardModel: 'zai-glm-5-3',
        reflexModel: 'zai-glm-5-3-flash',
        family: 'zai',
        route: 'native-cli',
        ledgerOwner: 'ZAI',
        costTier: 'free-cli',
        costWeight: 0,
        privacy: 'local-cli',
        capabilities: { read: true, write: false, test: false, resume: false, auditOnly: true },
      },
      minimax: {
        app: 'mcode',
        model: 'auto:frontier',
        standardModel: 'auto:standard',
        reflexModel: 'auto:reflex',
        family: 'minimax',
        route: 'native-cli',
        ledgerOwner: 'MINIMAX',
        costTier: 'subscription',
        costWeight: 1,
        privacy: 'local-cli',
        capabilities: { read: true, write: true, test: true, resume: true, auditOnly: false },
      },
    },
  };
}

// DeepSeek API dynamic off-peak discount window: 16:30–00:30 UTC (50% off).
export function isDeepSeekOffPeakUtc(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
  const offPeak = minuteOfDay >= 16 * 60 + 30 || minuteOfDay < 30;
  return {
    offPeak,
    discountPct: offPeak ? 50 : 0,
    windowUtc: '16:30-00:30',
    utcTime: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`,
  };
}

// Deterministic economic-thermodynamic priority ordering across active adapters:
// prepaid subscription (sunk cost) > free-cli > off-peak pay-as-you-go > peak pay-as-you-go.
export function getEconomicRoutingAdvice(policy, { nowMs = Date.now(), health = null } = {}) {
  const deepseekWindow = isDeepSeekOffPeakUtc(nowMs);
  const rankFor = (id, spec) => {
    const open = Boolean(health && isCircuitOpen(health, id, nowMs));
    const quarantine = health ? adapterQuarantineState(health, id, nowMs) : { quarantined: false };
    if (open || quarantine.quarantined) return 99;
    const tier = String(spec?.costTier || 'api-payg');
    if (tier === 'subscription') return 1;
    if (tier === 'free-cli') return 2;
    if (tier === 'api-low') return spec?.family === 'deepseek' && deepseekWindow.offPeak ? 3 : 4;
    return 5;
  };
  const ranked = (policy?.activeAdapters || [])
    .filter(id => isAdapterEnabled(policy, id))
    .map(id => {
      const spec = policy.adapters[id];
      const circuitOpen = Boolean(health && isCircuitOpen(health, id, nowMs));
      const quarantine = health ? adapterQuarantineState(health, id, nowMs) : { quarantined: false };
      const quarantined = Boolean(quarantine.quarantined);
      const isDeepSeek = spec?.family === 'deepseek';
      const costWeightRaw = typeof spec?.costWeight === 'number' ? spec.costWeight : NaN;
      const costWeight = Number.isFinite(costWeightRaw) ? costWeightRaw : null;
      return {
        id,
        family: spec?.family || 'unknown',
        costTier: spec?.costTier || 'unknown',
        costWeight,
        circuitOpen,
        quarantined,
        priority: rankFor(id, spec),
        note: circuitOpen
          ? 'circuit-open'
          : quarantined
            ? 'quarantined (consecutive failures >= 5)'
          : isDeepSeek
            ? deepseekWindow.offPeak
              ? 'off-peak 50% discount active'
              : 'peak pricing (prefer prepaid/free or defer batches to 16:30-00:30 UTC)'
            : spec?.costTier === 'subscription'
              ? 'prepaid capacity'
              : spec?.costTier === 'free-cli'
                ? 'zero marginal cost'
                : 'metered',
      };
    })
    .sort((a, b) =>
      a.priority - b.priority ||
      (a.costWeight ?? 99) - (b.costWeight ?? 99) ||
      a.id.localeCompare(b.id),
    );
  return {
    utcTime: deepseekWindow.utcTime,
    deepseekOffPeak: deepseekWindow.offPeak,
    deepseekDiscountPct: deepseekWindow.discountPct,
    deepseekWindowUtc: deepseekWindow.windowUtc,
    rankedAdapters: ranked,
  };
}

export function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function isAdapterEnabled(policy, adapterId) {
  const spec = policy?.adapters?.[adapterId];
  if (!spec) return false;
  if (spec.enabled === false) return false;
  if (Array.isArray(policy?.activeAdapters) && !policy.activeAdapters.includes(adapterId)) {
    return false;
  }
  return true;
}

export const ADAPTER_QUARANTINE_COOLDOWN_MS = Math.max(
  60_000,
  Number(process.env.AGENT_GOVERNOR_QUARANTINE_COOLDOWN_MS) || 15 * 60_000
);

/** Time-bounded quarantine: after the cooldown a quarantined adapter gets a half-open retry. */
export function adapterQuarantineState(health, id, nowMs = Date.now()) {
  const entry = health?.adapters?.[id];
  const failures = Number(entry?.consecutiveFailures || 0);
  if (!Number.isFinite(failures) || failures < 5) {
    return { quarantined: false, failures, until: null };
  }
  const lastErrorAt = Date.parse(String(entry?.lastErrorAt || ""));
  if (Number.isFinite(lastErrorAt)) {
    const until = lastErrorAt + ADAPTER_QUARANTINE_COOLDOWN_MS;
    if (nowMs >= until) return { quarantined: false, failures, until: new Date(until).toISOString(), halfOpen: true };
    return { quarantined: true, failures, until: new Date(until).toISOString() };
  }
  // Missing/unparseable timestamp (older or externally written health entry): treat as
  // half-open retry instead of permanent quarantine.
  return { quarantined: false, failures, until: null, halfOpen: true };
}

export function loadPolicy(repoRoot = '', policyPath = GLOBAL_POLICY_PATH) {
  let policy = deepMerge(defaultPolicy(), readOperatorPolicy(policyPath));
  if (![1, 2].includes(policy.quorum?.minIndependentVerifiers)) {
    throw new Error('Invalid policy: quorum.minIndependentVerifiers must be 1 or 2');
  }
  if (repoRoot) {
    const canonicalRepoPolicy = join(repoRoot, '.agent-governor', 'policy.json');
    const legacyRepoPolicy = join(repoRoot, '.brain-coordinator', 'policy.json');
    const repoPolicy = existsSync(canonicalRepoPolicy) ? canonicalRepoPolicy : legacyRepoPolicy;
    if (existsSync(repoPolicy)) {
      const parsed = JSON.parse(readFileSync(repoPolicy, 'utf8'));
      // Security invariant: repo-local policy may select roles or tighten privacy,
      // but may NEVER override adapter families/routes or enable external APIs.
      const safeRepoOverride = {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.roles && typeof parsed.roles === 'object') safeRepoOverride.roles = parsed.roles;
        if (parsed.privacy?.allowExternalApi === false) {
          safeRepoOverride.privacy = { allowExternalApi: false };
        }
      }
      policy = deepMerge(policy, safeRepoOverride);
    }
  }
  return policy;
}

export function savePolicy(policy, policyPath = GLOBAL_POLICY_PATH) {
  mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
  const tmp = `${policyPath}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, policyPath);
  const trustRoot = policyTrustRootForPath(policyPath);
  const signaturePath = `${policyPath}.sig`;
  try {
    if (existsSync(join(trustRoot, 'trust', 'receipt-signing-key.pem'))) {
      signPolicy(policyPath, { home: trustRoot });
    } else if (existsSync(signaturePath)) {
      rmSync(signaturePath, { force: true });
    }
  } catch {
    // Keep any existing sidecar: with a pinned verification key a stale or missing signature
    // must fail closed when the policy is read, never silently downgrade verification.
  }
  return policyPath;
}

export function isAdapterEligible(policy, adapterId, { requireWrite = false, isAvailable = () => true } = {}) {
  const spec = policy.adapters?.[adapterId];
  if (!spec) return { ok: false, reason: `Unknown adapter: ${adapterId}` };
  if (!isAdapterEnabled(policy, adapterId)) {
    return { ok: false, reason: `Adapter ${adapterId} is disabled in policy` };
  }
  if (requireWrite && (spec.capabilities?.write !== true || spec.capabilities?.auditOnly === true)) {
    return { ok: false, reason: `Adapter ${adapterId} does not support write execution` };
  }
  if (spec.privacy === 'external-api' && !policy.privacy?.allowExternalApi) {
    return { ok: false, reason: `Adapter ${adapterId} requires privacy.allowExternalApi=true` };
  }
  if (!isAvailable(adapterId, spec)) {
    return { ok: false, reason: `Adapter ${adapterId} is not available in this environment` };
  }
  return { ok: true, spec };
}

export function resolveRoles(policy, {
  executorOverride = '',
  auditorOverride = '',
  arbiterOverride = '',
  forbidAuditorFamilies = [],
  forbidArbiterFamilies = [],
  executorTier = 'frontier',
  tier = 'frontier',
  health = null,
  nowMs = Date.now(),
  exclude = [],
  isAvailable = () => true,
} = {}) {
  const excluded = new Set(exclude.filter(Boolean));
  const pick = (preferred, fallbacks, { requireWrite = false, forbidFamilies = new Set(), roleTier = 'frontier' } = {}) => {
    const candidates = [preferred, ...(fallbacks || [])].filter(Boolean);
    const seen = new Set();
    const skipped = [];
    for (const id of candidates) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (excluded.has(id)) {
        skipped.push({ id, reason: 'excluded/quota-exhausted' });
        continue;
      }
      if (health && isCircuitOpen(health, id, nowMs)) {
        skipped.push({ id, reason: `circuit-open until ${health.adapters[id].circuitOpenUntil}` });
        continue;
      }
      if (health) {
        const quarantine = adapterQuarantineState(health, id, nowMs);
        if (quarantine.quarantined) {
          skipped.push({
            id,
            reason: `quarantined (${quarantine.failures} consecutive failures${quarantine.until ? ` until ${quarantine.until}` : ''})`,
          });
          continue;
        }
      }
      const check = isAdapterEligible(policy, id, { requireWrite, isAvailable });
      if (!check.ok) {
        skipped.push({ id, reason: check.reason });
        continue;
      }
      const resolvedModel = resolveModelForAdapter(check.spec, roleTier);
      const effectiveFamily = inferFamilyFromModel(resolvedModel.model, check.spec.family);
      if (forbidFamilies.has(effectiveFamily)) {
        skipped.push({ id, reason: `same family (${effectiveFamily})` });
        continue;
      }
      return { id, spec: { ...check.spec, effectiveFamily }, skipped };
    }
    return { id: null, spec: null, skipped };
  };

  const executor = pick(
    executorOverride || policy.roles.executor,
    [policy.roles.executor, ...(policy.roles.fallbacks?.executor || [])],
    { requireWrite: true, roleTier: executorTier },
  );
  const execFamilies = new Set((forbidAuditorFamilies || []).filter(Boolean));
  if (execFamilies.size === 0) {
    if (executorOverride && policy.adapters?.[executorOverride]) {
      const origSpec = policy.adapters[executorOverride];
      const origResolved = resolveModelForAdapter(origSpec, executorTier);
      const origFamily = inferFamilyFromModel(origResolved.model, origSpec.family);
      if (origFamily) execFamilies.add(origFamily);
    } else if (executor.spec) {
      execFamilies.add(executor.spec.effectiveFamily || executor.spec.family);
    }
  }

  const auditor = pick(
    auditorOverride || policy.roles.auditor,
    [policy.roles.auditor, ...(policy.roles.fallbacks?.auditor || [])],
    { requireWrite: false, forbidFamilies: execFamilies, roleTier: tier },
  );

  const explicitArbiterForbids = (forbidArbiterFamilies || []).filter(Boolean);
  const usedFamilies = new Set([...execFamilies, ...explicitArbiterForbids]);
  if (explicitArbiterForbids.length === 0) {
    if (auditorOverride && policy.adapters?.[auditorOverride]) {
      const origAudSpec = policy.adapters[auditorOverride];
      const origAudResolved = resolveModelForAdapter(origAudSpec, tier);
      const origAudFamily = inferFamilyFromModel(origAudResolved.model, origAudSpec.family);
      if (origAudFamily) usedFamilies.add(origAudFamily);
    }
    if (auditor.spec) {
      usedFamilies.add(auditor.spec.effectiveFamily || auditor.spec.family);
    }
  }
  const arbiter = pick(
    arbiterOverride || policy.roles.arbiter,
    [policy.roles.arbiter, ...(policy.roles.fallbacks?.arbiter || [])],
    { requireWrite: false, forbidFamilies: usedFamilies, roleTier: 'frontier' },
  );

  return {
    executor,
    auditor,
    arbiter,
  };
}
