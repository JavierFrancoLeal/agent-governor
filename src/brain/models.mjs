// Dynamic tier-to-model resolver for Brain Coordinator.
// Eliminates hardcoded versioned model slugs across all 6+ harnesses (Antigravity, Codex,
// DSH, MiniMax, Mistral Vibe, Kimi, and generic-cli) by resolving capability aliases
// (auto:reflex | auto:standard | auto:frontier) from each provider's live local catalog,
// alongside a uniform ordinal effort level (low | medium | high | xhigh).
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveGovernorHome } from './health.mjs';

const CODEX_CACHE_PATH = join(homedir(), '.codex', 'models_cache.json');
const AGY_CACHE_PATH = join(homedir(), '.dsh', 'antigravity', 'models-cache.json');
const MINIMAX_CONFIG_PATH = join(homedir(), '.minimax', 'config.yaml');
const VIBE_CATALOG_PATH = join(homedir(), '.vibe', 'model_catalog_cache.json');
const KIMI_CONFIG_PATH = join(homedir(), '.kimi', 'config.json');

export function defaultEffortForTier(tier = 'frontier') {
  const t = normalizeTier(tier);
  if (t === 'reflex') return 'low';
  if (t === 'standard') return 'medium';
  return 'high';
}

export function parseSemverFromSlug(slug) {
  const m = String(slug || '').match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return [0, 0, 0];
  return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
}

export function compareVersionsDesc(a, b) {
  const va = parseSemverFromSlug(a);
  const vb = parseSemverFromSlug(b);
  for (let i = 0; i < 3; i += 1) {
    if (vb[i] !== va[i]) return vb[i] - va[i];
  }
  return String(b).localeCompare(String(a));
}

export function resolveCodexFromCatalog(models, tier = 'frontier') {
  const visible = (models || []).filter(m => m && m.slug && m.visibility !== 'hide').map(m => m.slug);
  if (visible.length === 0) return null;

  const pickBest = re => {
    const matches = visible.filter(slug => re.test(slug)).sort(compareVersionsDesc);
    return matches[0] || null;
  };

  if (tier === 'reflex') {
    return pickBest(/luna|mini|nano|flash/i) || pickBest(/sol/i) || visible[0];
  }
  if (tier === 'standard') {
    return pickBest(/sol|codex/i) || pickBest(/astra/i) || visible[0];
  }
  // frontier / pro
  return pickBest(/astra|pro|max/i) || pickBest(/sol/i) || visible[0];
}

