/**
 * @forensic-contract
 * @id L-SHADOW-V2
 * @origin 6-brain Layer-2 Shadow Graduation, Tie-Break, and Hard Fan-Out Budget (2026-12-29)
 * @invariant Shadow mode never blocks the front-line Flash model (Flash acts, shadow logs P1 divergence with 100% turn_id telemetry); graduation requires heldOut >= 50, adjudicated >= 100, accuracy >= 0.99, 0 critical errors, non-agreement outcome metric, and non-regressing founder_interrupts_per_100_turns; fan-out budget fails closed in hooks.
 * @blast-radius pure
 * @golden-test test/three-layer-governance.test.mjs
 */

export const GRADUATION_THRESHOLDS = Object.freeze({
  minHeldOutSessions: 50,
  minAdjudicatedObservations: 100,
  minAccuracy: 0.99,
  maxCriticalErrors: 0,
  initialCanaryTrafficPct: 10,
});

export const DEFAULT_FANOUT_LIMITS = Object.freeze({
  maxSubagentsPerTurn: 4,
  maxDepth: 2,
  maxAuditorCallsPerHour: 12,
});

export function resolveFanOutLimit(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string') {
    if (value.trim() === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

// Hosts without a PreInvocation hook never write turnUpdatedAt/lastUserInput. Without a
// fallback boundary the per-turn subagent counter would stay maxed for the whole session
// and permanently deny legitimate delegation. The fallback window is intentionally the
// same one-hour horizon used for the auditor call cap: safety is preserved, and a host
// missing the hook still recovers deterministically.
export const FANOUT_FALLBACK_TURN_MS = 60 * 60 * 1000;
export function resolveFanOutTurnKey(state = {}, nowMs = Date.now()) {
  const explicit = String(state?.turnUpdatedAt || state?.lastUserInput || '');
  return explicit || `window:${Math.floor(Number(nowMs) / FANOUT_FALLBACK_TURN_MS)}`;
}

/**
 * Explicit tie-break rule (L-MINIMAX-02/03): in shadow mode, Flash acts and shadow Stratum-0
 * persists a complete telemetry record (opening a P1 divergence ticket on disagreement, never blocking).
 */
export function resolveShadowDisagreement({ turnId, ruleId, flashDecision, shadowDecision, nowIso = new Date().toISOString() }) {
  if (typeof turnId !== 'string' || !turnId.trim()) throw new Error('SHADOW_TURN_ID_REQUIRED');
  if (typeof ruleId !== 'string' || !ruleId.trim()) throw new Error('SHADOW_RULE_ID_REQUIRED');
  const agrees = JSON.stringify(flashDecision) === JSON.stringify(shadowDecision);
  return {
    turnId: turnId.trim(),
    ruleId: ruleId.trim(),
    executedActor: 'front-line-flash',
    blocked: false,
    agrees,
    divergenceTicket: agrees ? null : { severity: 'P1', kind: 'SHADOW_DIVERGENCE', turnId: turnId.trim(), ruleId: ruleId.trim() },
    recordedAt: nowIso,
  };
}

/**
 * Hard fan-out & anti-recursion budget enforced in hook layer (L-MINIMAX-04).
 * Prevents runaway auditor cascades (such as 97 frontier Codex audits in 24h).
 */
export function evaluateFanOutBudget({
  subagentsThisTurn = 0,
  depth = 0,
  callerIsAuditor = false,
  targetIsAuditor = false,
  auditorCallsLastHour = 0,
  limits = DEFAULT_FANOUT_LIMITS,
} = {}) {
  const maxSub = resolveFanOutLimit(limits?.maxSubagentsPerTurn, DEFAULT_FANOUT_LIMITS.maxSubagentsPerTurn);
  const maxDepth = resolveFanOutLimit(limits?.maxDepth, DEFAULT_FANOUT_LIMITS.maxDepth);
  const maxHourly = resolveFanOutLimit(limits?.maxAuditorCallsPerHour, DEFAULT_FANOUT_LIMITS.maxAuditorCallsPerHour);

  if (callerIsAuditor && targetIsAuditor) {
    return { allowed: false, reason: 'FANOUT_AUDITOR_RECURSION_FORBIDDEN' };
  }
  if (Number(depth) > maxDepth) {
    return { allowed: false, reason: `FANOUT_MAX_DEPTH_EXCEEDED:${depth}>${maxDepth}` };
  }
  // Audits are mandatory verification calls, not optional fan-out. A turn that already
  // spent its subagent budget must still be able to obtain quorum credit; otherwise the
  // Stop Guard deadlocks with no way to satisfy the audit obligation. Auditor calls
  // remain independently capped by maxAuditorCallsPerHour below.
  if (!targetIsAuditor && Number(subagentsThisTurn) >= maxSub) {
    return { allowed: false, reason: `FANOUT_MAX_SUBAGENTS_EXCEEDED:${subagentsThisTurn}>=${maxSub}` };
  }
  if (targetIsAuditor && Number(auditorCallsLastHour) >= maxHourly) {
    return { allowed: false, reason: `FANOUT_AUDITOR_HOURLY_CAP:${auditorCallsLastHour}>=${maxHourly}` };
  }
  return { allowed: true, reason: 'ok' };
}

/**
 * Per-rule graduation gate from async shadow mode to 10% canary rollout.
 * Enforces all 6 families' criteria (Codex, MiniMax, DeepSeek, Mistral, Kimi, Gemini).
 */
export function evaluateRuleGraduation({
  ruleId,
  heldOutCount = 0,
  adjudicatedCount = 0,
  accuracy = 0,
  criticalErrors = 0,
  baselineInterruptsPer100 = Number.POSITIVE_INFINITY,
  candidateInterruptsPer100 = Number.POSITIVE_INFINITY,
  usedAgreementMetric = false,
  redFirstFixturePassed = false,
} = {}) {
  const failures = [];
  if (typeof ruleId !== 'string' || !ruleId.trim()) failures.push('MISSING_RULE_ID');
  if (usedAgreementMetric) failures.push('AGREEMENT_METRIC_FORBIDDEN');
  if (!redFirstFixturePassed) failures.push('RED_FIRST_FIXTURE_REQUIRED');
  if (Number(heldOutCount) < GRADUATION_THRESHOLDS.minHeldOutSessions) {
    failures.push(`INSUFFICIENT_HELDOUT:${heldOutCount}<${GRADUATION_THRESHOLDS.minHeldOutSessions}`);
  }
  if (Number(adjudicatedCount) < GRADUATION_THRESHOLDS.minAdjudicatedObservations) {
    failures.push(`INSUFFICIENT_ADJUDICATED:${adjudicatedCount}<${GRADUATION_THRESHOLDS.minAdjudicatedObservations}`);
  }
  if (Number(accuracy) < GRADUATION_THRESHOLDS.minAccuracy) {
    failures.push(`ACCURACY_BELOW_THRESHOLD:${accuracy}<${GRADUATION_THRESHOLDS.minAccuracy}`);
  }
  if (Number(criticalErrors) > GRADUATION_THRESHOLDS.maxCriticalErrors) {
    failures.push(`CRITICAL_ERRORS_NONZERO:${criticalErrors}`);
  }
  if (
    !Number.isFinite(Number(baselineInterruptsPer100)) ||
    !Number.isFinite(Number(candidateInterruptsPer100)) ||
    Number(candidateInterruptsPer100) > Number(baselineInterruptsPer100)
  ) {
    failures.push('FOUNDER_INTERRUPTS_REGRESSION');
  }

  const eligibleForCanary = failures.length === 0;
  return {
    ruleId: String(ruleId || ''),
    eligibleForCanary,
    canaryTrafficPct: eligibleForCanary ? GRADUATION_THRESHOLDS.initialCanaryTrafficPct : 0,
    rollbackOnInterruptRegression: true,
    failures,
  };
}
