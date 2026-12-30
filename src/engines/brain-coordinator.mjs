/**
 * @forensic-contract
 * @id GOV-BRAIN-001
 * @origin CoDesigned-With-Founder-And-Blind-Council (Brain-Coordinator-v3)
 * @invariant Unifies multi-brain 3RI coordination (atomic worktree mutex, revision hashing, silo/shared capsules, dynamic tier resolution, antifragile circuit-breaker) with battle-tested commit/stop/anti-spoofing guards
 * @blast-radius local-fs, zero-network
 * @golden-test resolveRoles(defaultPolicy()).executor.id -> "antigravity"
 */
export {
  project,
  parseDiskLock,
  acquireWriter,
  releaseWriter,
  acquireSessionWriter,
  releaseSessionStep,
  releaseSessionAll,
  isReadOnlyShellCommand,
  saveCheckpoint,
  handoff,
  acceptHandoff,
  finishHandoff,
  revision,
  lockStatus,
} from "../brain/coordinator.mjs";

export {
  defaultPolicy,
  loadPolicy,
  savePolicy,
  isAdapterEligible,
  resolveRoles,
} from "../brain/policy.mjs";

export {
  resolveModelForAdapter,
  inferFamilyFromModel,
  listResolvedModels,
} from "../brain/models.mjs";

export {
  classifyAdapterError,
  detectCreditExhaustion,
  loadHealth,
  isCircuitOpen,
  recordSuccess,
  recordFailure,
  resetAdapterHealth,
  summarizeHealth,
} from "../brain/health.mjs";

export {
  TASK_LEDGER_SCHEMA_VERSION,
  appendTaskEvent,
  readTaskLedger,
  verifyTaskLedgerChain,
  summarizeTaskTimeline,
} from "../brain/task-ledger.mjs";

export { buildCapsule } from "../brain/capsule.mjs";
export { checkBackpackBudget, DEFAULT_BUDGET } from "../brain/budget.mjs";
export { runCapabilityRadar, collectLocalCapabilitySnapshot, diffCapabilitySnapshots } from "../brain/radar.mjs";
export {
  HOST_STATE_SCHEMA_VERSION,
  QUOTAS_SCHEMA_VERSION,
  buildHostState,
  refreshHostState,
  loadCachedHostState,
  setAdapterQuota,
  clearAdapterQuota,
  evaluateHostAlerts,
  computeDeepSeekOffPeakState,
} from "../brain/host-state.mjs";
export {
  QUOTA_GOVERNOR_SCHEMA_VERSION,
  loadQuotaGovernorState,
  reserveQuotaCall,
  completeQuotaCall,
  markQuotaExhausted,
  recordQuotaInvalidation,
  clearQuotaGovernorAdapter,
} from "../brain/quota-governor.mjs";
export {
  CONVERSATION_INDEX_SCHEMA_VERSION,
  buildConversationIndex,
  indexConversations,
  searchConversationIndex,
  getConversationIndexStats,
  queryRouterMemory,
  resetConversationIndex,
  sanitizeFtsQuery,
  redactIndexText,
} from "../brain/conversation-index.mjs";

// Absorbed battle-tested guards from legacy dual-brain-guard v1:
// 1) evasive git mutation detection, 2) anti-spoofing audit detection,
// 3) non-sticky per-turn opt-out, 4) anti-recursion & bounded fail-safe.
export {
  createInitialState,
  isMutatingGitCommand,
  isRealAuditCliCommand,
  evaluateCommitGate,
  evaluateStopGate,
  classifyToolOutcome,
  beginTurn,
} from "./dual-brain-guard.mjs";