export function readCodexCatalog(cachePath = CODEX_CACHE_PATH) {
  if (!existsSync(cachePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    return Array.isArray(parsed?.models) ? parsed.models : [];
  } catch {
    return [];
  }
}

export function readAgyCatalog(cachePath = AGY_CACHE_PATH) {
  if (!existsSync(cachePath)) return null;
  try {
    return JSON.parse(readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
}

// Parse MiniMax's local config.yaml models block (zero external deps).
// Filters strictly to MiniMax-* models so foreign-family models (e.g. DeepSeek-Flash)
// hosted inside MiniMax never contaminate the `minimax` cross-family boundary.
export function readMinimaxCatalog(configPath = process.env.MINIMAX_CONFIG_PATH || MINIMAX_CONFIG_PATH) {
  if (!existsSync(configPath)) return [];
  try {
    const lines = readFileSync(configPath, 'utf8').split(/\r?\n/);
    let inModels = false;
    let modelsIndent = -1;
    let modelEntryIndent = -1;
    let current = null;
    let inEffortOptions = false;
    let effortIndent = -1;
    const out = [];

    for (const raw of lines) {
      const stripped = raw.replace(/\s+#.*$/, '');
      if (!stripped.trim() || stripped.trimStart().startsWith('#')) continue;
      const indent = stripped.length - stripped.trimStart().length;

      if (!inModels) {
        if (/^\s*models\s*:\s*$/.test(stripped)) {
          inModels = true;
          modelsIndent = indent;
        }
        continue;
      }

      if (indent <= modelsIndent) {
        inModels = false;
        current = null;
        inEffortOptions = false;
        continue;
      }

      if (modelEntryIndent < 0 || indent === modelEntryIndent) {
        const mKey = stripped.match(/^\s*([A-Za-z0-9._-]+)\s*:\s*$/);
        if (mKey) {
          modelEntryIndent = indent;
          inEffortOptions = false;
          const rawId = mKey[1];
          if (/^minimax-/i.test(rawId)) {
            current = { id: `minimax/${rawId}`, slug: rawId, effortOptions: [] };
            out.push(current);
          } else {
            current = null;
          }
          continue;
        }
      }

      if (current) {
        if (/^\s*effortOptions\s*:\s*$/.test(stripped)) {
          inEffortOptions = true;
          effortIndent = indent;
          continue;
        }
        if (inEffortOptions) {
          if (indent <= effortIndent) {
            inEffortOptions = false;
          } else {
            const item = stripped.match(/^\s*-\s*([A-Za-z0-9_-]+)\s*$/);
            if (item) current.effortOptions.push(item[1].toLowerCase());
          }
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function resolveMinimaxFromCatalog(models, tier = 'frontier') {
  const list = (models || []).filter((m) => m && m.id && /^minimax\/minimax-/i.test(m.id));
  if (list.length === 0) return null;
  const isFlash = (m) => /(?:^|[-_.])(?:flash|lite|nano)(?:$|[-_.])/i.test(m.slug || m.id);
  const flash = list.filter(isFlash).sort((a, b) => compareVersionsDesc(a.id, b.id));
  const core = list.filter((m) => !isFlash(m)).sort((a, b) => compareVersionsDesc(a.id, b.id));
  if (tier === 'reflex') return (flash[0] || core[core.length - 1] || list[0]).id;
  return (core[0] || flash[0] || list[0]).id;
}

// Parse Vibe's local model_catalog_cache.json, selecting the newest snapshot.
// Publisher defaults to 'mistral'; the GLM adapter reads the same cache with publisher 'zai'.
export function readVibeCatalog(cachePath = process.env.VIBE_CATALOG_PATH || VIBE_CATALOG_PATH, { includeHigherPlan = false, publisher = 'mistral' } = {}) {
  if (!existsSync(cachePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return [];
    let bestEntry = null;
    for (const val of Object.values(parsed)) {
      if (!val || typeof val !== 'object' || !Array.isArray(val?.payload?.models)) continue;
      if (!bestEntry || Number(val.stored_at_timestamp || 0) > Number(bestEntry.stored_at_timestamp || 0)) {
        bestEntry = val;
      }
    }
    if (!bestEntry) return [];
    const publishers = publisher === '*' || publisher === null || publisher === undefined
      ? null
      : (Array.isArray(publisher) ? publisher : [publisher]).map((p) => String(p).toLowerCase());
    return bestEntry.payload.models
      .filter((m) => m && m.id && (!publishers || publishers.includes(String(m.publisher || '').toLowerCase())))
      .filter((m) => includeHigherPlan || !m.requires)
      .map((m) => ({
        id: String(m.id),
        reasoning: Array.isArray(m.parameters?.reasoning) ? m.parameters.reasoning.map((r) => String(r).toLowerCase()) : [],
        recommended: Boolean(m.recommended),
      }));
  } catch {
    return [];
  }
}

export function resolveVibeFromCatalog(models, tier = 'frontier', { family = 'mistral' } = {}) {
  const list = (models || []).filter((m) => m && m.id);
  if (list.length === 0) return null;
  // Vibe CLI 3.2.7 rejects `-latest` aliases (e.g. `Unknown model: mistral-medium-latest`),
  // so prefer concrete versioned slugs whenever at least one concrete model is available.
  const concrete = list.filter((m) => !/-latest$/i.test(m.id));
  const pool = concrete.length > 0 ? concrete : list;
  const sortPreferConcrete = (arr) =>
    [...arr].sort((a, b) => compareVersionsDesc(a.id, b.id));
  const pick = (re) => sortPreferConcrete(pool.filter((m) => re.test(m.id)))[0]?.id || null;
  const pickFrom = (arr, re) => sortPreferConcrete(arr.filter((m) => re.test(m.id)))[0]?.id || null;
  if (String(family || '').toLowerCase() === 'zai') {
    const glm = pool.filter((m) => /glm/i.test(m.id) || /^zai[-/]/i.test(m.id));
    const candidates = glm.length > 0 ? glm : pool;
    if (tier === 'reflex') {
      return pickFrom(candidates, /flash/i) || pickFrom(candidates, /nano|mini|small/i) || sortPreferConcrete(candidates)[0].id;
    }
    const nonFlash = candidates.filter((m) => !/flash/i.test(m.id));
    const stable = nonFlash.length > 0 ? nonFlash : candidates;
    return pickFrom(stable, /^zai-glm-5-3$/i) || pickFrom(stable, /glm-5[.-]?3/i) || sortPreferConcrete(stable)[0].id;
  }
  if (tier === 'reflex') return pick(/nano|mini|small/i) || pick(/flash/i) || sortPreferConcrete(pool)[0].id;
  if (tier === 'standard') return pick(/flash/i) || pick(/medium/i) || pick(/large/i) || sortPreferConcrete(pool)[0].id;
  return pick(/large/i) || pick(/flash/i) || pick(/medium/i) || sortPreferConcrete(pool)[0].id;
}

// Parse Kimi Code config.toml ($HOME/.kimi-code/config.toml) or legacy config.json.
export function readKimiCatalog(configPath = process.env.KIMI_CONFIG_PATH || '') {
  const explicit = String(configPath || '').trim();
  const candidates = explicit
    ? [explicit]
    : [join(homedir(), '.kimi-code', 'config.toml'), KIMI_CONFIG_PATH];

  for (const filePath of candidates) {
    if (!filePath || !existsSync(filePath)) continue;
    let text = '';
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const trimmed = text.trim();
    if (!trimmed) continue;
    // Try JSON first when content starts with '{' or path ends with '.json'
    if (trimmed.startsWith('{') || filePath.endsWith('.json')) {
      try {
        const parsed = JSON.parse(trimmed);
        const raw = Array.isArray(parsed?.models) ? parsed.models : [];
        const jsonModels = raw
          .map((m) => (typeof m === 'string' ? { id: m } : m && typeof m === 'object' && m.id ? { id: String(m.id) } : null))
          .filter(Boolean);
        if (jsonModels.length > 0) return jsonModels;
      } catch {
        // fall through to TOML parser
      }
    }
    // Parse TOML `[models."<id>"]` sections (allowing trailing inline comments)
    const models = [];
    let current = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const sec = /^\[models\."([^"]+)"\](?:\s+#.*)?$/.exec(line);
      if (sec) {
        if (current) models.push(current);
        current = {
          id: sec[1],
          displayName: '',
          retiring: /kimi-for-coding/i.test(sec[1]),
          highCost: /highspeed/i.test(sec[1]),
        };
        continue;
      }
      if (/^\[/.test(line)) {
        if (current) {
          models.push(current);
          current = null;
        }
        continue;
      }
      if (current) {
        const dn = /^display_name\s*=\s*"([^"]*)"/.exec(line);
        if (dn) {
          current.displayName = dn[1];
          current.retiring = current.retiring || /retiring|deprecated/i.test(dn[1]);
          current.highCost = current.highCost || /\b2x\b|highspeed/i.test(dn[1]);
        }
      }
    }
    if (current) models.push(current);
    if (models.length > 0) return models;
  }
  return [];
}

export function resolveKimiFromCatalog(models, tier = 'frontier') {
  const all = (models || []).filter((m) => m && m.id);
  if (all.length === 0) return null;
  const isRetiring = (m) => Boolean(m.retiring) || /kimi-for-coding/i.test(m.id);
  const isHighCost = (m) => Boolean(m.highCost) || /highspeed/i.test(m.id);
  const active = all.filter((m) => !isRetiring(m) && !isHighCost(m));
  const pool = active.length > 0 ? active : all.filter((m) => !isRetiring(m));
  const list = (pool.length > 0 ? pool : all).map((m) => m.id);
  const pick = (re) => list.filter((id) => re.test(id)).sort(compareVersionsDesc)[0] || null;
  if (tier === 'reflex') return pick(/flash|mini|lite|turbo/i) || list[0];
  if (tier === 'standard') {
    const nonFlashNonPro = list.filter((id) => !/flash|mini|lite|turbo|pro|max|thinking|reason|for-coding/i.test(id));
    if (nonFlashNonPro.length > 0) return nonFlashNonPro.sort(compareVersionsDesc)[0];
    return pick(/instruct|chat|k[23](?!.*(?:thinking|pro|flash))/i) || list[0];
  }
  return pick(/pro|thinking|max|reason/i) || [...list].sort(compareVersionsDesc)[0];
}

export function normalizeTier(tierOrAlias = 'frontier') {
  const raw = String(tierOrAlias || 'frontier').trim().toLowerCase();
  const stripped = raw.startsWith('auto:') ? raw.slice(5) : raw;
  if (['reflex', 'low', 'flash', 'stratum1'].includes(stripped)) return 'reflex';
  if (['standard', 'habit', 'medium', 'stratum2'].includes(stripped)) return 'standard';
  return 'frontier';
}

// Returns { model: string | null, tier, effort, source }
// model === null means "omit explicit -m flag and inherit the provider account's active default".
export function resolveModelForAdapter(
  spec,
  requestedTier = 'frontier',
  { codexCatalog = null, agyCatalog = null, minimaxCatalog = null, vibeCatalog = null, kimiCatalog = null } = {},
) {
  if (!spec) return { model: null, tier: 'frontier', effort: 'high', source: 'none' };
  const tier = normalizeTier(requestedTier);
  const effort = defaultEffortForTier(tier);
  const configured =
    tier === 'reflex'
      ? spec.reflexModel || spec.model
      : tier === 'standard'
        ? spec.standardModel || spec.model
        : spec.model;

  // If the operator explicitly pinned a concrete non-auto slug, honor it verbatim.
  if (configured && !String(configured).startsWith('auto:')) {
    return { model: String(configured), tier, effort, source: 'explicit-policy' };
  }

  if (spec.app === 'codex') {
    const models = codexCatalog ?? readCodexCatalog();
    const resolved = resolveCodexFromCatalog(models, tier);
    return {
      model: resolved,
      tier,
      effort,
      source: resolved ? 'codex-models-cache' : 'account-default',
    };
  }

  if (spec.app === 'dsh') {
    const overlayDirs = [
      join(resolveGovernorHome(), 'overlays'),
      join(homedir(), '.brain-coordinator', 'overlays'),
      join(homedir(), '.dsh', 'overlays'),
      join(homedir(), '.gemini', 'config', 'skills', 'dsh-supervisor', 'overlays'),
    ];
    const hasStandardOverlay = overlayDirs.some((d) => existsSync(join(d, 'standard.yml')));
    const overlay = tier === 'reflex'
      ? 'flash.yml'
      : tier === 'standard' && hasStandardOverlay
        ? 'standard.yml'
        : 'pro.yml';
    return {
      model: overlay,
      tier,
      effort,
      source: 'dsh-overlay-tier',
    };
  }

  if (spec.app === 'antigravity') {
    const cat = agyCatalog ?? readAgyCatalog();
    const tiers = cat?.tiers || {};
    const agyTier = tier === 'reflex' ? tiers.reflex : tier === 'standard' ? tiers.habit || tiers.standard : tiers.frontier || tiers.neocortex;
    const modelId = typeof agyTier === 'string' ? agyTier : agyTier?.id || null;
    const agyEffort = tier === 'frontier' && /xhigh/i.test(String(modelId || '')) ? 'xhigh' : effort;
    return {
      model: modelId,
      tier,
      effort: agyEffort,
      source: modelId ? 'agy-models-cache' : 'account-default',
    };
  }

  if (spec.app === 'claude') {
    return { model: null, tier, effort, source: 'account-default' };
  }

  if (spec.app === 'vibe') {
    const publisher = String(spec.family || '').toLowerCase() === 'zai' ? 'zai' : 'mistral';
    const models = vibeCatalog ?? readVibeCatalog(undefined, { publisher });
    const resolved = resolveVibeFromCatalog(models, tier, { family: publisher });
    return {
      model: resolved,
      tier,
      effort,
      source: resolved ? 'vibe-catalog-cache' : 'vibe-cli-default',
    };
  }

  if (spec.app === 'mcode') {
    const models = minimaxCatalog ?? readMinimaxCatalog();
    const resolved = resolveMinimaxFromCatalog(models, tier);
    return {
      model: resolved || (tier === 'reflex' ? 'minimax/MiniMax-M3.1-Flash' : 'minimax/MiniMax-M4'),
      tier,
      effort,
      source: resolved ? 'minimax-config-catalog' : 'mcode-tier-default',
    };
  }

  if (spec.app === 'kimi') {
    const models = kimiCatalog ?? readKimiCatalog();
    const resolved = resolveKimiFromCatalog(models, tier);
    return {
      model: resolved,
      tier,
      effort,
      source: resolved ? 'kimi-config-catalog' : 'account-default',
    };
  }

  if (spec.app === 'ollama' || spec.app === 'mlx' || spec.app === 'openai-compat') {
    const fallback = spec.app === 'ollama'
      ? (process.env.OLLAMA_MODEL || 'llama3.3')
      : (process.env.MLX_MODEL || 'default');
    return {
      model: fallback,
      tier,
      effort,
      source: 'local-runtime-default',
    };
  }

  if (spec.app === 'ember') {
    return {
      model: process.env.EMBER_MODEL || 'meta-llama/ember',
      tier,
      effort,
      source: process.env.EMBER_MODEL ? 'env' : 'default',
    };
  }

  return { model: null, tier, effort, source: 'account-default' };
}

export function inferFamilyFromModel(modelSlug, fallbackFamily = 'unknown') {
  const s = String(modelSlug || '').trim().toLowerCase();
  if (!s || s.startsWith('auto:')) return fallbackFamily;
  if (/^claude|anthropic/.test(s)) return 'anthropic';
  if (/^gemini|google/.test(s)) return 'google';
  if (/^(?:gpt|o[134]|codex)|openai/.test(s)) return 'openai';
  if (/^deepseek/.test(s)) return 'deepseek';
  if (/^minimax|minimax\//.test(s)) return 'minimax';
  if (/^(?:zai|glm)/.test(s)) return 'zai';
  if (/^mistral|devstral|codestral/.test(s)) return 'mistral';
  if (/^kimi|moonshot/.test(s)) return 'moonshot';
  if (/ember|llama|meta/.test(s)) return 'meta';
  return fallbackFamily;
}

export function listResolvedModels(policy) {
  const out = {};
  const allow = Array.isArray(policy?.activeAdapters) ? new Set(policy.activeAdapters) : null;
  for (const [id, spec] of Object.entries(policy.adapters || {})) {
    if (!spec || spec.enabled === false) continue;
    if (allow && !allow.has(id)) continue;
    out[id] = {
      family: spec.family,
      reflex: resolveModelForAdapter(spec, 'reflex'),
      standard: resolveModelForAdapter(spec, 'standard'),
      frontier: resolveModelForAdapter(spec, 'frontier'),
    };
  }
  return out;
}
