#!/usr/bin/env node
// Modo Sombra v1 — Tesla Shadow-Mode Primary-Brain Predictive Telemetry Hook.
// Pure Stratum-0 (0 LLM tokens, 0 external deps, fail-open, silent `{}` output).
// - Preserves 100% Human-in-the-Loop autonomy & accountability (never auto-switches, never nags).
// - PreInvocation: silently predicts {tier, model, effort} from structural features only (no raw prompts).
// - Stop: O(1) append of observable ground truth (mutations, audits, errors, retries, escalation).
// - Strictly separates falsifiable outcomes from unverified counterfactuals.

import { STATE_DIR, POLICY_PATH, shouldYieldForAuditor } from './brain-coordinator-state.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildScorecard, formatScorecardMarkdown, normalizeTier } from './shadow-scorecard.mjs';
import { resolveShadowDisagreement, evaluateRuleGraduation } from '../brain/shadow-graduation.mjs';

export const TIER_ORDER = ['reflex', 'standard', 'frontier'];
export const TIER_RANK = Object.fromEntries(TIER_ORDER.map((tier, rank) => [tier, rank]));

let primary = {};
try {
  primary = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8')).adapters?.antigravity || {};
} catch {
  // Telemetry remains available with automatic tier selectors.
}
export const TIER_RECOMMENDATION = {
  reflex: { model: primary.reflexModel || 'auto:reflex', effort: 'low' },
  standard: { model: primary.standardModel || 'auto:standard', effort: 'medium' },
  frontier: { model: primary.model || 'auto:frontier', effort: 'xhigh' },
};

const SIGNAL_RULES = [
  {
    tag: 'security_crypto',
    tier: 'frontier',
    re: /\b(ed25519|sha-?256|hmac|jwt|oauth|csrf|ssrf|xss|sql\s*injection|cve|vulnerab\w*|cripto\w*|crypto\w*|seguridad|security|auth(?:entic|oriz)\w*|secret\w*|private\s*key|keystore|sandbox|rls|firewall|rules?\b.*security)\b/i,
  },
  {
    tag: 'legal_financial',
    tier: 'frontier',
    re: /\b(legal\w*|jur[ií]dic\w*|contrat\w*|liability|e&o|sla|crown\s*copyright|revenu\s*qu[eé]bec|imp[oô]t\w*|fiscal\w*|tax\w*|tps\/tvq|ircc|mifi|canlii|soquij|loi|regulat\w*|normativ\w*|subvenci[oó]n\w*|incorpora\w*|neq)\b/i,
  },
  {
    tag: 'architecture_design',
    tier: 'standard',
    re: /\b(arquitectur\w*|architecture|dise[ñn]\w*|design\w*|refactor\w*|migrat\w*|migraci[oó]n\w*|protocolo|protocol|orchestrat\w*|pipeline|multi-?file|system\s*design|schema|webhook\w*|mcp\s*server|hook\w*|solow|unit-drive|shadow[- ]mode|modo\s+sombra)\b/i,
  },
  {
    tag: 'bug_debug',
    tier: 'standard',
    re: /\b(bug\w*|error\w*|exception|crash\w*|stack\s*trace|traceback|fail(?:ed|ing|ure)?|fallo\w*|roto|broken|deadlock|race\s*condition|memory\s*leak|timeout|403|404|500|502|503|debug\w*)\b/i,
  },
  {
    tag: 'git_release',
    tier: 'standard',
    re: /\b(git\s+(?:commit|push|merge|rebase|cherry-pick|tag)|release|deploy\w*|publish|pr|pull\s*request|changelog)\b/i,
  },
  {
    tag: 'code_edit',
    tier: 'standard',
    re: /\b(implement\w*|crea(?:r)?\s+(?:el|la|un|una)?\s*(?:m[oó]dulo|archivo|script|cli|hook|test|funci[oó]n)|write\s+(?:code|a\s+script|tests?)|edit(?:a|ar|ing)?|fix\w*|corrige\s+el\s+c[oó]digo|agrega\s+(?:un|una|el|la)|add\s+(?:a\s+)?(?:test|feature|endpoint)|node\s+--test|npm\s+test)\b/i,
  },
  {
    tag: 'docs_prose',
    tier: 'reflex',
    re: /\b(readme|resum\w*|summariz\w*|traduc\w*|translat\w*|ortograf[ií]a|redact\w*|explic\w*|explain\w*|qu[eé]\s+es|what\s+is|lista|list)\b/i,
  },
  {
    tag: 'read_lookup',
    tier: 'reflex',
    re: /\b(busca\w*|search\w*|revis\w*|check\w*|muestra|show|lee\w*|read\w*|cu[aá]ntos|how\s+many|d[oó]nde\s+est[aá]|where\s+is)\b/i,
  },
];

