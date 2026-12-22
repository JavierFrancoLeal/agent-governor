// Dynamic tier-to-model resolver for Brain Coordinator.
// Eliminates hardcoded versioned model slugs (e.g. gpt-6.2-astra vs gpt-6.3-astra) by resolving
// capability aliases (auto:reflex | auto:standard | auto:frontier) from each provider's live local catalog.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CODEX_CACHE_PATH = join(homedir(), '.codex', 'models_cache.json');
const AGY_CACHE_PATH = join(homedir(), '.dsh', 'antigravity', 'models-cache.json');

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

export function normalizeTier(tierOrAlias = 'frontier') {
  const raw = String(tierOrAlias || 'frontier').trim().toLowerCase();
  const stripped = raw.startsWith('auto:') ? raw.slice(5) : raw;
  if (['reflex', 'low', 'flash', 'stratum1'].includes(stripped)) return 'reflex';
  if (['standard', 'habit', 'medium', 'stratum2'].includes(stripped)) return 'standard';
  return 'frontier';
}

// Returns { model: string | null, tier, source }
// model === null means "omit explicit -m flag and inherit the provider account's active default".
export function resolveModelForAdapter(spec, requestedTier = 'frontier', { codexCatalog = null, agyCatalog = null } = {}) {
  if (!spec) return { model: null, tier: 'frontier', source: 'none' };
  const tier = normalizeTier(requestedTier);
  const configured =
    tier === 'reflex'
      ? spec.reflexModel || spec.model
      : tier === 'standard'
        ? spec.standardModel || spec.model
        : spec.model;

  // If the operator explicitly pinned a concrete non-auto slug, honor it verbatim.
  if (configured && !String(configured).startsWith('auto:')) {
    return { model: String(configured), tier, source: 'explicit-policy' };
  }

  if (spec.app === 'codex') {
    const models = codexCatalog ?? readCodexCatalog();
    const resolved = resolveCodexFromCatalog(models, tier);
    return {
      model: resolved,
      tier,
      source: resolved ? 'codex-models-cache' : 'account-default',
    };
  }

  if (spec.app === 'dsh') {
    return {
      model: tier === 'reflex' ? 'flash.yml' : 'pro.yml',
      tier,
      source: 'dsh-overlay-tier',
    };
  }

  if (spec.app === 'antigravity') {
    const cat = agyCatalog ?? readAgyCatalog();
    const tiers = cat?.tiers || {};
    const agyTier = tier === 'reflex' ? tiers.reflex : tier === 'standard' ? tiers.habit || tiers.standard : tiers.frontier || tiers.neocortex;
    const modelId = typeof agyTier === 'string' ? agyTier : agyTier?.id || null;
    return {
      model: modelId,
      tier,
      source: modelId ? 'agy-models-cache' : 'account-default',
    };
  }

  if (spec.app === 'claude') {
    return { model: null, tier, source: 'account-default' };
  }

  if (spec.app === 'vibe') {
    return { model: null, tier, source: 'vibe-cli-default' };
  }

  if (spec.app === 'mcode') {
    return {
      model: tier === 'reflex' ? 'minimax/MiniMax-M3.1-Flash' : 'minimax/MiniMax-M4',
      tier,
      source: 'mcode-tier-default',
    };
  }

  if (spec.app === 'ember') {
    return {
      model: process.env.EMBER_MODEL || 'meta-llama/ember',
      tier,
      source: process.env.EMBER_MODEL ? 'env' : 'default',
    };
  }

  return { model: null, tier, source: 'account-default' };
}

export function inferFamilyFromModel(modelSlug, fallbackFamily = 'unknown') {
  const s = String(modelSlug || '').trim().toLowerCase();
  if (!s || s.startsWith('auto:')) return fallbackFamily;
  if (/^claude|anthropic/.test(s)) return 'anthropic';
  if (/^gemini|google/.test(s)) return 'google';
  if (/^(?:gpt|o[134]|codex)|openai/.test(s)) return 'openai';
  if (/^deepseek/.test(s)) return 'deepseek';
  if (/^minimax|minimax\//.test(s)) return 'minimax';
  if (/^mistral|devstral|codestral/.test(s)) return 'mistral';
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