const FILE_EXT_RE = /\b[\w-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|kt|swift|json|yaml|yml|toml|sql|sh|md|rules)\b/i;

export function getTelemetryRoot() {
  if (process.env.SHADOW_ROUTER_DIR && process.env.SHADOW_ROUTER_DIR.trim()) {
    return path.resolve(process.env.SHADOW_ROUTER_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'telemetry');
}

export function getDshStateDir() {
  if (process.env.SHADOW_DSH_STATE_DIR && process.env.SHADOW_DSH_STATE_DIR.trim()) {
    return path.resolve(process.env.SHADOW_DSH_STATE_DIR.trim());
  }
  return STATE_DIR;
}

const ALLOWED_TERMINATION_REASONS = new Set([
  'NO_TOOL_CALL',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'ERROR',
  'USER_CANCELED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
  'INJECTED_RESPONSE',
]);
const SAFE_MODEL_NAME_RE = /^[a-zA-Z0-9._() -]{1,64}$/;
const MAX_STATE_BYTES = 65536;
const MAX_SCORECARD_LOG_BYTES = 5 * 1024 * 1024;

export function isShadowDecisionHistoryWithinBudget(decisionsLogPath, maxBytes = MAX_SCORECARD_LOG_BYTES) {
  if (!decisionsLogPath) return false;
  const logDir = path.dirname(decisionsLogPath);
  const logBase = path.basename(decisionsLogPath);
  let totalBytes = 0;
  try {
    const files = fs
      .readdirSync(logDir)
      .filter((name) => name === `${logBase}.1` || name.startsWith(`${logBase}.rot.`))
      .map((name) => path.join(logDir, name));
    files.push(decisionsLogPath);
    for (const file of files) {
      try { totalBytes += fs.statSync(file).size; } catch {}
    }
  } catch (err) {
    // A not-yet-created telemetry directory is an empty history, not an oversized one.
    return err?.code === 'ENOENT';
  }
  return totalBytes <= maxBytes;
}

function writePrivateText(filePath, text) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, String(text), null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

export function sanitizeTerminationReason(raw) {
  const s = String(raw || 'NO_TOOL_CALL').trim();
  return ALLOWED_TERMINATION_REASONS.has(s) ? s : 'OTHER';
}

export function sanitizeModelName(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'unknown';
  return SAFE_MODEL_NAME_RE.test(s) ? s : 'UNRECOGNIZED';
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

export function rotateLogIfNeeded(filePath, { maxBytes = MAX_SCORECARD_LOG_BYTES } = {}) {
  if (!fs.existsSync(filePath)) return null;
  try {
    fs.chmodSync(filePath, 0o600);
    const st = fs.statSync(filePath);
    if (st.size >= maxBytes) {
      const rotatedPath = `${filePath}.rot.${Date.now()}.${crypto.randomBytes(2).toString('hex')}`;
      fs.renameSync(filePath, rotatedPath);
      return rotatedPath;
    }
  } catch {
    // Ignore concurrent rotation race
  }
  return null;
}

export function appendPrivateJsonl(filePath, obj, { maxBytes = MAX_SCORECARD_LOG_BYTES } = {}) {
  ensurePrivateDir(path.dirname(filePath));
  rotateLogIfNeeded(filePath, { maxBytes });
  const line = `${JSON.stringify(obj)}\n`;
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, line, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateJson(filePath, obj) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, JSON.stringify(obj), null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, maxBytes = MAX_STATE_BYTES) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (st.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function shortHash(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('hex').slice(0, 12);
}

export function safeConvKey(convId) {
  return String(convId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function classifyActualModel(modelName) {
  const raw = sanitizeModelName(modelName);
  const lower = raw.toLowerCase();
  if (!lower || lower === 'auto' || raw === 'unknown' || raw === 'UNRECOGNIZED') {
    return { actualModelRaw: raw, actualTier: lower === 'auto' ? 'auto' : 'unknown', actualEffort: 'auto', actualRank: null };
  }

  const tier = TIER_ORDER.find(key => String(TIER_RECOMMENDATION[key].model).toLowerCase() === lower)
    || normalizeTier(lower.replace(/^auto:/, ''));
  if (TIER_ORDER.includes(tier)) {
    return { actualModelRaw: raw, actualTier: tier, actualEffort: TIER_RECOMMENDATION[tier].effort, actualRank: TIER_RANK[tier] };
  }

  let effort = 'medium';
  if (/(?:^|[-_\s(])(xhigh|extra[-_\s]?high|max|ultra)(?:$|[-_\s)])/i.test(lower)) effort = 'xhigh';
  else if (/(?:^|[-_\s(])high(?:$|[-_\s)])/i.test(lower)) effort = 'high';
  else if (/(?:^|[-_\s(])low(?:$|[-_\s)])/i.test(lower)) effort = 'low';
  else if (/(?:^|[-_\s(])medium(?:$|[-_\s)])/i.test(lower)) effort = 'medium';

  if (lower.includes('neon') || lower.includes('carbon') || lower.includes('orchestrator')) {
    if (effort === 'xhigh') {
      return { actualModelRaw: raw, actualTier: 'frontier', actualEffort: 'xhigh', actualRank: TIER_RANK.frontier };
    }
    return { actualModelRaw: raw, actualTier: 'standard', actualEffort: effort, actualRank: TIER_RANK.standard };
  }

  if (lower.includes('hydrogen') || lower.includes('flash')) {
    if (effort === 'low' || lower.includes('flash_lite') || lower.includes('flash-lite')) {
      return { actualModelRaw: raw, actualTier: 'reflex', actualEffort: 'low', actualRank: TIER_RANK.reflex };
    }
    return { actualModelRaw: raw, actualTier: 'standard', actualEffort: effort, actualRank: TIER_RANK.standard };
  }

  if (lower.includes('pro')) {
    return { actualModelRaw: raw, actualTier: 'standard', actualEffort: effort, actualRank: TIER_RANK.standard };
  }

  return { actualModelRaw: raw, actualTier: 'unknown', actualEffort: effort, actualRank: null };
}

export function extractStructuralFeatures(prompt, initialNumSteps = 0) {
  const text = String(prompt || '');
  const len = text.length;
  const promptLengthBucket = len <= 40 ? 'xs' : len <= 160 ? 's' : len <= 600 ? 'm' : 'l';
  const hasCodeBlock = text.includes('```');
  const hasFilePathOrExt = FILE_EXT_RE.test(text);
  const questionCount = (text.match(/\?/g) || []).length;
  const lineCountBucket = text.split('\n').length <= 2 ? '1-2' : text.split('\n').length <= 8 ? '3-8' : '9+';
  const isDeepThread = Number.isFinite(initialNumSteps) && initialNumSteps >= 20;

  const signalTags = [];
  for (const rule of SIGNAL_RULES) {
    if (rule.re.test(text)) {
      signalTags.push(rule.tag);
    }
  }

  return {
    promptLengthBucket,
    lineCountBucket,
    hasCodeBlock,
    hasFilePathOrExt,
    questionCountBucket: questionCount === 0 ? '0' : questionCount === 1 ? '1' : '2+',
    isDeepThread,
    signalTags,
  };
}

export function predictPrimaryModel(features, priorTurnFriction = false) {
  let rank = TIER_RANK.reflex;
  const tags = new Set(features.signalTags || []);

  if (tags.has('code_edit') || tags.has('git_release') || features.hasCodeBlock || features.hasFilePathOrExt) {
    rank = Math.max(rank, TIER_RANK.standard);
  }
  if (tags.has('architecture_design') || tags.has('bug_debug')) {
    rank = Math.max(rank, TIER_RANK.standard);
  }
  if (tags.has('security_crypto') || tags.has('legal_financial')) {
    rank = Math.max(rank, TIER_RANK.frontier);
  }
  // Multi-signal structural complexity: long prompt + code/files -> bump at least one notch
  if (features.promptLengthBucket === 'l' && (features.hasCodeBlock || features.hasFilePathOrExt)) {
    rank = Math.max(rank, TIER_RANK.standard);
  }
  // Pain sensor: if previous turn had friction/errors, escalate prediction one notch (cap at frontier)
  if (priorTurnFriction) {
    rank = Math.min(TIER_RANK.frontier, rank + 1);
  }

  const predictedTier = TIER_ORDER[rank];
  const rec = TIER_RECOMMENDATION[predictedTier];
  return {
    predictedTier,
    predictedRank: rank,
    predictedModel: rec.model,
    predictedEffort: rec.effort,
  };
}

function readDshMetricsSnapshot(convId) {
  const filePath = path.join(getDshStateDir(), `${safeConvKey(convId)}.json`);
  const st = readJsonSafe(filePath);
  const m = (st && st.metrics) || {};
  return {
    codeMutations: Number(m.codeMutations || 0),
    docMutations: Number(m.docMutations || 0),
    proAudits: Number(m.proAudits || 0),
    flashAudits: Number(m.flashAudits || 0),
    postAuditReworks: Number(m.postAuditReworks || 0),
    secondBrainFailedCount: Number((st && st.secondBrainFailedCount) || 0),
    lastMutationEvidence: String((st && st.lastMutationEvidence) || ''),
  };
}

export function evaluateObservedOutcome(predRecord, observed) {
  const friction =
    Boolean(observed.hasError) ||
    observed.terminationReason === 'ERROR' ||
    observed.terminationReason === 'MAX_INVOCATIONS' ||
    observed.terminationReason === 'MAX_TOKEN_BUDGET_EXCEEDED' ||
    observed.turnPostAuditReworks > 0 ||
    observed.turnSecondBrainFailures > 0;

  let floorRank = TIER_RANK.reflex;
  if (observed.turnDocMutations > 0 || observed.turnCodeMutations === 1 || observed.turnFlashAudits > 0) {
    floorRank = Math.max(floorRank, TIER_RANK.standard);
  }
  if (observed.turnCodeMutations >= 2 || observed.turnProAudits > 0 || observed.executionNum >= 6) {
    floorRank = Math.max(floorRank, TIER_RANK.standard);
  }
  if (friction && (observed.turnCodeMutations > 0 || observed.turnProAudits > 0)) {
    floorRank = Math.max(floorRank, TIER_RANK.frontier);
  }

  const observedComplexityFloor = TIER_ORDER[floorRank];
  const predictedRank = Number(predRecord.predictedRank);
  const actualRank = predRecord.actualRank === null || predRecord.actualRank === undefined ? null : Number(predRecord.actualRank);
  const humanShadowAligned = actualRank !== null && predictedRank === actualRank;

  let outcomeLabel = 'OBSERVED_NEUTRAL';
  let counterfactualStatus = 'falsifiable_observation';

  if (friction) {
    outcomeLabel = 'HUMAN_FRICTION_OBSERVED';
    counterfactualStatus = 'falsifiable_observation';
  } else if (predictedRank < floorRank) {
    // Heuristic activity floor exceeded predicted tier (activity signal, not proof of model failure)
    outcomeLabel = 'SHADOW_ACTIVITY_UNDERPREDICTED';
    counterfactualStatus = 'heuristic_activity_signal';
  } else if (actualRank === null) {
    outcomeLabel = 'AUTO_OR_UNCLASSIFIED';
    counterfactualStatus = 'non_comparable_auto';
  } else if (actualRank >= TIER_RANK.frontier && floorRank === TIER_RANK.reflex && observed.executionNum <= 2) {
    // Epistemic guard: NEVER claim "proven waste"; label strictly as unverified counterfactual
    outcomeLabel = 'LOW_OBSERVED_COMPLEXITY_FRONTIER';
    counterfactualStatus = 'unverified_counterfactual';
  } else if (humanShadowAligned) {
    outcomeLabel = 'HUMAN_ALIGNED';
    counterfactualStatus = 'falsifiable_observation';
  } else if (predictedRank > floorRank && actualRank < predictedRank) {
    outcomeLabel = 'SHADOW_OVERPREDICTED_CANDIDATE';
    counterfactualStatus = 'unverified_counterfactual';
  } else if (actualRank > predictedRank) {
    outcomeLabel = 'HUMAN_HIGHER_THAN_SHADOW';
    counterfactualStatus = 'unverified_counterfactual';
  } else {
    outcomeLabel = 'HUMAN_LOWER_THAN_SHADOW_NO_FRICTION';
    counterfactualStatus = 'unverified_counterfactual';
  }

  return {
    observedComplexityFloor,
    observedComplexityFloorRank: floorRank,
    frictionObserved: friction,
    humanShadowAligned,
    outcomeLabel,
    counterfactualStatus,
  };
}

function primaryRuleIdForFeatures(features) {
  const tags = Array.isArray(features?.signalTags) ? features.signalTags : [];
  if (tags.length > 0) return String(tags[0]);
  if (features?.hasCodeBlock || features?.hasFilePathOrExt) return 'structural_code_context';
  return 'default_reflex';
}

export function evaluateShadowRuleGraduation(decisionsLogPath, opts = {}) {
  const byRule = Object.create(null);
  const seenTurns = new Map();
  const candidates = [];
  if (decisionsLogPath) {
    const logDir = path.dirname(decisionsLogPath);
    const logBase = path.basename(decisionsLogPath);
    if (fs.existsSync(logDir)) {
      try {
        const rotated = fs
          .readdirSync(logDir)
          .filter((name) => name === `${logBase}.1` || name.startsWith(`${logBase}.rot.`))
          .sort()
          .map((name) => path.join(logDir, name));
        candidates.push(...rotated);
      } catch {
        // ignore unreadable dir
      }
    }
    candidates.push(decisionsLogPath);
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const turnId = String(rec?.turn_id || '').trim();
      if (!turnId) continue;
      const prev = seenTurns.get(turnId);
      if (!prev) {
        seenTurns.set(turnId, rec);
      } else {
        // Select the latest record by recorded_at (tie-breaking toward later line) while preserving critical_error.
        const prevMs = Date.parse(prev.recorded_at || '');
        const recMs = Date.parse(rec.recorded_at || '');
        const useNew = (Number.isFinite(recMs) && Number.isFinite(prevMs)) ? recMs >= prevMs : true;
        const base = useNew ? { ...prev, ...rec } : { ...rec, ...prev };
        seenTurns.set(turnId, { ...base, critical_error: Boolean(prev.critical_error || rec.critical_error) });
      }
    }
  }
  let totalInterrupts = 0;
  for (const rec of seenTurns.values()) {
    const ruleId = String(rec?.rule_id || 'default_reflex').trim() || 'default_reflex';
    if (!byRule[ruleId]) {
      byRule[ruleId] = {
        total: 0,
        heldOutSessions: new Set(),
        adjudicatedCount: 0,
        adjudicatedCorrect: 0,
        criticalErrors: 0,
        founderInterrupts: 0,
        baselineInterruptsPer100: Number.isFinite(Number(opts.baselineInterruptsPer100))
          ? Number(opts.baselineInterruptsPer100)
          : Number.POSITIVE_INFINITY,
        redFirstPassed: Boolean(opts.redFirstByRule?.[ruleId]),
      };
    }
    const bucket = byRule[ruleId];
    bucket.total += 1;
    const fi = Number.isFinite(Number(rec.founder_interrupts)) && Number(rec.founder_interrupts) >= 0
      ? Number(rec.founder_interrupts)
      : 0;
    bucket.founderInterrupts += fi;
    totalInterrupts += fi;
    const sessionKey = String(rec.conv_hash || rec.session_id || '').trim();
    if (rec.held_out === true && sessionKey) bucket.heldOutSessions.add(sessionKey);
    if (rec.adjudicated === true && typeof rec.adjudicated_correct === 'boolean') {
      bucket.adjudicatedCount += 1;
      if (rec.adjudicated_correct) bucket.adjudicatedCorrect += 1;
    }
    if (rec.critical_error === true) bucket.criticalErrors += 1;
    if (rec.baseline_interrupts_per_100 !== null && rec.baseline_interrupts_per_100 !== undefined && Number.isFinite(Number(rec.baseline_interrupts_per_100))) {
      bucket.baselineInterruptsPer100 = Number(rec.baseline_interrupts_per_100);
    }
    if (rec.red_first_passed === true) bucket.redFirstPassed = true;
  }
  const rules = {};
  for (const [ruleId, b] of Object.entries(byRule)) {
    const accuracy = b.adjudicatedCount > 0 ? b.adjudicatedCorrect / b.adjudicatedCount : 0;
    const heldOutCount = b.heldOutSessions.size;
    const candidateInterruptsPer100 = b.total > 0 ? (b.founderInterrupts / b.total) * 100 : Number.POSITIVE_INFINITY;
    // L-MISTRAL-01: NEVER graduate on Flash-vs-Stratum-0 agreement; strictly use adjudicated outcomes.
    rules[ruleId] = {
      ...evaluateRuleGraduation({
        ruleId,
        heldOutCount,
        adjudicatedCount: b.adjudicatedCount,
        accuracy,
        criticalErrors: b.criticalErrors,
        baselineInterruptsPer100: b.baselineInterruptsPer100,
        candidateInterruptsPer100,
        usedAgreementMetric: false,
        redFirstFixturePassed: b.redFirstPassed,
      }),
      totalTurns: b.total,
      heldOutCount,
      adjudicatedCount: b.adjudicatedCount,
      accuracy: Math.round(accuracy * 10000) / 10000,
      criticalErrors: b.criticalErrors,
      candidateInterruptsPer100: Number.isFinite(candidateInterruptsPer100)
        ? Math.round(candidateInterruptsPer100 * 100) / 100
        : null,
    };
  }
  const totalUniqueTurns = seenTurns.size;
  return {
    schemaVersion: 'shadow-graduation.v2',
    totalUniqueTurns,
    founderInterruptsTotal: totalInterrupts,
    founderInterruptsPer100: totalUniqueTurns > 0
      ? Math.round((totalInterrupts / totalUniqueTurns) * 10000) / 100
      : 0,
    rules,
  };
}

export function handleHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload.isSubagent === true || Boolean(payload.parentConversationId)) return {};

  const eventName = String(payload.hookEventName || '');
  const convId = String(payload.conversationId || '');
  if (eventName !== 'SessionStart' && eventName !== 'PreInvocation' && eventName !== 'Stop') {
    return {};
  }
  if (!convId && eventName !== 'SessionStart') {
    return {};
  }

  const root = getTelemetryRoot();
  const logPath = path.join(root, 'shadow-router.jsonl');
  const decisionsLogPath = path.join(root, 'shadow-decisions.jsonl');

  if (eventName === 'SessionStart') {
    if (fs.existsSync(decisionsLogPath)) {
      // Graduation is a convenience report, not a correctness gate. Keep SessionStart O(1)
      // in the size of the ever-growing rotated telemetry: skip the full-history scan once
      // the current log plus rotations exceeds the same 5 MB budget the scorecard enforces.
      if (isShadowDecisionHistoryWithinBudget(decisionsLogPath)) {
        const grad = evaluateShadowRuleGraduation(decisionsLogPath);
        writePrivateJson(path.join(root, 'SHADOW_GRADUATION_LATEST.json'), grad);
      }
    }
    if (!fs.existsSync(logPath)) return {};
    const st = fs.statSync(logPath);
    if (st.size === 0 || st.size > MAX_SCORECARD_LOG_BYTES) return {};
    const card = buildScorecard(logPath, { days: 7 });
    if (card.totalCompletedTurns === 0) return {};

    const reportPath = path.join(root, 'SHADOW_SCORECARD_LATEST.md');
    writePrivateText(reportPath, formatScorecardMarkdown(card));

    // Antigravity panics while scrubbing a non-empty systemMessage.metadata map
    // (string -> message mismatch), which aborts the invocation. The scorecard
    // is persisted on disk; inject nothing here so SessionStart stays safe and 0-token.
    return {};
  }

  const statePath = path.join(root, 'state', `${safeConvKey(convId)}.json`);
  const convHash = shortHash(convId);
  const cwdRaw = String(payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');
  const workspaceHash = cwdRaw ? shortHash(cwdRaw) : '';
  const nowIso = new Date().toISOString();

  if (eventName === 'PreInvocation') {
    const prompt = String(payload.lastUserInput || '');
    const promptDigest = shortHash(`${convId}:${prompt}`);
    const invocationNum = payload.invocationNum === undefined ? 1 : Number(payload.invocationNum);
    const initialNumSteps = payload.initialNumSteps === undefined ? 0 : Number(payload.initialNumSteps);
    const prevState = readJsonSafe(statePath) || {};

    const isSameTurn =
      Boolean(prevState.activeTurn) &&
      prevState.activeTurn.promptDigest === promptDigest;
    if (isSameTurn) {
      return {};
    }

    const turnSeq = Number(prevState.turnSeq || 0) + 1;
    const turnId = `${convHash}-t${turnSeq}`;
    const features = extractStructuralFeatures(prompt, initialNumSteps);
    const priorFriction = Boolean(prevState.lastTurnFriction);
    const prediction = predictPrimaryModel(features, priorFriction);
    const ruleId = primaryRuleIdForFeatures(features);
    const actual = classifyActualModel(payload.modelName);
    const prevActualRank =
      prevState.lastActualRank === null || prevState.lastActualRank === undefined
        ? null
        : prevState.tierCount === TIER_ORDER.length ? Number(prevState.lastActualRank)
          : [0, 1, 1, 2][prevState.lastActualRank] ?? null;
    const humanEscalatedFromPrevTurn =
      prevActualRank !== null && actual.actualRank !== null && actual.actualRank > prevActualRank;
    const humanDeescalatedFromPrevTurn =
      prevActualRank !== null && actual.actualRank !== null && actual.actualRank < prevActualRank;

    const baselineMetrics = readDshMetricsSnapshot(convId);

    const predRecord = {
      schemaVersion: 'shadow-router.v1',
      type: 'shadow_prediction',
      timestamp: nowIso,
      turnId,
      convHash,
      turnSeq,
      workspaceHash,
      promptDigest,
      ruleId,
      ...actual,
      ...prediction,
      humanEscalatedFromPrevTurn,
      humanDeescalatedFromPrevTurn,
      priorTurnFriction: priorFriction,
      features,
    };

    appendPrivateJsonl(logPath, predRecord);

    writePrivateJson(statePath, {
      turnSeq,
      tierCount: TIER_ORDER.length,
      lastActualRank: actual.actualRank,
      lastTurnFriction: Boolean(prevState.lastTurnFriction),
      activeTurn: {
        turnId,
        promptDigest,
        ruleId,
        startedAt: nowIso,
        predictedTier: prediction.predictedTier,
        predictedRank: prediction.predictedRank,
        predictedModel: prediction.predictedModel,
        predictedEffort: prediction.predictedEffort,
        actualModelRaw: actual.actualModelRaw,
        actualTier: actual.actualTier,
        actualRank: actual.actualRank,
        signalTags: features.signalTags,
        baselineMetrics,
        transcriptPathHash: payload.transcriptPath ? shortHash(payload.transcriptPath) : '',
      },
    });

    return {};
  }

  if (eventName === 'Stop') {
    const state = readJsonSafe(statePath);
    if (!state || !state.activeTurn) {
      return {};
    }
    const active = state.activeTurn;
    // A turn may have started on the old four-tier scale.
    active.predictedTier = normalizeTier(active.predictedTier);
    active.predictedRank = TIER_RANK[active.predictedTier] ?? active.predictedRank;
    const currentMetrics = readDshMetricsSnapshot(convId);
    const base = active.baselineMetrics || {};
    const observed = {
      executionNum: Number(payload.executionNum || 1),
      terminationReason: sanitizeTerminationReason(payload.terminationReason),
      hasError: Boolean(payload.error && String(payload.error).trim()),
      turnCodeMutations: Math.max(0, currentMetrics.codeMutations - Number(base.codeMutations || 0)),
      turnDocMutations: Math.max(0, currentMetrics.docMutations - Number(base.docMutations || 0)),
      turnProAudits: Math.max(0, currentMetrics.proAudits - Number(base.proAudits || 0)),
      turnFlashAudits: Math.max(0, currentMetrics.flashAudits - Number(base.flashAudits || 0)),
      turnPostAuditReworks: Math.max(0, currentMetrics.postAuditReworks - Number(base.postAuditReworks || 0)),
      turnSecondBrainFailures: Math.max(
        0,
        currentMetrics.secondBrainFailedCount - Number(base.secondBrainFailedCount || 0),
      ),
    };

    const stopActual = classifyActualModel(payload.modelName || active.actualModelRaw);
    const evalResult = evaluateObservedOutcome(
      { ...active, actualRank: stopActual.actualRank },
      observed,
    );

    const turnHadMutation = observed.turnCodeMutations > 0 || observed.turnDocMutations > 0;
    const effectEvidence = turnHadMutation
      ? (currentMetrics.lastMutationEvidence === 'unknown' ? 'unknown' : 'confirmed')
      : 'none';
    const requiredTier = effectEvidence === 'none' ? 'none' : active.predictedTier;
    const ruleId = active.ruleId || primaryRuleIdForFeatures({ signalTags: active.signalTags });
    // F06: compare decision values only; mismatched actor names would trigger 100% false P1 divergences.
    const flashDecision = payload.flashDecision ?? { tier: stopActual.actualTier };
    const shadowDecision = payload.shadowDecision ?? { tier: active.predictedTier };
    const tieBreak = resolveShadowDisagreement({
      turnId: active.turnId,
      ruleId,
      flashDecision,
      shadowDecision,
      nowIso,
    });
    const rawFi = payload.founderInterrupts ?? payload.founder_interrupts;
    const founderInterrupts = rawFi !== undefined && rawFi !== null && Number.isFinite(Number(rawFi)) && Number(rawFi) >= 0
      ? Math.trunc(Number(rawFi))
      : (observed.terminationReason === 'USER_CANCELED' || Boolean(payload.founderInterrupted) ? 1 : 0);
    const decisionRecord = {
      schemaVersion: 'shadow-decisions.v2',
      turn_id: tieBreak.turnId,
      conv_hash: convHash,
      rule_id: tieBreak.ruleId,
      input_digest: active.promptDigest || shortHash(active.turnId),
      outcome: evalResult.outcomeLabel,
      founder_interrupts: founderInterrupts,
      executed_actor: tieBreak.executedActor,
      blocked: tieBreak.blocked,
      agrees: tieBreak.agrees,
      divergence_ticket: tieBreak.divergenceTicket,
      held_out: Boolean(payload.heldOut),
      adjudicated: typeof payload.adjudicated === 'boolean' ? payload.adjudicated : null,
      adjudicated_correct: typeof payload.adjudicatedCorrect === 'boolean' ? payload.adjudicatedCorrect : null,
      critical_error: Boolean(payload.criticalError || payload.councilGateOutcome === 'missed'),
      red_first_passed: Boolean(payload.redFirstPassed),
      baseline_interrupts_per_100: payload.baselineInterruptsPer100 !== undefined && Number.isFinite(Number(payload.baselineInterruptsPer100))
        ? Number(payload.baselineInterruptsPer100)
        : null,
      recorded_at: tieBreak.recordedAt,
    };
    appendPrivateJsonl(decisionsLogPath, decisionRecord);

    const outcomeRecord = {
      schemaVersion: 'shadow-router.v2',
      type: 'shadow_outcome',
      timestamp: nowIso,
      turnId: active.turnId,
      ruleId: tieBreak.ruleId,
      founderInterrupts,
      shadowTieBreak: tieBreak,
      convHash,
      workspaceHash,
      actualModelRaw: stopActual.actualModelRaw,
      actualTier: stopActual.actualTier,
      actualRank: stopActual.actualRank,
      predictedTier: active.predictedTier,
      predictedRank: active.predictedRank,
      predictedModel: active.predictedModel,
      signalTags: active.signalTags || [],
      effectEvidence,
      requiredTier,
      councilGateOutcome: payload.councilGateOutcome || 'not_required',
      quotaStallObserved: Boolean(payload.quotaStallObserved),
      incumbentDecision: observed.turnProAudits > 0 ? 'frontier_audit' : 'no_audit',
      candidateDecision: requiredTier === 'none' ? 'no_audit' : `${requiredTier}_quorum`,
      observed,
      ...evalResult,
    };

    appendPrivateJsonl(logPath, outcomeRecord);

    writePrivateJson(statePath, {
      turnSeq: state.turnSeq,
      tierCount: TIER_ORDER.length,
      lastActualRank: stopActual.actualRank,
      lastTurnFriction: evalResult.frictionObserved,
      activeTurn: null,
    });

    return {};
  }

  return {};
}

function main() {
  try {
    if (shouldYieldForAuditor(process.env)) {
      process.stdout.write('{}');
      process.exit(0);
    }
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const out = handleHookPayload(payload);
    process.stdout.write(JSON.stringify(out || {}));
  } catch {
    // Fail-open: telemetry must never block or crash the agent loop
    process.stdout.write('{}');
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
