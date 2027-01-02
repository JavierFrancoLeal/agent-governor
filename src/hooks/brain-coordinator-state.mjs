// Shared locked atomic state helper for Provider-Agnostic Dual-Brain hooks v3.1 (canonical state/<convId>.json).
// Uses atomic mkdir spin-lock to eliminate concurrent PostToolUse read-modify-write races.
// Supports both DSH and Codex as verified cross-family second brains while preserving legacy DSH fields.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { parseStructuredCouncilOutput, verifySymmetricEnvelope } from '../brain/symmetric.mjs';
import { evaluateSynthesisCoverage } from '../brain/council-coverage.mjs';
import { normalizeMinimaxReview } from '../brain/adapters.mjs';
import { TIER_RANK } from '../brain/task-router.mjs';
import { acquireDirLock, ensureReceiptKeyPair, signReceipt, verifyOverrideSignature, verifyReceiptSignature } from '../brain/receipt-integrity.mjs';

// The family of the workstream is the family of the resolved executor, not a stale
// primaryBrain default. Prefer an explicit role/executor family, then the adapter's
// declared family, then the legacy primaryBrain fallback.
function resolveWriterFamily(policy) {
  const families = policy?.families || {};
  const executorId = String(policy?.roles?.executor || policy?.primaryBrain || 'antigravity').trim().toLowerCase();
  const adapterFamily = policy?.adapters?.[executorId]?.family;
  return String(
    families[executorId] ||
    adapterFamily ||
    families[policy?.primaryBrain] ||
    families.antigravity ||
    'google',
  ).trim().toLowerCase();
}

const GOVERNOR_HOME = process.env.AGENT_GOVERNOR_HOME || path.join(os.homedir(), '.agent-governor');
export const STATE_DIR = path.resolve(process.env.AGENT_GOVERNOR_STATE_DIR || path.join(GOVERNOR_HOME, 'state'));
export const RECEIPTS_DIR = path.resolve(process.env.AGENT_GOVERNOR_RECEIPTS_DIR || path.join(GOVERNOR_HOME, 'receipts'));
export const POLICY_PATH = path.join(GOVERNOR_HOME, 'policy.json');
const AUDIT_VETO_TTL_MS = Math.max(60_000, Number(process.env.AGENT_GOVERNOR_VETO_TTL_MS) || 24 * 60 * 60_000);
const RECEIPT_TTL_MS = Math.max(60_000, Number(process.env.AGENT_GOVERNOR_RECEIPT_TTL_MS) || 24 * 60 * 60_000);
const MAX_PENDING_AUDIT_REQUESTS = 200;
// A minimax vote only ever arrives as the explicit VERDICT line its adapter renders; review prose
// that merely ends in PASS must never be read as a vote for that family.
const EXPLICIT_POSITIVE_VERDICT_RE = /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:PASS|APPROVE|APPROVED|OK)\b/i;
// A council member only votes when the council's own classifier reads APPROVE in its structured
// output. Both consumers must agree with a council-generated envelope: a text verdict line, a match
// inside invalid JSON or any prose is UNPARSED for the council, so it can never be a vote here.
export function memberExplicitlyApproves(memberOut) {
  const text = String(memberOut || '');
  if (!text.trim()) return false;
  return parseStructuredCouncilOutput(text).verdict === 'APPROVE';
}
export const BRAIN_DIR = path.resolve(process.env.AGENT_GOVERNOR_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
// A Stratum-0 refusal is a structured status the Core writes, never a keyword in the audit text: an
// audit whose prose merely mentions STRATUM_0_ONLY must keep its verdict, and only the field may refuse
// the audit.
export function isStratum0OnlyOutput(text) {
  // The refusal is a field of a complete envelope, never a word inside a larger text: a quoted
  // fragment in an audit that carries a verdict must not be read as the state of the Core.
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{')) return false;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return parsed.mode === 'STRATUM_0_ONLY' || parsed.status === 'STRATUM_0_ONLY';
}

// The audited root is a field of the envelope, compared with the snapshot. A path that differs only
// by a symlink is the same worktree, so both sides are resolved before they are compared; a root
// that is not declared cannot be compared and is not a finding.
function sameAuditedRoot(a, b) {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  if (!x || !y) return false;
  if (x === y) return true;
  try {
    return fs.realpathSync(x) === fs.realpathSync(y);
  } catch {
    return path.resolve(x) === path.resolve(y);
  }
}

function matchesVetoReceipt(r, veto, vetoDigest, state = null, { includeSuperseded = false, ignoreExpiry = false } = {}) {
  if (!r || typeof r !== 'object' || !veto || typeof veto !== 'object') return false;
  if (!ignoreExpiry && !isVetoActive(veto)) return false;
  if (veto.superseded && !includeSuperseded) return false;
  if (!sameAuditedRoot(r.workspace_id, veto.workspace_id)) return false;
  if (String(r.evidence_digest || '') === String(vetoDigest || '')) return true;
  // Structural prompt/council votes carry a digest derived from revision + prompt, but remain
  // bound to the repository revision through auditObligation.workspace_revision.
  const ob = state?.auditObligation;
  if (ob && ob.source === 'prompt' && r.obligation_id && r.obligation_id === ob.obligation_id) {
    const obRevision = String(ob.workspace_revision || '').trim();
    if (!obRevision || obRevision === String(vetoDigest || '')) {
      if (!ob.workspace_root || sameAuditedRoot(r.workspace_id, ob.workspace_root) || sameAuditedRoot(veto.workspace_id, ob.workspace_root)) {
        return true;
      }
    }
  }
  return false;
}

function isVetoActive(veto, now = Date.now()) {
  if (!veto || typeof veto !== 'object') return false;
  if (veto.expires_at) {
    const exp = Date.parse(String(veto.expires_at));
    if (Number.isFinite(exp) && exp <= now) return false;
  }
  return true;
}

function isStoredReceiptActive(receipt, now = Date.now()) {
  const expires = Date.parse(String(receipt?.expires_at || ''));
  if (Number.isFinite(expires)) return expires > now;
  const finished = Date.parse(String(receipt?.finished_at || ''));
  return Number.isFinite(finished) && finished + RECEIPT_TTL_MS > now;
}

function receiptStartedAfter(receipt, boundaryMs, barrierStep = null) {
  const hasVetoStep =
    barrierStep !== null &&
    barrierStep !== undefined &&
    Number.isFinite(Number(barrierStep));
  const receiptStep = Number(receipt?.step_idx);
  const vetoStep = hasVetoStep ? Number(barrierStep) : NaN;
  if (
    receipt?.step_idx !== undefined &&
    receipt?.step_idx !== null &&
    Number.isFinite(receiptStep)
  ) {
    if (hasVetoStep) return receiptStep > vetoStep;
    const started = Date.parse(String(receipt?.requested_at || ''));
    const stepFinished = Date.parse(String(receipt?.finished_at || ''));
    if (!Number.isFinite(started)) return false;
    return (
      Number.isFinite(boundaryMs) &&
      Number.isFinite(stepFinished) &&
      started > boundaryMs &&
      stepFinished > boundaryMs
    );
  }
  const finished = Date.parse(String(receipt?.finished_at || ''));
  const requestedRaw = String(receipt?.requested_at || '');
  if (!requestedRaw) return false;
  const requested = Date.parse(requestedRaw);
  return (
    Number.isFinite(boundaryMs) &&
    Number.isFinite(requested) &&
    Number.isFinite(finished) &&
    requested > boundaryMs &&
    finished > boundaryMs
  );
}

function isAuthorizedVerifierReceipt(policy, adapter, family) {
  const authorized = Array.isArray(policy?.verifiers) ? policy.verifiers : [];
  if (authorized.length === 0) return false;
  const adapterLower = String(adapter || '').trim().toLowerCase();
  const familyLower = String(family || '').trim().toLowerCase();
  return authorized.some((id) => {
    const entry = String(id || '').trim().toLowerCase();
    if (!entry) return false;
    if (entry === adapterLower) return true;
    const declaredFamily = String(policy?.families?.[id] || policy?.families?.[entry] || '')
      .trim()
      .toLowerCase();
    return Boolean(familyLower && (entry === familyLower || declaredFamily === familyLower));
  });
}

function revisionContinuityCovers(state, root, fromRevision, toRevision) {
  const from = String(fromRevision || '');
  const to = String(toRevision || '');
  if (!from || !to) return false;
  if (from === to) return true;
  const list = Array.isArray(state?.revisionContinuity) ? state.revisionContinuity : [];
  const queue = [from];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      if (String(entry.from_revision || '') !== current) continue;
      if (root && entry.workspace_id && !sameAuditedRoot(entry.workspace_id, root)) continue;
      const next = String(entry.to_revision || '');
      if (!next || seen.has(next)) continue;
      if (next === to) return true;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

export function consumeHumanOverride({ repoRoot = '', revision = '', actions = [], destination = undefined } = {}) {
  const home = process.env.AGENT_GOVERNOR_HOME || path.join(os.homedir(), '.agent-governor');
  const dir = path.join(home, 'overrides');
  let expectedFingerprint = String(
    process.env.AGENT_GOVERNOR_OVERRIDE_PUBLIC_KEY_SHA256 ||
    process.env.AGENT_GOVERNOR_OVERRIDE_FINGERPRINT ||
    ''
  ).trim().toLowerCase();
  if (!expectedFingerprint) {
    try {
      const gateConfig = JSON.parse(
        fs.readFileSync(path.join(home, 'dsh-governance', 'gate-config.json'), 'utf8')
      );
      expectedFingerprint = String(gateConfig?.overridePublicKeySha256 || '').trim().toLowerCase();
    } catch {}
  }
  if (!/^[0-9a-f]{64}$/.test(expectedFingerprint)) return null;
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let record = null;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object') continue;
    const action = String(record.action || '').toLowerCase();
    if (!Array.isArray(actions) || !actions.includes(action)) continue;
    if (!sameAuditedRoot(record.repo_root, repoRoot)) continue;
    if (revision && record.revision && String(record.revision) !== String(revision)) continue;
    if (destination !== undefined && String(record.destination || '').trim() !== String(destination || '').trim()) continue;
    const exp = Date.parse(String(record.expires_at || ''));
    if (!Number.isFinite(exp) || exp <= Date.now()) continue;
    const verified = verifyOverrideSignature(record, { home, expectedFingerprint });
    if (!verified.ok) continue;
    try {
      const consumedDir = path.join(dir, 'consumed');
      fs.mkdirSync(consumedDir, { recursive: true, mode: 0o700 });
      const archive = path.join(consumedDir, `${record.override_id || name.replace(/\.json$/, '')}.json`);
      fs.linkSync(file, archive);
      fs.unlinkSync(file);
    } catch {
      continue;
    }
    return record;
  }
  return null;
}

function pruneAuditReceipts(state, currentSnap) {
  if (!state || !Array.isArray(state.auditReceipts)) return;
  const ob = state.auditObligation;
  const groups = new Map();
  for (const r of state.auditReceipts) {
    if (!r || typeof r !== 'object') continue;
    let key;
    try {
      key = fs.realpathSync(String(r.workspace_id || '')) || path.resolve(String(r.workspace_id || ''));
    } catch {
      key = path.resolve(String(r.workspace_id || ''));
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const isProtected = (r) => {
    if (ob) {
      if (ob.obligation_id && r.obligation_id === ob.obligation_id) return true;
      if (
        (!ob.workspace_root || sameAuditedRoot(r.workspace_id, ob.workspace_root)) &&
        (!ob.workspace_revision || r.evidence_digest === ob.workspace_revision || r.evidence_digest === ob.evidence_digest)
      ) return true;
    }
    if (
      currentSnap?.root &&
      sameAuditedRoot(r.workspace_id, currentSnap.root) &&
      (!currentSnap.rev ||
        revisionContinuityCovers(state, currentSnap.root, r.evidence_digest, currentSnap.rev))
    ) return true;
    if (
      state.lastProAuditRoot &&
      sameAuditedRoot(r.workspace_id, state.lastProAuditRoot) &&
      (!state.lastProAuditRevision || r.evidence_digest === state.lastProAuditRevision)
    ) return true;
    return false;
  };
  const keptGroups = [];
  for (const [key, entries] of groups) {
    const protectedEntries = entries.filter(isProtected);
    const rest = entries.filter((r) => !protectedEntries.includes(r));
    // Preserve the freshest protected vote per family/adapter/revision/tier so a burst of
    // retries from one family never evicts another family's required quorum vote, and a fresh
    // lower-tier receipt is never discarded just because an older higher-tier one exists.
    const receiptFreshness = (r) => {
      const exp = Date.parse(String(r.expires_at || ''));
      if (Number.isFinite(exp)) return exp;
      const fin = Date.parse(String(r.finished_at || ''));
      return Number.isFinite(fin) ? fin + RECEIPT_TTL_MS : 0;
    };
    const protectedByFamily = new Map();
    for (const r of protectedEntries) {
      const famKey = `${String(r.evidence_digest || '')}|${String(r.adapter || '').toLowerCase()}|${String(r.family || '').toLowerCase()}|${String(r.obligation_id || '')}|${String(r.tier || '').toLowerCase()}`;
      const existing = protectedByFamily.get(famKey);
      if (!existing) {
        protectedByFamily.set(famKey, r);
        continue;
      }
      if (receiptFreshness(r) >= receiptFreshness(existing)) {
        protectedByFamily.set(famKey, r);
      }
    }
    const bounded = [
      ...Array.from(protectedByFamily.values()).slice(-40),
      ...rest.slice(-40),
    ];
    if (bounded.length > 0) keptGroups.push({ key, entries: bounded, protectedCount: protectedEntries.length });
  }
  if (keptGroups.length > 20) {
    keptGroups.sort((a, b) => b.protectedCount - a.protectedCount);
    keptGroups.length = 20;
  }
  state.auditReceipts = keptGroups.flatMap((g) => g.entries);
}

export const VALID_PROVIDERS = new Set(['dsh', 'codex', 'mistral-vibe', 'glm-vibe', 'minimax']);
export const YIELD_ORIGINS = new Set(['dsh', 'codex', 'mistral-vibe', 'glm-vibe', 'minimax', 'swarm-worker', 'brain-coordinator']);

export function shouldYieldForAuditor(env = process.env) {
  // Explicit role markers win: executors spawned by invokeAdapter carry READONLY=0 and
  // may also inherit DUAL_BRAIN_ORIGIN/BRAIN_AUDITOR_DEPTH; they must never self-exempt.
  const readOnly = String(env?.BRAIN_AUDITOR_READONLY ?? '').trim();
  if (readOnly === '0') return false;
  if (readOnly === '1') return true;
  const origin = String(env?.DUAL_BRAIN_ORIGIN || '').trim().toLowerCase();
  if (YIELD_ORIGINS.has(origin)) return true;
  const depth = Number(env?.BRAIN_AUDITOR_DEPTH || 0);
  return Number.isFinite(depth) && depth >= 1;
}

export function statePathFor(convId) {
  const safeId = String(convId).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(STATE_DIR, `${safeId}.json`);
}

export function defaultProviderState() {
  return {
    lastStep: 0,
    lastProStep: 0,
    lastTier: '',
    lastDetail: '',
    failedCount: 0,
  };
}

export const MAX_AUDIT_ROUNDS = 2;

export function defaultRoundCap() {
  return {
    maxRounds: MAX_AUDIT_ROUNDS,
    rejectedRounds: 0,
    frozen: false,
    lastRevision: '',
    lastVerdict: '',
    escalatedAt: '',
  };
}

export function isRoundCapFrozen(state) {
  return Boolean(state?.roundCap?.frozen);
}

export function recordAuditRound(state, { verdict = '', revision = '', nowIso = new Date().toISOString() } = {}) {
  if (!state || typeof state !== 'object') return defaultRoundCap();
  const cap = { ...defaultRoundCap(), ...(state.roundCap && typeof state.roundCap === 'object' ? state.roundCap : {}) };
  const maxRounds = Number.isSafeInteger(cap.maxRounds) && cap.maxRounds >= 1 ? cap.maxRounds : MAX_AUDIT_ROUNDS;
  cap.maxRounds = maxRounds;
  const v = String(verdict || '').trim().toUpperCase();
  if (v === 'PASS' || v === 'VOTE' || v === 'APPROVE' || v === 'APPROVED' || v === 'OK') {
    cap.rejectedRounds = 0;
    cap.frozen = false;
    cap.lastRevision = String(revision || '');
    cap.lastVerdict = 'PASS';
    cap.escalatedAt = '';
  } else if (v === 'REJECT' || v === 'BLOCK' || v === 'VETO' || v === 'FAIL' || v === 'REQUEST_CHANGES') {
    cap.rejectedRounds = (Number(cap.rejectedRounds) || 0) + 1;
    cap.lastRevision = String(revision || '');
    cap.lastVerdict = 'REJECT';
    if (cap.rejectedRounds >= maxRounds) {
      cap.frozen = true;
      if (!cap.escalatedAt) cap.escalatedAt = nowIso;
    }
  }
  state.roundCap = cap;
  return cap;
}

export function buildRoundCapEscalationCard(state) {
  const cap = { ...defaultRoundCap(), ...(state?.roundCap && typeof state.roundCap === 'object' ? state.roundCap : {}) };
  return {
    frozen: Boolean(cap.frozen),
    rejectedRounds: Number(cap.rejectedRounds) || 0,
    maxRounds: Number(cap.maxRounds) || MAX_AUDIT_ROUNDS,
    lastRevision: String(cap.lastRevision || ''),
    escalatedAt: String(cap.escalatedAt || ''),
    summary: `Round Cap reached (${Number(cap.rejectedRounds) || 0}/${Number(cap.maxRounds) || MAX_AUDIT_ROUNDS} rejected rounds): edits frozen pending human decision (5R).`,
    options: [
      { id: 'waive', label: 'Accept trade-off / waive finding', action: 'Record explicit human ruling and proceed with minimal scope.' },
      { id: 'narrow', label: 'Split / narrow scope', action: 'Commit clean subset first and defer remaining findings to a separate ticket.' },
      { id: 'switch', label: 'Switch executor or arbitrate', action: 'Run `agent-governor brain use-executor <adapter>` or `agent-governor brain arbitrate`.' },
    ],
  };
}

export function defaultState() {
  return {
    lastMutationStep: 0,
    lastProMutationStep: 0,
    lastMutationSummary: '',
    lastMutationRoot: '',
    lastMutationAt: '',
    lastProMutationAt: '',
    roundCap: defaultRoundCap(),
    // Canonical provider-agnostic audit state (v3.1)
    lastSecondBrainStep: 0,
    lastSecondBrainProStep: 0,
    lastSecondBrainProvider: '',
    lastSecondBrainTier: '',
    lastSecondBrainDetail: '',
    lastProAuditRevision: '',
    lastProAuditRoot: '',
    lastAuditOrigin: '',
    lastUncreditableAudit: null,
    // The decision of the last outcome is a closed enum: vote, veto, failure, uncreditable,
    // out-of-scope or ignored. An envelope shape the table does not know is telemetry, never a vote.
    lastAuditDecision: '',
    lastAuditDecisionReason: '',
    lastUnknownEnvelopeShape: null,
    secondBrainFailedCount: 0,
    byProvider: {
      dsh: defaultProviderState(),
      codex: defaultProviderState(),
      'mistral-vibe': defaultProviderState(),
      minimax: defaultProviderState(),
    },
    pendingBackgroundAudits: [],
    // Persisted risk-derived audit obligation & digest-bound atomic receipts (Pillars A & D)
    auditObligation: null,
    turnMutatedFiles: [],
    turnStratum0Passed: false,
    turnAmbiguousMutation: false,
    pendingAuditRequests: [],
    auditReceipts: [],
    auditVetoes: [],
    recentAuditIds: [],
    revisionContinuity: [],
    pendingCommitTrees: {},
    // Legacy DSH mirrors preserved for backward compatibility with existing tests & telemetry
    lastDshStep: 0,
    lastDshProStep: 0,
    lastDshOverlay: '',
    dshFailedCount: 0,
    // Casebook auto-trigger state (v3.2): arms on fix commits or audit-rework until ENGINEERING_POSTMORTEMS.md is updated
    lastFixIncidentStep: 0,
    lastFixIncidentSummary: '',
    lastCasebookTouchStep: 0,
    casebookPromptedStep: 0,
    hygienePromptedAtBytes: 0,
    bypassRequested: false,
    metrics: {
      codeMutations: 0,
      docMutations: 0,
      proAudits: 0,
      flashAudits: 0,
      dshAudits: 0,
      codexAudits: 0,
      mistralVibeAudits: 0,
      minimaxAudits: 0,
      uncreditableAudits: 0,
      unknownEnvelopeShapes: 0,
      runCodeAudits: 0,
      directAudits: 0,
      overprovisionedProAudits: 0,
      postAuditReworks: 0,
      overprovisionedStreak: 0,
      reworkStreak: 0,
    },
  };
}

export function normalizeState(parsed) {
  const base = defaultState();
  if (!parsed || typeof parsed !== 'object') return base;
  const merged = { ...base, ...parsed };
  if (!merged.lastMutationAt && Number(merged.lastMutationStep || 0) > 0) {
    merged.lastMutationAt = '1970-01-01T00:00:01.000Z';
  }
  if (!merged.lastProMutationAt && Number(merged.lastProMutationStep || 0) > 0) {
    merged.lastProMutationAt = merged.lastMutationAt || '1970-01-01T00:00:01.000Z';
  }
  merged.metrics = { ...base.metrics, ...(parsed.metrics || {}) };
  merged.roundCap = { ...defaultRoundCap(), ...(parsed.roundCap && typeof parsed.roundCap === 'object' ? parsed.roundCap : {}) };
  const bp = parsed.byProvider && typeof parsed.byProvider === 'object' ? parsed.byProvider : {};
  merged.byProvider = Object.fromEntries(
    Object.entries({ ...base.byProvider, ...bp }).map(([id, entry]) => [id, { ...defaultProviderState(), ...entry }]),
  );
  merged.pendingBackgroundAudits = Array.isArray(parsed.pendingBackgroundAudits)
    ? parsed.pendingBackgroundAudits.filter(e => e && typeof e === 'object' && typeof e.taskId === 'string').slice(-20)
    : [];
  merged.auditObligation = parsed.auditObligation && typeof parsed.auditObligation === 'object' && !Array.isArray(parsed.auditObligation)
    ? parsed.auditObligation
    : null;
  merged.auditVetoes = Array.isArray(parsed.auditVetoes)
    ? parsed.auditVetoes.filter(v => v && typeof v === 'object' && !Array.isArray(v) && isVetoActive(v))
    : [];
  merged.turnMutatedFiles = Array.isArray(parsed.turnMutatedFiles)
    ? parsed.turnMutatedFiles.filter((f) => typeof f === 'string' && f.trim()).slice(-100)
    : [];
  merged.turnStratum0Passed = Boolean(parsed.turnStratum0Passed);
  merged.turnAmbiguousMutation = Boolean(parsed.turnAmbiguousMutation);
  merged.pendingAuditRequests = Array.isArray(parsed.pendingAuditRequests)
    ? parsed.pendingAuditRequests.filter(e => e && typeof e === 'object' && typeof e.audit_id === 'string')
    : [];
  merged.auditReceipts = Array.isArray(parsed.auditReceipts)
    ? parsed.auditReceipts.filter(e => e && typeof e === 'object' && typeof e.audit_id === 'string')
    : [];
  const expiredVetoIdsOnLoad = new Set(
    Array.isArray(parsed.auditVetoes)
      ? parsed.auditVetoes
          .filter(v => v && typeof v === 'object' && !Array.isArray(v) && !isVetoActive(v))
          .map(v => String(v.audit_id || ''))
          .filter(Boolean)
      : []
  );
  merged.recentAuditIds = Array.isArray(parsed.recentAuditIds)
    ? parsed.recentAuditIds.filter(id => typeof id === 'string' && id.trim() && !expiredVetoIdsOnLoad.has(id)).slice(-200)
    : [];
  merged.revisionContinuity = Array.isArray(parsed.revisionContinuity)
    ? parsed.revisionContinuity
        .filter(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            typeof entry.from_revision === 'string' &&
            typeof entry.to_revision === 'string' &&
            entry.workspace_id
        )
        .slice(-200)
    : [];
  merged.pendingCommitTrees =
    parsed.pendingCommitTrees &&
    typeof parsed.pendingCommitTrees === 'object' &&
    !Array.isArray(parsed.pendingCommitTrees)
      ? parsed.pendingCommitTrees
      : {};
  // Backfill legacy DSH-only state files into canonical provider-agnostic fields
  if (Number(merged.lastDshStep || 0) > Number(merged.byProvider.dsh.lastStep || 0)) {
    merged.byProvider.dsh.lastStep = Number(merged.lastDshStep || 0);
  }
  if (Number(merged.lastDshProStep || 0) > Number(merged.byProvider.dsh.lastProStep || 0)) {
    merged.byProvider.dsh.lastProStep = Number(merged.lastDshProStep || 0);
  }
  if (Number(merged.dshFailedCount || 0) > Number(merged.byProvider.dsh.failedCount || 0)) {
    merged.byProvider.dsh.failedCount = Number(merged.dshFailedCount || 0);
  }
  // Only backfill secondBrainFailedCount from legacy dshFailedCount when v3 field was absent
  if (parsed.secondBrainFailedCount === undefined) {
    merged.secondBrainFailedCount = Number(merged.dshFailedCount || 0);
  }
  const providerEntries = Object.values(merged.byProvider);
  merged.lastSecondBrainStep = Math.max(
    Number(merged.lastSecondBrainStep || 0),
    Number(merged.lastDshStep || 0),
    ...providerEntries.map(p => Number(p?.lastStep || 0)),
  );
  merged.lastSecondBrainProStep = Math.max(
    Number(merged.lastSecondBrainProStep || 0),
    Number(merged.lastDshProStep || 0),
    ...providerEntries.map(p => Number(p?.lastProStep || 0)),
  );
  return merged;
}

function readConfig(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Use built-in three-brain defaults when the policy is unavailable.
  }
  return null;
}

export function readActivePairConfig() {
  const policy = readConfig(POLICY_PATH) || {};
  const ids = policy?.activeAdapters ?? ['antigravity', 'codex', 'dsh'];
  const activeBrains = [...new Set(Array.isArray(ids) ? ids : [])].filter(id =>
    typeof id === 'string' && /^[a-z][a-z0-9._-]*$/i.test(id) && !Object.hasOwn(Object.prototype, id)
    && policy?.adapters?.[id]?.enabled !== false);
  const primaryBrain = String(policy.roles?.executor || policy.primaryBrain || 'antigravity').trim().toLowerCase();
  const verifiers = activeBrains.filter(id => id !== primaryBrain);
  const valid = new Set([...VALID_PROVIDERS, ...verifiers]);
  const provider = value => {
    const id = String(value || '').trim().toLowerCase();
    return valid.has(id) ? id : '';
  };
  const globalStrict = policy.strictProvider === true || Boolean(provider(policy.strictProvider));
  const secondBrain = provider(policy.strictProvider) || provider(policy.secondBrain)
    || provider(policy.roles?.auditor) || verifiers[0] || 'codex';
  const cfg = {
    activePair: String(policy.activePair || '').trim() || `${primaryBrain}+${secondBrain}`,
    secondBrain,
    strictProvider: Boolean(globalStrict),
    juryThirdBrain: provider(policy.juryThirdBrain) || verifiers.find(id => id !== secondBrain) || 'codex',
  };

  // A pin adds a required participant without reducing the minimum.
  const envStrict = String(process.env.DUAL_BRAIN_STRICT_PROVIDER || '').trim().toLowerCase();
  const envSecond = String(process.env.DUAL_BRAIN_SECOND_BRAIN || '').trim().toLowerCase();
  if (valid.has(envSecond) && !globalStrict) {
    cfg.secondBrain = envSecond;
    cfg.activePair = `${primaryBrain}+${envSecond}`;
  }
  if (valid.has(envStrict)) {
    cfg.secondBrain = envStrict;
    cfg.strictProvider = true;
    cfg.activePair = `${primaryBrain}+${envStrict}`;
  }
  cfg.primaryBrain = primaryBrain;
  cfg.roles = policy.roles || {};
  cfg.adapters = policy.adapters || {};
  cfg.activeBrains = activeBrains;
  cfg.verifiers = verifiers;
  cfg.auditor = provider(policy.roles?.auditor) || 'codex';
  cfg.council = policy.council || {};
  cfg.fanOut = policy.fanOut || policy.fanout || null;
  const defaults = {
    antigravity: 'google',
    codex: 'openai',
    dsh: 'deepseek',
    claude: 'anthropic',
    'mistral-vibe': 'mistral',
    'glm-vibe': 'zai',
    minimax: 'minimax',
  };
  cfg.families = Object.fromEntries(['antigravity', primaryBrain, ...verifiers].map(id =>
    [id, String(policy.adapters?.[id]?.family ?? defaults[id] ?? '').trim().toLowerCase()]));
  const minimum = policy.quorum?.minIndependentVerifiers;
  cfg.minIndependentVerifiers = Number.isSafeInteger(minimum) ? Math.max(1, minimum) : 2;
  return cfg;
}

// Re-evaluate policy and each individual snapshot. Pre-migration records lack
// provenance and must be refreshed before they can authorize an operation.
export function getEffectiveAuditView(state, cfg, target, since) {
  const strictProvider = cfg.strictProvider ? cfg.secondBrain : '';
  const writerFamily = resolveWriterFamily(cfg);
  if (
    target?.rev &&
    Array.isArray(state?.auditVetoes) &&
    state.auditVetoes.some(
      (v) => isVetoActive(v) && !v.superseded && sameAuditedRoot(v.workspace_id, target.root) && String(v.evidence_digest || '') === String(target.rev)
    )
  ) {
    return { strictProvider, lastAuditStep: 0, lastProAuditStep: 0, count: 0, satisfied: false };
  }
  const verified = new Set();
  let pinned = !strictProvider;
  let lastAuditStep = 0;
  let lastProAuditStep = 0;
  const writerFamilyKey = String(writerFamily || '').trim().toLowerCase();
  for (const id of cfg.verifiers) {
    const vote = state.byProvider?.[id];
    if (!target || !vote) continue;
    // The family that counts is the one the vote recorded: an envelope that declares a family
    // decides its own family, so two envelopes that declare the same family can never satisfy a
    // two-family quorum. A vote that recorded no family falls back to the family of policy.
    const family = String(vote.family || cfg.families[id] || '').trim().toLowerCase();
    if (!family || family === writerFamilyKey) continue;
    if (sameAuditedRoot(vote.lastRoot, target.root) && vote.lastFamily === family && (!strictProvider || id === strictProvider)) {
      lastAuditStep = Math.max(lastAuditStep, vote.lastStep || 0);
    }
    if (!sameAuditedRoot(vote.lastProAuditRoot, target.root) ||
        !revisionContinuityCovers(state, target.root, vote.lastProAuditRevision, target.rev) ||
        vote.family !== family || !(vote.lastProStep > since)) continue;
    const voteExpiresMs = Date.parse(String(vote.lastProExpiresAt || ''));
    if (!Number.isFinite(voteExpiresMs) || voteExpiresMs <= Date.now()) continue;
    verified.add(family);
    if (id === strictProvider) pinned = true;
    lastProAuditStep = Math.max(lastProAuditStep, vote.lastProStep);
  }
  if (target?.rev) {
    for (const r of Array.isArray(state.auditReceipts) ? state.auditReceipts : []) {
      if (!r || typeof r !== 'object') continue;
      const verdict = String(r.verdict || '').trim().toUpperCase();
      if (!/^(?:PASS|APPROVE|APPROVED|OK)$/.test(verdict)) continue;
      if (!isStoredReceiptActive(r)) continue;
      const fam = String(r.family || cfg.families?.[r.adapter] || '').trim().toLowerCase();
      if (!fam || fam === writerFamilyKey) continue;
      if (!isAuthorizedVerifierReceipt(cfg, String(r.adapter || '').trim(), fam)) continue;
      if (
        !sameAuditedRoot(r.workspace_id, target.root) ||
        !revisionContinuityCovers(state, target.root, r.evidence_digest, target.rev)
      ) continue;
      if ((state.auditVetoes || []).some((v) => isVetoActive(v) && matchesVetoReceipt(r, v, v.evidence_digest, state))) continue;
      const receiptTierRank = TIER_RANK[String(r.tier || '').trim().toLowerCase()];
      if (receiptTierRank === undefined || receiptTierRank < TIER_RANK.standard) continue;
      verified.add(fam);
      if (strictProvider && String(r.adapter || '').toLowerCase() === strictProvider) pinned = true;
    }
  }
  return { strictProvider, lastAuditStep, lastProAuditStep, count: verified.size,
    satisfied: pinned && verified.size >= cfg.minIndependentVerifiers };
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function readLockOwner(lockDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function processAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function acquireLock(lockDir, timeoutMs = 400) {
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      try {
        fs.writeFileSync(
          path.join(lockDir, 'owner.json'),
          JSON.stringify({
            pid: process.pid,
            host: os.hostname(),
            token,
            startedAt: new Date().toISOString(),
          }),
          { mode: 0o600 }
        );
      } catch {}
      return token;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        const owner = readLockOwner(lockDir);
        if (owner) {
          const sameHost = !owner.host || owner.host === os.hostname();
          if (sameHost && processAlive(owner.pid)) {
            sleepSync(8);
            continue;
          }
          if (!sameHost) {
            let age = 0;
            try { age = Date.now() - fs.statSync(lockDir).mtimeMs; } catch {}
            if (age < 30 * 60_000) {
              sleepSync(8);
              continue;
            }
          }
          try {
            const current = readLockOwner(lockDir);
            if (current && current.token === owner.token) {
              try { fs.rmSync(path.join(lockDir, 'owner.json'), { force: true }); } catch {}
              fs.rmdirSync(lockDir);
              continue;
            }
          } catch {}
        } else {
          let age = 0;
          try { age = Date.now() - fs.statSync(lockDir).mtimeMs; } catch {}
          if (age > 30_000) {
            try {
              fs.rmdirSync(lockDir);
              continue;
            } catch {}
          }
        }
        sleepSync(8);
        continue;
      }
      return null;
    }
  }
  return null;
}

function releaseLock(lockDir, token) {
  try {
    const owner = readLockOwner(lockDir);
    if (token && owner && owner.token && owner.token !== token) return;
    try { fs.rmSync(path.join(lockDir, 'owner.json'), { force: true }); } catch {}
    fs.rmdirSync(lockDir);
  } catch {
    // ignore
  }
}

export function readStateStrict(convId) {
  const file = statePathFor(convId);
  if (!fs.existsSync(file)) return { exists: false, corrupt: false, state: defaultState() };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { exists: true, corrupt: true, state: defaultState() };
    }
    return { exists: true, corrupt: false, state: normalizeState(parsed) };
  } catch {
    return { exists: true, corrupt: true, state: defaultState() };
  }
}

export function updateStateLocked(convId, mutatorFn) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = statePathFor(convId);
  const lockDir = `${file}.lock`;
  const lockToken = acquireLock(lockDir, 1000);
  if (!lockToken) {
    return { state: readStateStrict(convId).state, result: false, lockTimedOut: true };
  }
  try {
    let state = defaultState();
    let raw = null;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new Error(`STATE_READ_FAILED: ${error?.message || error}`);
      }
    }
    if (raw !== null) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(`STATE_CORRUPT: ${error?.message || error}`);
      }
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('STATE_CORRUPT: state is not an object');
      }
      state = normalizeState(parsed);
    }
    const result = mutatorFn(state);
    if (result !== false) {
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    }
    return { state, result };
  } finally {
    if (lockToken) releaseLock(lockDir, lockToken);
  }
}

const BG_TASK_BANNER_RE = /^Tool is running as a background task with task id:/m;
const BG_TASK_ID_RE = /^Tool is running as a background task with task id:\s*([^\s\r\n]+)/m;
const BG_TASK_LOG_RE = /^Task logs are available at:\s*file:\/\/([^\r\n]+)/m;
const MAX_PENDING_BG_AUDITS = 20;
const PENDING_BG_TTL_MS = 60 * 60 * 1000;

function safeConvSubdir(convId, ...parts) {
  const safeId = String(convId || '').trim();
  if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..')) return '';
  const root = path.resolve(BRAIN_DIR, safeId);
  if (!root.startsWith(BRAIN_DIR + path.sep)) return '';
  return path.resolve(root, ...parts);
}

function validateTaskLogPath(convId, rawLogPath, expectedTaskNum = '') {
  const tasksDir = safeConvSubdir(convId, '.system_generated', 'tasks');
  if (!tasksDir || !rawLogPath) return '';
  if (expectedTaskNum && !/^task-\d+$/.test(expectedTaskNum)) return '';
  try {
    const resolved = path.resolve(decodeURIComponent(rawLogPath.trim()));
    if (!resolved.startsWith(tasksDir + path.sep)) return '';
    if (expectedTaskNum && path.basename(resolved) !== `${expectedTaskNum}.log`) return '';
    if (fs.existsSync(resolved)) {
      const lst = fs.lstatSync(resolved);
      if (!lst.isFile() || lst.isSymbolicLink()) return '';
      const realTasksDir = fs.realpathSync(tasksDir);
      const realResolved = fs.realpathSync(resolved);
      if (!realResolved.startsWith(realTasksDir + path.sep)) return '';
    }
    return resolved;
  } catch {
    return '';
  }
}

export function isBackgroundTaskOutput(outputText) {
  return BG_TASK_BANNER_RE.test(String(outputText || ''));
}

export function extractBackgroundTaskRef(convId, outputText) {
  const text = String(outputText || '');
  const idMatch = BG_TASK_ID_RE.exec(text);
  if (!idMatch) return null;
  const taskId = idMatch[1].trim();
  if (!taskId.startsWith(`${convId}/task-`) || !/^[A-Za-z0-9._-]+\/task-\d+$/.test(taskId)) {
    return null;
  }
  const logMatch = BG_TASK_LOG_RE.exec(text);
  const taskNum = taskId.slice(taskId.lastIndexOf('/') + 1);
  const fallbackLog = safeConvSubdir(convId, '.system_generated', 'tasks', `${taskNum}.log`);
  const logPath = validateTaskLogPath(convId, logMatch ? logMatch[1] : '', taskNum) || fallbackLog;
  const transcriptPath = safeConvSubdir(convId, '.system_generated', 'logs', 'transcript.jsonl');
  let transcriptOffset = 0;
  if (transcriptPath) {
    try {
      transcriptOffset = fs.statSync(transcriptPath).size;
    } catch {
      transcriptOffset = 0;
    }
  }
  return { taskId, logPath, transcriptOffset };
}

function readFileTailFromOffset(filePath, offset) {
  let fd = -1;
  try {
    const st = fs.statSync(filePath);
    const start = Math.max(0, Math.min(Number(offset || 0), st.size));
    const len = st.size - start;
    if (len <= 0) return '';
    // Cap single read to 4 MB for safety
    const cappedStart = len > 4 * 1024 * 1024 ? st.size - 4 * 1024 * 1024 : start;
    const readLen = st.size - cappedStart;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, readLen, cappedStart);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function inspectTranscriptForTask(convId, taskId, logPath, fromOffset = 0) {
  const logsDir = safeConvSubdir(convId, '.system_generated', 'logs');
  const transcriptPath = safeConvSubdir(convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!logsDir || !transcriptPath || !fs.existsSync(transcriptPath)) return { done: false };
  try {
    const lst = fs.lstatSync(transcriptPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return { done: false };
    if (!fs.realpathSync(transcriptPath).startsWith(fs.realpathSync(logsDir) + path.sep)) return { done: false };
  } catch {
    return { done: false };
  }
  const chunk = readFileTailFromOffset(transcriptPath, Math.max(0, Number(fromOffset || 0)));
  if (!chunk || !chunk.includes(taskId)) return { done: false };

  const lines = chunk.split('\n');
  const senderNeedle = `sender=${taskId}`;
  const finishedNeedle = `Task id "${taskId}" finished with result:`;
  const canceledNeedle = `Task id "${taskId}" was canceled with result:`;
  const taskNum = taskId.slice(taskId.lastIndexOf('/') + 1);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes(taskId)) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type !== 'SYSTEM_MESSAGE' || obj?.source !== 'SYSTEM') continue;
    const content = String(obj.content || '');
    if (!content.includes(senderNeedle)) continue;

    if (content.includes(canceledNeedle)) {
      return { done: true, ok: false, canceled: true, outputText: '' };
    }
    if (content.includes(finishedNeedle)) {
      const afterMarker = content.slice(content.indexOf(finishedNeedle) + finishedNeedle.length);
      let exitMatch = /Command exited with code (\d+)\./.exec(afterMarker);
      let stepOutputText = '';
      // When Antigravity truncates long background task results in transcript.jsonl,
      // the preview may still include "Command exited with code 0." while omitting the verdict;
      // ONLY trust Antigravity's anchored truncation header pointing to THIS task's own step number (F-01).
      const expectedStepNum = String(taskNum || '').replace(/^task-/, '');
      const truncMatch = /^\s*The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/[^\r\n]+\/\.system_generated\/steps\/(\d+)\/output\.txt\b/.exec(afterMarker);
      const stepRef = truncMatch && truncMatch[1] === expectedStepNum ? truncMatch : null;
      if (stepRef || !exitMatch) {
        const stepNum = stepRef ? stepRef[1] : expectedStepNum;
        if (/^\d+$/.test(stepNum)) {
          const stepsDir = safeConvSubdir(convId, '.system_generated', 'steps');
          const stepOut = safeConvSubdir(convId, '.system_generated', 'steps', stepNum, 'output.txt');
          if (stepsDir && stepOut && fs.existsSync(stepOut)) {
            try {
              const st = fs.lstatSync(stepOut);
              if (st.isFile() && !st.isSymbolicLink() && fs.realpathSync(stepOut).startsWith(fs.realpathSync(stepsDir) + path.sep)) {
                stepOutputText = fs.readFileSync(stepOut, 'utf8');
                if (!exitMatch) exitMatch = /Command exited with code (\d+)\./.exec(stepOutputText);
              }
            } catch {
              stepOutputText = '';
            }
          }
        }
      }
      const stripCommandBanner = (txt) => {
        const s = String(txt || '');
        const idx = s.indexOf('Command output:\n');
        return idx >= 0 ? s.slice(idx + 'Command output:\n'.length) : s;
      };
      const stepBody = stepOutputText.trim() ? stripCommandBanner(stepOutputText) : '';
      let logBody = '';
      const validLog = validateTaskLogPath(convId, logPath, taskNum);
      if (validLog && fs.existsSync(validLog)) {
        try {
          logBody = fs.readFileSync(validLog, 'utf8');
        } catch {
          logBody = '';
        }
      }
      if (!exitMatch || exitMatch[1] !== '0') {
        // F-02: consult complete task-<N>.log on non-zero exit too so error JSON envelopes attribute to the real auditor.
        const errBody = stepBody.trim() || logBody.trim() || stripCommandBanner(afterMarker);
        return {
          done: true,
          ok: false,
          exitCode: exitMatch ? Number(exitMatch[1]) : -1,
          outputText: errBody.trim(),
        };
      }
      let fullOutput = logBody;
      // Prefer the explicitly referenced steps/<N>/output.txt body (even if a noisy partial
      // task-<N>.log happens to be longer), or fall back to it when task-<N>.log is empty/shorter.
      if (stepBody.trim() && (Boolean(stepRef) || !fullOutput.trim() || stepBody.length >= fullOutput.length)) {
        fullOutput = stepBody;
      }
      if (!fullOutput.trim()) {
        const outIdx = afterMarker.indexOf('Command output:\n');
        fullOutput = outIdx >= 0 ? afterMarker.slice(outIdx + 'Command output:\n'.length) : '';
        const logFooterIdx = fullOutput.lastIndexOf('\nLog: file://');
        if (logFooterIdx >= 0) fullOutput = fullOutput.slice(0, logFooterIdx);
      }
      return { done: true, ok: true, exitCode: 0, outputText: fullOutput };
    }
  }
  return { done: false };
}

function extractCodexBannerModelFromText(text) {
  if (!text) return '';
  const headerOnly = String(text).split(/^\s*user\s*$/m)[0] || '';
  const m = /^\s*model:\s*([A-Za-z0-9._-]+)\s*$/m.exec(headerOnly);
  return m ? m[1].trim() : '';
}

export function recordPendingCouncilCoverage(state, coverage, envelopeSha256 = '', fallbackKey = 'unsealed') {
  if (!state || typeof state !== 'object' || !coverage || coverage.pass !== false) return false;
  if (!state.pendingCouncilCoverages || typeof state.pendingCouncilCoverages !== 'object' || Array.isArray(state.pendingCouncilCoverages)) {
    state.pendingCouncilCoverages = {};
  }
  // Preserve any pre-existing legacy pendingCouncilCoverage before inserting a new entry.
  if (state.pendingCouncilCoverage && state.pendingCouncilCoverage.pass === false) {
    const legacySha = typeof state.pendingCouncilCoverage.envelopeSha256 === 'string' &&
      /^[a-f0-9]{64}$/i.test(state.pendingCouncilCoverage.envelopeSha256.trim())
      ? state.pendingCouncilCoverage.envelopeSha256.trim().toLowerCase()
      : '';
    if (legacySha && !Object.hasOwn(state.pendingCouncilCoverages, legacySha)) {
      state.pendingCouncilCoverages[legacySha] = { ...state.pendingCouncilCoverage, envelopeSha256: legacySha };
    }
  }
  const sha = typeof envelopeSha256 === 'string' && /^[a-f0-9]{64}$/i.test(envelopeSha256.trim())
    ? envelopeSha256.trim().toLowerCase()
    : '';
  const parseErrorCount = Array.isArray(coverage.parseErrors) ? coverage.parseErrors.length : Number(coverage.parseErrorCount || 0);
  const unaccountedCount = Number(coverage.unaccountedCount || 0);
  const entry = {
    envelopeSha256: sha,
    pass: false,
    reason: coverage.reason || 'UNACCOUNTED_REQUIRED_CLAIMS',
    requiredCount: Number(coverage.requiredCount || 0),
    unaccountedCount,
    parseErrorCount,
    unaccountedIds: Array.isArray(coverage.unaccounted)
      ? coverage.unaccounted.map((u) => u.claimId).slice(0, 20)
      : (Array.isArray(coverage.unaccountedIds) ? coverage.unaccountedIds.slice(0, 20) : []),
    recordedAt: new Date().toISOString(),
  };
  // F02: keep EVERY sealed envelope with unaccounted P0/P1 claims in blocking pendingCouncilCoverages
  // (resolvable via verify-coverage, plus --ack-parse-errors when parse errors coexist).
  // Route only unsealed outputs or parse-error-only (0 unaccounted P0/P1) entries to warnings.
  // Unsealed envelopes are never credited as votes by the tracker, so warnings here cannot
  // be used to pass quorum; blocking them forever would instead deadlock the turn with no
  // verifiable hash to clear.
  if (!sha || (unaccountedCount === 0 && parseErrorCount > 0)) {
    if (!Array.isArray(state.unsealedCouncilCoverageWarnings)) state.unsealedCouncilCoverageWarnings = [];
    state.unsealedCouncilCoverageWarnings = [
      ...state.unsealedCouncilCoverageWarnings,
      { ...entry, key: sha || `unsealed:${String(fallbackKey || 'unknown')}` },
    ].slice(-20);
    return true;
  }
  if (parseErrorCount > 0) {
    if (!Array.isArray(state.unsealedCouncilCoverageWarnings)) state.unsealedCouncilCoverageWarnings = [];
    state.unsealedCouncilCoverageWarnings = [
      ...state.unsealedCouncilCoverageWarnings,
      { ...entry, key: sha },
    ].slice(-20);
  }
  state.pendingCouncilCoverages[sha] = entry;
  state.pendingCouncilCoverage = Object.values(state.pendingCouncilCoverages)[0] || null;
  return true;
}

export function clearPendingCouncilCoverage(state, envelopeSha256 = '') {
  if (!state || typeof state !== 'object') return false;
  const sha = typeof envelopeSha256 === 'string' && /^[a-f0-9]{64}$/i.test(envelopeSha256.trim())
    ? envelopeSha256.trim().toLowerCase()
    : '';
  // Fail-closed: never clear pending coverage with an empty or non-64-hex hash.
  if (!sha) return false;
  let cleared = false;
  if (state.pendingCouncilCoverages && typeof state.pendingCouncilCoverages === 'object' && !Array.isArray(state.pendingCouncilCoverages)) {
    if (Object.hasOwn(state.pendingCouncilCoverages, sha)) {
      delete state.pendingCouncilCoverages[sha];
      cleared = true;
    }
    state.pendingCouncilCoverage = Object.values(state.pendingCouncilCoverages)[0] || null;
  } else if (state.pendingCouncilCoverage && String(state.pendingCouncilCoverage.envelopeSha256 || '').toLowerCase() === sha) {
    state.pendingCouncilCoverage = null;
    cleared = true;
  }
  return cleared;
}


function minimaxStructuredVerdict(output) {
  const raw = String(output || '').trim();
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { return ''; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  if (parsed.output && typeof parsed.output === 'object' && !Array.isArray(parsed.output)) parsed = parsed.output;
  if (parsed.type === 'review.result') {
    const normalized = normalizeMinimaxReview(raw);
    const matches = [...normalized.matchAll(/^VERDICT:\s*(PASS|REJECT|UNPARSED)\s*$/gm)];
    return matches.length > 0 ? matches[matches.length - 1][1] : 'UNPARSED';
  }
  // Symmetric council requests the shared structured council schema. Accept only that exact
  // structured shape (never prose): APPROVE is a vote, BLOCK a veto, CONCERN stays uncreditable.
  const councilVerdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toUpperCase() : '';
  if (
    ['APPROVE', 'CONCERN', 'BLOCK'].includes(councilVerdict) &&
    Array.isArray(parsed.horizon_risks) &&
    Array.isArray(parsed.claims) &&
    Array.isArray(parsed.assumptions)
  ) {
    return councilVerdict === 'APPROVE' ? 'PASS' : councilVerdict === 'BLOCK' ? 'REJECT' : '';
  }
  return '';
}

export function evaluateCouncilOutput(councilMeta, output, policy) {
  let results;
  let verdictText = String(output || '').trim();
  let blocked = false;
  let failed = false;
  let synthesisCoverage = null;
  let envelopeSha256 = '';
  if (!verdictText) return { ok: false, blocked: false, audits: [], reason: 'no-identifiable-output', synthesisCoverage, envelopeSha256 };
  if (verdictText.startsWith('{')) {
    let envelope;
    try { envelope = JSON.parse(verdictText); } catch { return { ok: false, blocked: false, audits: [], reason: 'unparseable-output', synthesisCoverage, envelopeSha256 }; }
    failed =
      Boolean(envelope.error) ||
      envelope.mode === 'STRATUM_0_ONLY' ||
      envelope.status === 'STRATUM_0_ONLY' ||
      (typeof envelope.status === 'string' && envelope.status !== 'ok');
    if (Array.isArray(envelope.results)) {
      results = envelope.results;
      const seal = verifySymmetricEnvelope(envelope);
      envelopeSha256 = seal.ok ? String(envelope.envelopeSha256 || '') : '';
      // Parity with the synchronous tracker path: an unsealed/tampered envelope cannot
      // credit votes; keep coverage telemetry so the unusable council remains visible.
      if (!seal.ok) failed = true;
      // Evaluate M-SYNTH-01 even when another member failed (mixed partial council).
      synthesisCoverage = evaluateSynthesisCoverage(envelope, envelope.dispositions || {});
      // A member that cannot answer the request is not a failure of the council: the votes the
      // other members produced must survive.
      failed ||= results.some(r => !r || (r.error && r.status !== 'unsupported') || r.status === 'failed');
      blocked = envelope.deviationMatrix?.verdictCounts?.BLOCK > 0;
      verdictText = [envelope.verdict, ...results.map(r => JSON.stringify(r?.output ?? r?.verdict))].join('\n');
    }
  }
  // Only the structured envelope decides: a failed/Stratum-0 council envelope is never a veto or a vote.
  if (failed) {
    return { ok: false, blocked: false, audits: [], reason: 'council-failed', synthesisCoverage, envelopeSha256 };
  }
  blocked ||= /\b(?:BLOCK|REJECT|FAIL|REQUEST_CHANGES)\b/i.test(verdictText);
  if (!blocked && Array.isArray(results)) {
    for (const r of results) {
      if (r && r.adapter === 'minimax' && r.status === 'ok' && minimaxStructuredVerdict(r.output) === 'REJECT') {
        blocked = true;
        break;
      }
    }
  }
  if (blocked) return { ok: true, blocked: true, audits: [], synthesisCoverage, envelopeSha256 };
  const requested = Array.isArray(councilMeta?.requestedMembers)
    ? councilMeta.requestedMembers
    : (policy.council?.defaultMembers || policy.verifiers);
  const audits = [];
  const proTierRe = /^(?:auto:)?(?:standard|frontier)$/i;
  for (const provider of policy.verifiers) {
    if (!requested.includes(provider)) continue;
    const matching = results?.filter(r => r.adapter === provider);
    if (matching?.length !== 1 || matching[0].status !== 'ok') continue;
    const result = matching[0];
    const memberOut = [result.verdict, result.output].filter(v => v !== undefined && v !== null && String(v).trim()).map(String).join('\n');
    if (!memberOut) continue;
    const requestedTier = councilMeta?.tierOverride ?? policy.council?.memberTiers?.[provider]
      ?? (provider === 'dsh' ? 'reflex' : 'standard');
    const actualRawTier = String(result.tier ?? requestedTier ?? 'standard').trim().toLowerCase().replace(/^auto:/, '');
    const rawTier = councilMeta?.forceReflex || /reflex|flash/i.test(String(result.model || '')) ? 'reflex' : actualRawTier;
    const tier = proTierRe.test(requestedTier) && proTierRe.test(result.tier ?? requestedTier) &&
      !/reflex|flash/i.test(String(result.model || '')) ? 'pro' : 'reflex';
    const effectiveTier = councilMeta?.forceReflex ? 'reflex' : tier;
    if (provider === 'minimax') {
      const miniVerdict = minimaxStructuredVerdict(result.output);
      if (!miniVerdict) {
        audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family, uncreditableReason: 'minimax-requires-review-result' });
        continue;
      }
      if (miniVerdict === 'PASS') {
        audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family });
      } else {
        audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family, uncreditableReason: 'no-explicit-verdict' });
      }
      continue;
    }
    if (!memberExplicitlyApproves(memberOut)) {
      // The member produced no approval the council itself recognises: it is neither a vote nor a
      // failure, and it stays visible in telemetry.
      audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family, uncreditableReason: 'no-explicit-verdict' });
      continue;
    }
    audits.push({ provider, tier: effectiveTier, rawTier, detail: 'council --symmetric', family: result.family });
  }
  return { ok: true, blocked: false, audits, synthesisCoverage, envelopeSha256 };
}

export function applyAuditOutcome(state, policy, audit, outputInfo, ctx) {
  const { hasError = false, stepIdx = 0, snap = null, prevProMut = Number(state.lastProMutationStep || 0), prevProAudit = Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0)) } = ctx || {};
  if (!audit || !audit.provider || Object.hasOwn(Object.prototype, audit.provider)) return;
  if (!state.byProvider) {
    state.byProvider = {
      dsh: defaultProviderState(),
      codex: defaultProviderState(),
      'mistral-vibe': defaultProviderState(),
      minimax: defaultProviderState(),
    };
  }
  // Every exit records the decision it took, so telemetry can tell the classes apart without
  // re-deriving them from the audit text.
  const noteDecision = (decision, reason = '') => {
    state.lastAuditDecision = decision;
    state.lastAuditDecisionReason = String(reason || '');
  };
  // The minimax family's verdict channel is the structured review.result its adapter renders. A direct
  // mcode exec review call reaches the ledger with its raw output, so the same normaliser decides here:
  // prose can neither become a vote nor a veto. A Core envelope keeps its own channel, because the
  // adapter that produced it already normalised the review.
  const rawOut = String(outputInfo?.text || '');
  const minimaxChannel =
    !audit.isBrainAudit &&
    (/^(?:minimax|mcode)$/i.test(String(audit.provider || '')) ||
      String(policy?.families?.[audit.provider] || '').toLowerCase() === 'minimax');
  const trimmedOut = (minimaxChannel ? normalizeMinimaxReview(rawOut) : rawOut).trim();
  let parsedJsonAudit = null;
  if (trimmedOut.startsWith('{')) {
    try {
      parsedJsonAudit = JSON.parse(trimmedOut);
    } catch {}
  }

  // P2: telemetry must tell a run_code (PTC) audit apart from a direct bash audit. The origin is
  // counted before every early return, so a decision that never reaches a vote is still one audit.
  const auditOrigin = ctx?.origin === 'run_code' ? 'run_code' : 'direct';
  state.lastAuditOrigin = auditOrigin;
  if (!state.metrics) state.metrics = { ...defaultState().metrics };
  if (auditOrigin === 'run_code') {
    state.metrics.runCodeAudits = (state.metrics.runCodeAudits || 0) + 1;
  } else {
    state.metrics.directAudits = (state.metrics.directAudits || 0) + 1;
  }

  // The fields of a Core envelope are the only channel for identity, scope, provenance and
  // transport state. Record malformed data now. A confirmed transport failure
  // still counts, but a malformed response cannot deliver a vote or veto.
  const envelope = audit.isBrainAudit && parsedJsonAudit && typeof parsedJsonAudit === 'object' && !Array.isArray(parsedJsonAudit)
    ? parsedJsonAudit
    : null;
  const auditFinishedRaw = ctx?.finishedAt || audit?.finished_at || envelope?.finished_at || '';
  const auditFinishedMs = Date.parse(String(auditFinishedRaw || ''));
  const auditFinishedAt = new Date(Number.isFinite(auditFinishedMs) ? auditFinishedMs : Date.now()).toISOString();
  const auditRequestedRaw = ctx?.requestedAt || audit?.requested_at || envelope?.started_at || '';
  const auditRequestedMs = Date.parse(String(auditRequestedRaw || ''));
  const auditRequestedAt = Number.isFinite(auditRequestedMs)
    ? new Date(auditRequestedMs).toISOString()
    : '';
  const auditExpiresAt = new Date(
    (Number.isFinite(auditFinishedMs) ? auditFinishedMs : Date.now()) + RECEIPT_TTL_MS
  ).toISOString();
  let malformed = false;
  if (envelope) {
    const ENVELOPE_FIELD_TYPES = {
      workspace_type: 'string',
      manifest_digest: 'string',
      baseline_path: 'string',
      plain_diff: 'object',
      auditor: 'string',
      selfAudit: 'boolean',
      failover: 'boolean',
      failoverFrom: 'string',
      failoverReason: 'array',
      family: 'string',
      tier: 'string',
      model: 'string',
      status: 'string',
      verdict: 'string',
      finished_at: 'string',
      receiptWritten: 'boolean',
      receiptNonce: 'string',
      receiptSignature: 'string',
      promptOmitted: 'boolean',
      isolation: 'string',
      root: 'string',
      revision: 'string',
      audit: 'string',
    };
    for (const [field, type] of Object.entries(ENVELOPE_FIELD_TYPES)) {
      if (!Object.hasOwn(envelope, field)) continue;
      const val = envelope[field];
      const matchesType = type === 'object'
        ? (val !== null && typeof val === 'object' && !Array.isArray(val))
        : type === 'array'
          ? Array.isArray(val)
          : (typeof val === type);
      if (matchesType) continue;
      state.metrics.unknownEnvelopeShapes = (state.metrics.unknownEnvelopeShapes || 0) + 1;
      state.lastUnknownEnvelopeShape = {
        field,
        value: JSON.stringify(envelope[field]).slice(0, 80),
        stepIdx: Number(ctx?.stepIdx) || 0,
        at: new Date().toISOString(),
      };
      malformed = true;
      break;
    }
  }

  // An audit that names a revision other than the candidate's is out of scope: it can neither vote
  // nor veto, and it must never void a vote another family cast on the candidate.
  const reportedRevision =
    parsedJsonAudit && typeof parsedJsonAudit.revision === 'string' ? parsedJsonAudit.revision.trim() : '';
  if (snap && reportedRevision && reportedRevision !== snap.rev) {
    recordUncreditableAudit(state, audit, { origin: ctx?.origin, reason: 'stale-revision', stepIdx, originCounted: true });
    noteDecision('out-of-scope', 'stale-revision');
    return;
  }
  // The audited root is a field of the envelope too: an audit that names another worktree is out
  // of scope, whatever revision it names.
  const reportedRoot =
    parsedJsonAudit && typeof parsedJsonAudit.root === 'string' ? parsedJsonAudit.root.trim() : '';
  if (snap && reportedRoot && !sameAuditedRoot(reportedRoot, snap.root)) {
    recordUncreditableAudit(state, audit, { origin: ctx?.origin, reason: 'stale-root', stepIdx, originCounted: true });
    noteDecision('out-of-scope', 'stale-root');
    return;
  }

  // A failed call is telemetry for its actual provider. Never attribute it to
  // the requested provider if the envelope names a different one. Unknown
  // names affect the aggregate only and must not create arbitrary state keys.
  const named = Boolean(envelope && Object.hasOwn(envelope, 'auditor'));
  const reported = typeof envelope?.auditor === 'string' ? envelope.auditor.trim() : '';
  const safeName = Boolean(reported) && !Object.hasOwn(Object.prototype, reported);
  const eligible = safeName && Array.isArray(policy?.verifiers) && policy.verifiers.includes(reported);
  const transportFailed = hasError || (typeof envelope?.status === 'string' && envelope.status.trim().toLowerCase() !== 'ok');
  if (transportFailed) {
    const failedProvider = named ? reported : audit.provider;
    const known = safeName && (reported === policy?.primaryBrain || Object.hasOwn(policy?.families || {}, reported));
    if (!named || eligible || known) {
      const failedState = state.byProvider[failedProvider] ||= defaultProviderState();
      failedState.failedCount = (failedState.failedCount || 0) + 1;
      if (failedProvider === 'dsh') state.dshFailedCount = failedState.failedCount;
    }
    state.secondBrainFailedCount = (state.secondBrainFailedCount || 0) + 1;
    noteDecision('failure', hasError ? 'transport-error' : 'envelope-status');
    return;
  }

  if (malformed) {
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin, reason: 'malformed-envelope', stepIdx, originCounted: true,
    });
    return;
  }

  // Legacy responses may omit the auditor. A named but ineligible auditor
  // cannot borrow the requested provider's authority.
  if (named && !eligible) {
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin, reason: 'ineligible-auditor', stepIdx, originCounted: true,
    });
    return;
  }

  // The Core already decided this verdict is not an independent verifier (the auditor family is
  // the executor family, or the family that owns the checkpoint): never credit it and never count
  // it as an auditor failure.
  if (envelope && envelope.selfAudit === true) {
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin,
      reason: 'self-audit',
      stepIdx: ctx?.stepIdx,
      originCounted: true,
    });
    return;
  }

  // Provenance is a field of the envelope: the auditor, the family and the tier that really ran.
  // An envelope that names another auditor than the one that was queued is attributed to the
  // auditor it names, at the tier it declares, so a failover can neither fabricate a 2/2
  // independent quorum nor inherit the tier of the command that was queued. An envelope that names
  // another auditor without declaring the tier it ran at is not credited at all. The tier and the
  // family the envelope declares decide for the auditor it names as well: a declared reflex tier
  // can never inherit the pro tier of the command that was queued, and two envelopes that declare
  // the same family can never satisfy a two-family quorum.
  let effectiveFamily = String(audit?.family || policy?.families?.[audit.provider] || '').trim().toLowerCase();
  if (envelope) {
    const reported = typeof envelope.auditor === 'string' ? envelope.auditor.trim() : '';
    const namesOther = Boolean(
      reported &&
      reported !== audit.provider &&
      !Object.hasOwn(Object.prototype, reported) &&
      Array.isArray(policy?.verifiers) &&
      policy.verifiers.includes(reported),
    );
    const envelopeTier = typeof envelope.tier === 'string' ? envelope.tier.trim() : '';
    const envelopeModel = typeof envelope.model === 'string' ? envelope.model.trim() : '';
    const tierKnown = /^(?:auto:)?(?:reflex|standard|frontier)$/i.test(envelopeTier);
    const declaredTier = !tierKnown
      ? ''
      : (/^(?:auto:)?(?:standard|frontier)$/i.test(envelopeTier) && !/reflex|flash/i.test(envelopeModel) ? 'pro' : 'reflex');
    if (namesOther && !declaredTier) {
      recordUncreditableAudit(state, { ...audit, provider: reported }, {
        origin: ctx?.origin,
        reason: 'failover-provenance-unknown',
        stepIdx: ctx?.stepIdx,
        originCounted: true,
      });
      noteDecision('uncreditable', 'failover-provenance-unknown');
      return;
    }
    if (namesOther) audit = { ...audit, provider: reported };
    if (declaredTier) audit = { ...audit, tier: declaredTier };
    const declaredFamily = typeof envelope.family === 'string' ? envelope.family.trim().toLowerCase() : '';
    effectiveFamily = declaredFamily || String(policy?.families?.[audit.provider] || '').trim().toLowerCase();
  }

  const pState = state.byProvider[audit.provider] || defaultProviderState();
  state.byProvider[audit.provider] = pState;

  const auditTextForVerdict =
    parsedJsonAudit && typeof parsedJsonAudit.audit === 'string' ? parsedJsonAudit.audit.trim() : trimmedOut;
  const jsonRawVerdict =
    parsedJsonAudit && typeof parsedJsonAudit.verdict === 'string' ? parsedJsonAudit.verdict.trim().toUpperCase() : '';
  const jsonBlockingVerdict = /^(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES|CHANGES_REQUESTED|NEEDS_CHANGES|NEED_CHANGES)$/.test(jsonRawVerdict);
  const jsonRefusalVerdict = /^(?:NO\s+EVALUADO|UNPARSED|SKIPPED|INCOMPLETE|UNKNOWN|ERROR|N\/A|CONCERN)$/.test(jsonRawVerdict);
  const jsonPositiveVerdict =
    Boolean(jsonRawVerdict) && /^(?:PASS|APPROVE|APPROVED|OK)$/.test(jsonRawVerdict);
  // When the Core envelope carries a verdict field, that field is the only verdict channel: a
  // second parser over the same prose is what lets the ledger and the tracker disagree.
  const verdictFieldAuthoritative = Boolean(
    audit.isBrainAudit && parsedJsonAudit && Object.hasOwn(parsedJsonAudit, 'verdict'),
  );
  const jsonVerdictKnown = jsonBlockingVerdict || jsonRefusalVerdict || jsonPositiveVerdict;
  if (verdictFieldAuthoritative && !jsonVerdictKnown) {
    // A shape the table does not know is telemetry, never a vote and never a veto.
    if (!state.metrics) state.metrics = { ...defaultState().metrics };
    state.metrics.unknownEnvelopeShapes = (state.metrics.unknownEnvelopeShapes || 0) + 1;
    state.lastUnknownEnvelopeShape = {
      field: 'verdict',
      value: String(parsedJsonAudit.verdict ?? '').slice(0, 80),
      stepIdx: Number(ctx?.stepIdx) || 0,
      at: new Date().toISOString(),
    };
  }
  const proseVerdictAllowed = !verdictFieldAuthoritative;
  // A veto must come from the output of the auditor, never from the state of the transport: a
  // failed call is a provider failure and it never voids a vote.
  const hasBlockingVerdict = !hasError && (Boolean(audit.blocked) ||
    jsonBlockingVerdict ||
    (proseVerdictAllowed &&
      /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)\b/i.test(auditTextForVerdict)));
  const hasRefusalVerdict =
    jsonRefusalVerdict ||
    (verdictFieldAuthoritative && !jsonVerdictKnown) ||
    (proseVerdictAllowed &&
      /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})VERDICT:\s*(?:NO\s+EVALUADO|UNPARSED|SKIPPED|INCOMPLETE|UNKNOWN|ERROR|N\/A|CONCERN)\b/i.test(auditTextForVerdict));
  const isStructuredCouncilVote = audit.detail === 'council --symmetric';
  const requiresExplicitVerdictLine =
    /^(?:minimax|mcode)$/i.test(String(audit.provider || '')) ||
    String(policy?.families?.[audit.provider] || '').toLowerCase() === 'minimax';
  const explicitPositiveVerdict = proseVerdictAllowed && EXPLICIT_POSITIVE_VERDICT_RE.test(auditTextForVerdict);
  const barePositiveVerdict =
    proseVerdictAllowed &&
    /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})(?:PASS|APPROVE|APPROVED)\b\s*$/i.test(auditTextForVerdict);
  const hasPositiveVerdict =
    isStructuredCouncilVote ||
    jsonPositiveVerdict ||
    explicitPositiveVerdict ||
    (!requiresExplicitVerdictLine && barePositiveVerdict);
  const hasMissingOutput = !isStructuredCouncilVote && !outputInfo?.provided;
  const hasUnparsedOutput =
    Boolean(outputInfo?.provided) && !isStructuredCouncilVote && (hasRefusalVerdict || !hasPositiveVerdict);
  // A field verdict is the only verdict channel of a Core envelope: an empty audit text can never
  // turn a verdict the envelope declares into a transport failure.
  const verdictFieldDecides = verdictFieldAuthoritative && jsonVerdictKnown;
  const unknownAuthoritativeVerdict = verdictFieldAuthoritative && !jsonVerdictKnown;
  const hasExplicitEmptyOutput = !verdictFieldDecides && !unknownAuthoritativeVerdict && (
    (Boolean(outputInfo?.provided) && trimmedOut.length === 0) ||
    (parsedJsonAudit !== null && typeof parsedJsonAudit.audit === 'string' && parsedJsonAudit.audit.trim().length === 0));

  // An uncreditable refusal (an inconclusive or unstructured review) is not a provider failure: the
  // family answered and produced no vote. Counting it would punish a family for a refusal and skew
  // the reliability priors, so it stays visible as uncreditable instead.
  const isUncreditableRefusal =
    hasUnparsedOutput && !hasError && !hasBlockingVerdict && !hasExplicitEmptyOutput && !hasMissingOutput;
  if (isUncreditableRefusal) {
    recordUncreditableAudit(state, audit, { origin: ctx?.origin, reason: 'unparsed-output', stepIdx, originCounted: true });
    noteDecision('uncreditable', 'unparsed-output');
    return;
  }

  if (hasError || hasBlockingVerdict || hasExplicitEmptyOutput || hasMissingOutput || hasUnparsedOutput) {
    if (hasBlockingVerdict) {
      pState.failedCount = 0;
      state.secondBrainFailedCount = 0;
      if (audit.provider === 'dsh') state.dshFailedCount = 0;
    } else {
      pState.failedCount = (pState.failedCount || 0) + 1;
      state.secondBrainFailedCount = (state.secondBrainFailedCount || 0) + 1;
      if (audit.provider === 'dsh') {
        state.dshFailedCount = pState.failedCount;
      }
    }
    if (hasBlockingVerdict) {
      state.lastFixIncidentStep = Math.max(Number(state.lastFixIncidentStep || 0), stepIdx);
      state.lastFixIncidentSummary = `audit REJECT/BLOCK (${audit.provider}, step ${stepIdx})`;
    }
    const isStaleOutOfOrderFailure =
      stepIdx > 0 && stepIdx < Number(state.lastSecondBrainProStep || 0);
    // A veto is scoped by the revision it names: a late veto of the candidate still voids the votes
    // cast on it, whatever order the results arrive in. Only an audit whose target could not be
    // resolved keeps the out-of-order guard, because it cannot be scoped.
    const scopedVeto = Boolean(snap && snap.rev);
    if (hasBlockingVerdict && (scopedVeto || !isStaleOutOfOrderFailure)) {
      // Only an explicit veto voids a vote, and it voids the votes cast on the revision it rejected:
      // a vote another family cast on a different revision is about different content and survives.
      // An audit whose target could not be resolved cannot be scoped, so it keeps the fail-closed reset.
      if (snap && snap.rev) {
        if (sameAuditedRoot(state.lastProAuditRoot, snap.root) && state.lastProAuditRevision === snap.rev) {
          state.lastProAuditRevision = '';
          state.lastSecondBrainProStep = 0;
        }
        for (const [id, ps] of Object.entries(state.byProvider || {})) {
          if (!ps || typeof ps !== 'object') continue;
          const matchesPro = sameAuditedRoot(ps.lastProAuditRoot, snap.root) && ps.lastProAuditRevision === snap.rev;
          const matchesOtherProRev = sameAuditedRoot(ps.lastProAuditRoot, snap.root) && Boolean(ps.lastProAuditRevision) && ps.lastProAuditRevision !== snap.rev;
          const matchesRoot = sameAuditedRoot(ps.lastRoot, snap.root);
          const matchesLastVote = matchesRoot && (ps.lastRevision ? ps.lastRevision === snap.rev : !matchesOtherProRev);
          if (matchesPro) {
            ps.lastProStep = 0;
            // The legacy mirrors are restored into byProvider.dsh on read, so both must be voided with the vote.
            if (id === 'dsh') {
              state.lastDshProStep = 0;
            }
          }
            if (matchesLastVote) {
              ps.lastStep = 0;
              if (id === 'dsh') state.lastDshStep = 0;
            }
          }
          // F01/F02 (I11): A scoped veto invalidates only receipts for that exact candidate revision.
          if (Array.isArray(state.auditReceipts)) {
            state.auditReceipts = state.auditReceipts.filter((r) => {
              if (!r || typeof r !== 'object') return false;
              const sameCandidate = sameAuditedRoot(r.workspace_id, snap.root) && r.evidence_digest === snap.rev;
              const samePromptOb =
                state.auditObligation?.source === 'prompt' &&
                (!state.auditObligation.workspace_root || sameAuditedRoot(state.auditObligation.workspace_root, snap.root)) &&
                (!state.auditObligation.workspace_revision || state.auditObligation.workspace_revision === snap.rev) &&
                r.obligation_id &&
                r.obligation_id === state.auditObligation.obligation_id;
              return !sameCandidate && !samePromptOb;
            });
          }
          // Persist the veto so delayed PASS results for the same revision can never restore quorum.
          if (!Array.isArray(state.auditVetoes)) state.auditVetoes = [];
          const stepVeto = {
            workspace_id: String(snap.root || ''),
            evidence_digest: String(snap.rev || ''),
            audit_id: `blocking-${audit.provider || 'audit'}-${stepIdx}`,
            adapter: String(audit.provider || ''),
            family: String(effectiveFamily || '').toLowerCase(),
            verdict: 'REJECT',
            step_idx: stepIdx,
            created_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + AUDIT_VETO_TTL_MS).toISOString(),
          };
          const existingStepVeto = state.auditVetoes.find(
            (v) => sameAuditedRoot(v.workspace_id, stepVeto.workspace_id) && String(v.evidence_digest || '') === stepVeto.evidence_digest
          );
          const existingStep = existingStepVeto && Number.isFinite(Number(existingStepVeto.step_idx))
            ? Number(existingStepVeto.step_idx)
            : -1;
          if (existingStep <= Number(stepIdx || 0)) {
            state.auditVetoes = [
              ...state.auditVetoes.filter(
                (v) => !(sameAuditedRoot(v.workspace_id, stepVeto.workspace_id) && String(v.evidence_digest || '') === stepVeto.evidence_digest)
              ),
              stepVeto,
            ];
          }
          if (Array.isArray(state.revisionContinuity)) {
            state.revisionContinuity = state.revisionContinuity.filter((entry) => {
              if (!entry || typeof entry !== 'object') return false;
              if (!sameAuditedRoot(entry.workspace_id, snap.root)) return true;
              const from = String(entry.from_revision || '');
              const to = String(entry.to_revision || '');
              return from !== String(snap.rev || '') && to !== String(snap.rev || '');
            });
          }
        } else {
          state.lastProAuditRevision = '';
          state.lastSecondBrainProStep = 0;
          state.lastSecondBrainStep = 0;
          state.lastDshProStep = 0;
          state.lastDshStep = 0;
          state.auditReceipts = [];
          for (const ps of Object.values(state.byProvider || {})) {
            if (ps && typeof ps === 'object') {
              ps.lastProStep = 0;
              ps.lastStep = 0;
            }
          }
        }
      recordAuditRound(state, { verdict: 'veto', revision: snap?.rev || '' });
    }
    noteDecision(hasBlockingVerdict ? 'veto' : 'failure', hasBlockingVerdict ? 'blocking-verdict' : 'transport-or-missing-output');
    return;
  }

  if (!snap || !policy.verifiers.includes(audit.provider)) {
    noteDecision('ignored', 'no-snapshot-or-not-a-verifier');
    return;
  }
  if (ctx?.denyPositiveCredit) {
    // F01: veto/transport-failure paths above ran normally; block only positive quorum credit.
    recordUncreditableAudit(state, audit, {
      origin: ctx?.origin,
      reason: String(ctx.denyPositiveCreditReason || 'fanout-cap-exceeded'),
      stepIdx,
      originCounted: true,
    });
    return;
  }
  if (snap.rev && Array.isArray(state.auditVetoes)) {
    const matchingVetoes = state.auditVetoes.filter(
      (v) => isVetoActive(v) && sameAuditedRoot(v.workspace_id, snap.root) && String(v.evidence_digest || '') === String(snap.rev)
    );
    if (matchingVetoes.length > 0) {
      // Delayed PASS results older than the veto step stay blocked; a fresh audit after the
      // veto (higher step index) supersedes it and may restore quorum on the same revision.
      const transcriptFinished = Date.parse(String(ctx?.finishedAt || audit?.finished_at || envelope?.finished_at || ''));
      const transcriptStarted = Date.parse(
        String(ctx?.requestedAt || audit?.requested_at || envelope?.started_at || '')
      );
      const superseded = matchingVetoes.filter((v) => {
        const vetoFinished = Date.parse(String(v.finished_at || ''));
        const barrierTs = Date.parse(String(v.barrier_finished_at || v.finished_at || ''));
        const hasVetoTime = Number.isFinite(transcriptFinished) && Number.isFinite(vetoFinished);
        const hasBarrierTime = Number.isFinite(transcriptFinished) && Number.isFinite(barrierTs);
        if (v.superseded) {
          if (Number.isFinite(Number(v.barrier_step))) {
            if (Number.isFinite(transcriptStarted)) {
              if (!Number.isFinite(barrierTs) || transcriptStarted <= barrierTs) return false;
            }
            if (hasBarrierTime) return transcriptFinished > barrierTs && stepIdx > Number(v.barrier_step);
            return stepIdx > Number(v.barrier_step);
          }
          if (hasBarrierTime) {
            return Number.isFinite(transcriptStarted)
              ? transcriptStarted > barrierTs && transcriptFinished > barrierTs
              : transcriptFinished > barrierTs;
          }
          const maxRecorded = Math.max(
            Number(state.lastSecondBrainProStep || 0),
            Number(state.lastProAuditStep || 0),
            ...Object.values(state.byProvider || {}).map((p) => Number(p?.lastProStep || 0))
          );
          return stepIdx > maxRecorded && stepIdx > 0;
        }
        if (v.step_idx !== undefined && v.step_idx !== null && Number.isFinite(Number(v.step_idx))) {
          const stepNewer = stepIdx > Number(v.step_idx);
          if (Number.isFinite(transcriptStarted)) {
            if (!Number.isFinite(vetoFinished) || transcriptStarted <= vetoFinished) return false;
          }
          if (hasVetoTime) return transcriptFinished > vetoFinished && stepNewer;
          return stepNewer;
        }
        if (hasVetoTime) {
          return Number.isFinite(transcriptStarted)
            ? transcriptStarted > vetoFinished && transcriptFinished > vetoFinished
            : transcriptFinished > vetoFinished;
        }
        const maxRecorded = Math.max(
          Number(state.lastSecondBrainProStep || 0),
          Number(state.lastProAuditStep || 0),
          ...Object.values(state.byProvider || {}).map((p) => Number(p?.lastProStep || 0))
        );
        return stepIdx > maxRecorded && stepIdx > 0;
      });
      if (superseded.length > 0) {
        for (const v of superseded) {
          v.superseded = true;
          if (v.step_idx !== undefined && v.step_idx !== null && Number.isFinite(Number(v.step_idx))) {
            if (!Number.isFinite(Number(v.barrier_step))) v.barrier_step = Number(v.step_idx);
          }
          if (!v.barrier_finished_at) {
            v.barrier_finished_at = String(v.finished_at || '');
          }
        }
        if (Array.isArray(state.recentAuditIds)) {
          const supersededIds = new Set(superseded.map((v) => String(v.audit_id || '')).filter(Boolean));
          state.recentAuditIds = state.recentAuditIds.filter((id) => !supersededIds.has(id));
        }
      }
      if (matchingVetoes.some((v) => !superseded.includes(v))) {
        noteDecision('ignored', 'vetoed-revision');
        return;
      }
    }
  }
  recordAuditRound(state, { verdict: 'vote', revision: snap?.rev || '' });
  noteDecision('vote', '');
  // Pillar A+D bridge: record a digest-bound receipt when a verified cross-family vote is credited
  // by brain audit / council so following the Stop Gate's recommended commands satisfies auditObligation.
  if (effectiveFamily && snap?.root && snap?.rev) {
    if (!Array.isArray(state.auditReceipts)) state.auditReceipts = [];
    const envTierRaw = typeof envelope?.tier === 'string' ? envelope.tier.trim().toLowerCase().replace(/^auto:/, '') : '';
    const rawAuditTier = typeof audit.rawTier === 'string' ? audit.rawTier.trim().toLowerCase().replace(/^auto:/, '') : '';
    const rawAuditStratum = typeof audit.stratum === 'string' ? audit.stratum.trim().toLowerCase().replace(/^auto:/, '') : '';
    // F05 (I16): If effective classification downgraded this audit to reflex (e.g. flash model), never elevate receipt to frontier.
    const receiptTier =
      audit.tier === 'reflex'
        ? 'reflex'
        : envTierRaw === 'frontier' || envTierRaw === 'standard' || envTierRaw === 'reflex'
          ? envTierRaw
          : rawAuditTier === 'frontier' || rawAuditTier === 'standard' || rawAuditTier === 'reflex'
            ? rawAuditTier
            : rawAuditStratum === 'frontier' || rawAuditStratum === 'standard' || rawAuditStratum === 'reflex'
              ? rawAuditStratum
              : (audit.tier === 'pro' ? 'frontier' : 'reflex');
    const activeOb = state.auditObligation;
    // F01/F05 (I5/I11/I17): Only bind to a prompt obligation when BOTH workspace_root AND workspace_revision match.
    const matchesPromptRoot = Boolean(
      activeOb &&
      activeOb.source === 'prompt' &&
      Number(state.lastMutationStep || 0) === 0 &&
      (!activeOb.workspace_root || sameAuditedRoot(snap.root, activeOb.workspace_root)) &&
      (!activeOb.workspace_revision || activeOb.workspace_revision === snap.rev),
    );
    const receiptDigest = matchesPromptRoot ? String(activeOb.evidence_digest || snap.rev) : String(snap.rev);
    const syntheticId = `vote-${audit.provider}-${stepIdx}-${receiptDigest.slice(0, 12)}`;
    const voteReceipt = {
      audit_id: syntheticId,
      obligation_id: matchesPromptRoot ? (activeOb?.obligation_id || '') : '',
      workspace_id: snap.root,
      evidence_digest: receiptDigest,
      tier: receiptTier,
      adapter: audit.provider,
      family: effectiveFamily,
      verdict: 'PASS',
      step_idx: stepIdx,
      // A synchronous brain audit may not expose started_at; applyAuditOutcome just used its
      // finished_at (after the veto) as the supersession boundary, so record that effective
      // request timestamp here as well. Reconcile's receiptStartedAfter requires a finite
      // requested_at for step-indexed receipts and would otherwise drop this valid PASS.
      requested_at: auditRequestedAt || auditFinishedAt,
      finished_at: auditFinishedAt,
      expires_at: auditExpiresAt,
    };
    const prevIdx = state.auditReceipts.findIndex((r) => r && r.audit_id === syntheticId);
    if (prevIdx >= 0) state.auditReceipts[prevIdx] = voteReceipt;
    else state.auditReceipts = [...state.auditReceipts, voteReceipt];
  }
  pState.failedCount = 0;
  state.secondBrainFailedCount = 0;
  // Never overwrite a newer audit root/revision with an older out-of-order completion.
  if (stepIdx >= Number(pState.lastStep || 0)) {
    pState.lastRoot = snap.root;
    pState.lastRevision = snap.rev;
    pState.lastFamily = effectiveFamily;
    pState.lastStep = stepIdx;
    pState.lastTier = audit.tier;
    pState.lastDetail = audit.detail;
  }

  if (stepIdx >= Number(state.lastSecondBrainStep || 0)) {
    state.lastSecondBrainStep = stepIdx;
    state.lastSecondBrainProvider = audit.provider;
    state.lastSecondBrainTier = audit.tier;
    state.lastSecondBrainDetail = audit.detail;
  }

  if (audit.provider === 'dsh') {
    state.lastDshStep = Math.max(Number(state.lastDshStep || 0), stepIdx);
    state.dshFailedCount = 0;
    state.lastDshOverlay = audit.overlay || '';
    state.metrics.dshAudits = (state.metrics.dshAudits || 0) + 1;
  } else if (audit.provider === 'codex') {
    state.metrics.codexAudits = (state.metrics.codexAudits || 0) + 1;
  } else if (audit.provider === 'mistral-vibe') {
    state.metrics.mistralVibeAudits = (state.metrics.mistralVibeAudits || 0) + 1;
  } else if (audit.provider === 'glm-vibe') {
    state.metrics.glmVibeAudits = (state.metrics.glmVibeAudits || 0) + 1;
  } else if (audit.provider === 'minimax') {
    state.metrics.minimaxAudits = (state.metrics.minimaxAudits || 0) + 1;
  }

  if (audit.tier === 'pro') {
    const auditFamily = effectiveFamily;
    const writerFamily = resolveWriterFamily(policy);
    const verifiedBefore = new Set();
    for (const id of policy.verifiers) {
      const vote = state.byProvider?.[id];
      if (!vote) continue;
      // The family that counts is the one the vote recorded, which is the family the envelope
      // declared when it declared one: two envelopes of the same family are one family.
      const fam = String(vote.family || policy.families[id] || '').trim().toLowerCase();
      if (!fam || fam === writerFamily) continue;
      if (
        sameAuditedRoot(vote.lastProAuditRoot, snap.root) &&
        vote.lastProAuditRevision === snap.rev &&
        vote.family === fam &&
        Number(vote.lastProStep || 0) > prevProMut
      ) {
        verifiedBefore.add(fam);
      }
    }
    const addsRequiredFamily =
      prevProMut > 0 &&
      Boolean(auditFamily && auditFamily !== writerFamily) &&
      !verifiedBefore.has(auditFamily) &&
      verifiedBefore.size < policy.minIndependentVerifiers;
    if (!addsRequiredFamily && prevProMut <= prevProAudit) {
      state.metrics.overprovisionedProAudits += 1;
      state.metrics.overprovisionedStreak = (state.metrics.overprovisionedStreak || 0) + 1;
    } else {
      state.metrics.overprovisionedStreak = 0;
    }
    state.metrics.proAudits += 1;
    if (stepIdx >= Number(pState.lastProStep || 0)) {
      pState.family = effectiveFamily;
      pState.lastProAuditRoot = snap.root;
      pState.lastProAuditRevision = snap.rev;
      pState.lastProStep = stepIdx;
      pState.lastProExpiresAt = auditExpiresAt;
    }
    if (stepIdx >= Number(state.lastSecondBrainProStep || 0)) {
      state.lastSecondBrainProStep = stepIdx;
      if (snap) {
        state.lastProAuditRoot = snap.root;
        state.lastProAuditRevision = snap.rev;
      }
    }
    if (audit.provider === 'dsh') {
      state.lastDshProStep = Math.max(Number(state.lastDshProStep || 0), stepIdx);
    }
  } else {
    state.metrics.flashAudits += 1;
    state.metrics.overprovisionedStreak = 0;
  }
}

// P2: an audit whose output cannot be attributed to the audited command (a PTC/run_code call
// with an aggregated or unidentified result) is neither credited nor counted as an auditor
// failure. Recording it keeps "not creditable" distinguishable from "auditor failed".
export function recordUncreditableAudit(state, audit, ctx = {}) {
  if (!state || typeof state !== 'object' || !audit || typeof audit !== 'object') return;
  const origin = ctx.origin === 'run_code' ? 'run_code' : 'direct';
  if (!state.metrics) state.metrics = { ...defaultState().metrics };
  state.metrics.uncreditableAudits = (state.metrics.uncreditableAudits || 0) + 1;
  // An outcome decided inside applyAuditOutcome was already counted once by origin there: counting it
  // again would report two audits for a single call.
  if (!ctx.originCounted) {
    if (origin === 'run_code') {
      state.metrics.runCodeAudits = (state.metrics.runCodeAudits || 0) + 1;
    } else {
      state.metrics.directAudits = (state.metrics.directAudits || 0) + 1;
    }
    state.lastAuditOrigin = origin;
  }
  state.lastUncreditableAudit = {
    provider: String(audit.provider || ''),
    tier: String(audit.tier || ''),
    detail: String(audit.detail || ''),
    origin,
    reason: String(ctx.reason || ''),
    stepIdx: Number(ctx.stepIdx) || 0,
    at: new Date().toISOString(),
  };
  state.lastAuditDecision = 'uncreditable';
  state.lastAuditDecisionReason = String(ctx.reason || '');
}

function normalizedCouncilKey(entry) {
  if (!entry?.audit?.council) return '';
  const meta = entry.audit.councilMeta || {};
  const members = Array.isArray(meta.requestedMembers)
    ? [...new Set(meta.requestedMembers.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))].sort()
    : [];
  return JSON.stringify({
    members,
    tier: String(entry.audit.tier || '').trim().toLowerCase(),
    tierOverride: String(meta.tierOverride || '').trim().toLowerCase(),
    forceReflex: Boolean(meta.forceReflex),
  });
}

export function enqueuePendingBackgroundAudit(state, entry) {
  if (!Array.isArray(state.pendingBackgroundAudits)) state.pendingBackgroundAudits = [];
  const existing = state.pendingBackgroundAudits.find(e => e && e.taskId === entry.taskId);
  if (existing) {
    // A task id identifies one background task. A second entry for the same task with another audited
    // target or auditor would make the reconciliation apply one task's result to another operation's
    // snapshot, so it is refused and stays visible instead of replacing the first entry.
    // Two councils omit provider/tier: compare canonical councilMeta and fail closed when missing.
    const bothCouncil = Boolean(existing.audit?.council) && Boolean(entry.audit?.council);
    const sameCouncil =
      bothCouncil &&
      Boolean(existing.audit?.councilMeta) &&
      Boolean(entry.audit?.councilMeta) &&
      normalizedCouncilKey(existing) === normalizedCouncilKey(entry);
    const sameSingle =
      !existing.audit?.council &&
      !entry.audit?.council &&
      Boolean(existing.audit?.provider) &&
      Boolean(existing.audit?.tier) &&
      existing.audit?.provider === entry.audit?.provider &&
      existing.audit?.tier === entry.audit?.tier;
    const sameIdentity =
      existing.target?.root === entry.target?.root &&
      existing.target?.rev === entry.target?.rev &&
      (bothCouncil ? sameCouncil : sameSingle);
    if (!sameIdentity) {
      recordUncreditableAudit(state, entry.audit || {}, {
        origin: entry.auditOrigin,
        reason: 'task-id-collision',
        stepIdx: Number(entry.stepIdx || 0),
      });
      // A refused entry is a decision like any other: telemetry must be able to tell it apart
      // without re-deriving it from the audit text.
      state.lastAuditDecision = 'uncreditable';
      state.lastAuditDecisionReason = 'task-id-collision';
      return false;
    }
    return true;
  }
  state.pendingBackgroundAudits = [...state.pendingBackgroundAudits, entry].slice(-MAX_PENDING_BG_AUDITS);
  return true;
}

// The auditor a finished background task names in its own result. A result that names MiniMax is
// this brain's own verdict and is never credited from the reconciliation path.
function auditorNamedInOutput(text, policy) {
  const m = /"auditor"\s*:\s*"([^"]+)"/i.exec(String(text || ''));
  const named = m ? String(m[1]).trim() : '';
  if (!named || Object.hasOwn(Object.prototype, named)) return '';
  if (/^(?:minimax|mcode)$/i.test(named)) return '';
  if (!Array.isArray(policy?.verifiers) || !policy.verifiers.includes(named)) return '';
  return named;
}

export function reconcilePendingBackgroundAudits(convId, state, policy) {
  if (!convId || !Array.isArray(state.pendingBackgroundAudits) || state.pendingBackgroundAudits.length === 0) {
    return false;
  }
  const now = Date.now();
  const remaining = [];
  let changed = false;

  for (const entry of state.pendingBackgroundAudits) {
    if (!entry || typeof entry.taskId !== 'string') {
      changed = true;
      continue;
    }
    const createdMs = Date.parse(entry.createdAt || '');
    if (Number.isFinite(createdMs) && now - createdMs > PENDING_BG_TTL_MS) {
      changed = true;
      continue;
    }
    const res = inspectTranscriptForTask(convId, entry.taskId, entry.logPath, entry.transcriptOffset);
    if (!res.done) {
      remaining.push(entry);
      continue;
    }
    changed = true;
    if (entry.outputAttribution && entry.outputAttribution !== 'attributable') {
      // A banner that could not be attributed may still name its auditor once the task finishes (both
      // on ok votes and on transport failures, F-01). A self-audit is never credited, and an output
      // that names no auditor stays uncreditable.
      const named = String(entry.outputAttributionReason || '') !== 'self-audit'
        ? auditorNamedInOutput(res.outputText, policy)
        : '';
      // The tier and the audited target of the queued entry belong to the command that produced the
      // banner. A result that names a different auditor would inherit both, so it is never credited.
      const queuedProvider = String(entry.audit?.provider || '');
      const namedMismatch = Boolean(named) && Boolean(queuedProvider) && named !== queuedProvider;
      if (named && !namedMismatch) {
        entry.audit = { ...(entry.audit || {}), provider: named, isBrainAudit: true };
      } else {
        // The banner could not be attributed when it was queued: the result must never be credited,
        // but it must stay visible in telemetry.
        const label = entry.audit?.council
          ? { provider: 'council', tier: 'pro', detail: 'council --symmetric' }
          : {
              provider: entry.audit?.provider || 'council',
              tier: entry.audit?.tier || 'pro',
              detail: entry.audit?.detail,
              isBrainAudit: Boolean(entry.audit?.isBrainAudit),
            };
        recordUncreditableAudit(state, label, {
          origin: entry.auditOrigin,
          reason: namedMismatch ? 'unattributable-auditor-mismatch' : String(entry.outputAttributionReason || 'unattributable'),
          stepIdx: Number(entry.stepIdx || 0),
        });
        continue;
      }
    }
    const outInfo = { provided: true, text: res.outputText || '' };
    const snap = entry.target || null;
    const stepIdx = Number(entry.stepIdx || 0);
    const prevProMut = Number(entry.prevProMut ?? state.lastProMutationStep ?? 0);
    const prevProAudit = Number(entry.prevProAudit ?? Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0)));

    if (entry.audit?.council) {
      if (!res.ok) {
        // Still extract M-SYNTH-01 coverage when a background council exits nonzero (e.g. --enforce-coverage).
        if (res.outputText && String(res.outputText).trim()) {
          const failedEval = evaluateCouncilOutput(entry.audit.councilMeta, res.outputText, policy);
          if (failedEval.synthesisCoverage && !failedEval.synthesisCoverage.pass) {
            recordPendingCouncilCoverage(state, failedEval.synthesisCoverage, failedEval.envelopeSha256, `bg:${entry.taskId}`);
          }
        }
        applyAuditOutcome(state, policy, { provider: 'council', tier: 'pro' }, outInfo, {
          hasError: true, stepIdx, snap, prevProMut, prevProAudit, origin: entry.auditOrigin,
          requestedAt: String(entry.createdAt || ''),
        });
      } else {
        const evaluated = evaluateCouncilOutput(entry.audit.councilMeta, res.outputText, policy);
        if (evaluated.synthesisCoverage && !evaluated.synthesisCoverage.pass) {
          recordPendingCouncilCoverage(state, evaluated.synthesisCoverage, evaluated.envelopeSha256, `bg:${entry.taskId}`);
        }
        const councilAudit = { provider: 'council', tier: 'pro', detail: 'council --symmetric' };
        if (evaluated.blocked) {
          applyAuditOutcome(state, policy, { ...councilAudit, blocked: true }, outInfo, {
            hasError: false, stepIdx, snap, prevProMut, prevProAudit, origin: entry.auditOrigin,
            requestedAt: String(entry.createdAt || ''),
          });
        } else if (!evaluated.ok) {
          // An unusable council envelope must stay visible: it is neither a vote nor a failure.
          recordUncreditableAudit(state, councilAudit, {
            origin: entry.auditOrigin, reason: evaluated.reason || 'unusable-council-output', stepIdx,
          });
        } else {
          if (evaluated.audits.length === 0) {
            recordUncreditableAudit(state, councilAudit, {
              origin: entry.auditOrigin, reason: 'no-identifiable-output', stepIdx,
            });
          }
          for (const a of evaluated.audits) {
            if (a.uncreditableReason) {
              recordUncreditableAudit(state, a, {
                origin: entry.auditOrigin, reason: a.uncreditableReason, stepIdx,
              });
              continue;
            }
            applyAuditOutcome(state, policy, a, outInfo, {
              hasError: false,
              stepIdx,
              snap,
              prevProMut,
              prevProAudit,
              origin: entry.auditOrigin,
              requestedAt: String(entry.createdAt || ''),
              denyPositiveCredit: Boolean(entry.denyPositiveCredit),
              denyPositiveCreditReason: String(entry.denyPositiveCreditReason || ''),
            });
          }
        }
      }
      continue;
    }

    const effectiveAudit = { ...entry.audit };
    if (res.ok && effectiveAudit.provider === 'codex') {
      const bannerModel = extractCodexBannerModelFromText(res.outputText);
      if (/luna|reflex|flash/i.test(bannerModel)) {
        effectiveAudit.tier = 'reflex';
      }
    }
    const stratum0Fallback = Boolean(effectiveAudit.isBrainAudit && isStratum0OnlyOutput(res.outputText));
    applyAuditOutcome(state, policy, effectiveAudit, outInfo, {
      hasError: !res.ok || stratum0Fallback,
      stepIdx,
      snap,
      prevProMut,
      prevProAudit,
      origin: entry.auditOrigin,
      requestedAt: String(entry.createdAt || ''),
      denyPositiveCredit: Boolean(entry.denyPositiveCredit),
      denyPositiveCreditReason: String(entry.denyPositiveCreditReason || ''),
    });
  }

  state.pendingBackgroundAudits = remaining;
  return changed;
}

export function reconcileAndReadState(convId, policy) {
  const initial = readStateStrict(convId);
  if (!initial.exists || initial.corrupt) return initial;
  if (!Array.isArray(initial.state.pendingBackgroundAudits) || initial.state.pendingBackgroundAudits.length === 0) {
    return initial;
  }
  const locked = updateStateLocked(convId, (s) => reconcilePendingBackgroundAudits(convId, s, policy));
  return { exists: true, corrupt: false, state: locked.state };
}

function sanitizeAuditId(rawId) {
  const s = String(rawId || '').trim();
  if (!s || /[/\\\0]/.test(s) || s === '.' || s === '..' || !/^[A-Za-z0-9._-]{3,128}$/.test(s)) {
    throw new Error(`Invalid audit_id: ${s}`);
  }
  return s;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
}

/**
 * Pillar D: Persist an async audit request BEFORE launch so background tasks (>10s)
 * cannot be credited by exit-0 or transcript scraping alone.
 */
export function persistAuditRequest(state, {
  audit_id,
  workspace_id,
  evidence_digest,
  tier = 'frontier',
  adapter = '',
  family = '',
  receiptDir = RECEIPTS_DIR,
} = {}) {
  const safeId = sanitizeAuditId(audit_id);
  const req = {
    audit_id: safeId,
    workspace_id: String(workspace_id || '').trim(),
    evidence_digest: String(evidence_digest || '').trim(),
    tier: String(tier || 'frontier').trim().toLowerCase(),
    adapter: String(adapter || '').trim(),
    family: String(family || '').trim().toLowerCase(),
    status: 'in_progress',
    requested_at: new Date().toISOString(),
  };
  if (state && typeof state === 'object') {
    if (!Array.isArray(state.pendingAuditRequests)) state.pendingAuditRequests = [];
    const existing = state.pendingAuditRequests.find((r) => r && r.audit_id === safeId);
    if (existing) {
      const sameReq =
        sameAuditedRoot(existing.workspace_id, req.workspace_id) &&
        existing.evidence_digest === req.evidence_digest &&
        existing.adapter === req.adapter &&
        existing.tier === req.tier;
      if (!sameReq) {
        return { ...existing, refused: true, reason: 'audit-id-collision' };
      }
      return existing;
    }
  }
  if (receiptDir) {
    fs.mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const release = acquireDirLock(path.join(receiptDir, '.receipt-write.lock'), { label: 'RECEIPT_WRITE_LOCK' });
    try {
      // Never remove or shadow a receipt/request that belongs to a different
      // revision/workspace/auditor: audit_id reuse must not erase another pending vote.
      const existingReceiptPath = path.join(receiptDir, `${safeId}.receipt.json`);
      if (fs.existsSync(existingReceiptPath)) {
        try {
          const prev = JSON.parse(fs.readFileSync(existingReceiptPath, 'utf8'));
          const sameReceipt =
            prev &&
            typeof prev === 'object' &&
            sameAuditedRoot(prev.workspace_id, req.workspace_id) &&
            String(prev.evidence_digest || '') === req.evidence_digest &&
            String(prev.adapter || '').trim() === req.adapter &&
            String(prev.family || '').trim().toLowerCase() === req.family;
          if (!sameReceipt) {
            return { ...req, refused: true, reason: 'audit-id-collision' };
          }
        } catch {
          return { ...req, refused: true, reason: 'audit-id-collision' };
        }
      }
      const existingRequestPath = path.join(receiptDir, `${safeId}.request.json`);
      if (fs.existsSync(existingRequestPath)) {
        try {
          const prevReq = JSON.parse(fs.readFileSync(existingRequestPath, 'utf8'));
          const sameRequest =
            prevReq &&
            typeof prevReq === 'object' &&
            sameAuditedRoot(prevReq.workspace_id, req.workspace_id) &&
            String(prevReq.evidence_digest || '') === req.evidence_digest &&
            String(prevReq.adapter || '').trim() === req.adapter &&
            String(prevReq.family || '').trim().toLowerCase() === req.family &&
            String(prevReq.tier || '').trim().toLowerCase() === req.tier;
          if (!sameRequest) {
            return { ...req, refused: true, reason: 'audit-id-collision' };
          }
        } catch {
          return { ...req, refused: true, reason: 'audit-id-collision' };
        }
      }
      if (
        state &&
        typeof state === 'object' &&
        Array.isArray(state.pendingAuditRequests) &&
        state.pendingAuditRequests.length >= MAX_PENDING_AUDIT_REQUESTS
      ) {
        return { ...req, refused: true, reason: 'pending-audit-limit' };
      }
      if (state && typeof state === 'object') {
        state.pendingAuditRequests = [...state.pendingAuditRequests, req];
      }
      writeJsonAtomic(existingRequestPath, req);
      return req;
    } finally {
      release();
    }
  }
  if (state && typeof state === 'object') {
    if (Array.isArray(state.pendingAuditRequests) && state.pendingAuditRequests.length >= MAX_PENDING_AUDIT_REQUESTS) {
      return { ...req, refused: true, reason: 'pending-audit-limit' };
    }
    state.pendingAuditRequests = [...state.pendingAuditRequests, req];
  }
  return req;
}

/**
 * Pillar D: Write an atomic digest-bound receipt upon audit completion.
 */
export function writeAtomicAuditReceipt(receipt, { receiptDir = RECEIPTS_DIR, home = '' } = {}) {
  if (!receipt || typeof receipt !== 'object') {
    throw new Error('Receipt must be an object');
  }
  const safeId = sanitizeAuditId(receipt.audit_id);
  const rawFinishedAt = String(receipt.finished_at || new Date().toISOString());
  const parsedFinishedAt = Date.parse(rawFinishedAt);
  const finishedMs = Number.isFinite(parsedFinishedAt) ? parsedFinishedAt : Date.now();
  const normalized = {
    audit_id: safeId,
    workspace_id: String(receipt.workspace_id || '').trim(),
    evidence_digest: String(receipt.evidence_digest || '').trim(),
    tier: String(receipt.tier || '').trim().toLowerCase(),
    adapter: String(receipt.adapter || '').trim(),
    family: String(receipt.family || '').trim().toLowerCase(),
    verdict: String(receipt.verdict || '').trim().toUpperCase(),
    finished_at: Number.isFinite(parsedFinishedAt) ? rawFinishedAt : new Date(finishedMs).toISOString(),
    nonce: randomUUID(),
    expires_at: new Date(
      finishedMs + Math.max(60_000, Number(process.env.AGENT_GOVERNOR_RECEIPT_TTL_MS) || 24 * 60 * 60_000)
    ).toISOString(),
  };
  if (!normalized.workspace_id || !normalized.evidence_digest || !normalized.adapter || !normalized.family || !normalized.verdict) {
    throw new Error('Receipt missing required fields (workspace_id, evidence_digest, adapter, family, verdict)');
  }
  // Sign the exact normalized body. The DSH governance plugin verifies this
  // against its pinned public-key fingerprint before crediting a vote.
  // An isolated receiptDir must not silently create or use a signing key outside an explicit
  // trust root: custom receipt directories require an explicit home. Default writes keep
  // resolving the configured governor home.
  if (receiptDir !== RECEIPTS_DIR && !home) {
    throw new Error('RECEIPT_TRUST_HOME_REQUIRED: a custom receiptDir requires an explicit home');
  }
  const keyHome = home || GOVERNOR_HOME;
  ensureReceiptKeyPair(keyHome);
  const signed = signReceipt(normalized, { home: keyHome });
  const receiptPath = path.join(receiptDir, `${safeId}.receipt.json`);
  const ledgerPath = path.join(receiptDir, 'ledger.jsonl');
  fs.mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  const lockDir = path.join(receiptDir, '.receipt-write.lock');
  const releaseReceiptLock = acquireDirLock(lockDir, { label: 'RECEIPT_WRITE_LOCK', timeoutMs: 5000 });
  try {
    const requestPath = path.join(receiptDir, `${safeId}.request.json`);
    let requestRecordForStale = null;
    if (fs.existsSync(requestPath)) {
      try { requestRecordForStale = JSON.parse(fs.readFileSync(requestPath, 'utf8')); } catch {}
    }
    const hadPrevious = fs.existsSync(receiptPath);
    if (hadPrevious) {
      let previousReceipt = null;
      try {
        previousReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      } catch (error) {
        throw new Error(`RECEIPT_PREVIOUS_UNREADABLE: ${error?.message || error}`);
      }
      const blockingPattern = /^(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES)$/;
      const previousFamily = String(previousReceipt?.family || '').toLowerCase();
      const sameRevision =
        previousReceipt &&
        typeof previousReceipt === 'object' &&
        sameAuditedRoot(previousReceipt.workspace_id, normalized.workspace_id) &&
        String(previousReceipt.evidence_digest || '') === normalized.evidence_digest;
      const sameActor =
        String(previousReceipt?.adapter || '') === normalized.adapter &&
        previousFamily === normalized.family;
      const reqMs = Date.parse(String(requestRecordForStale?.requested_at || ''));
      const prevMs = Date.parse(String(previousReceipt?.finished_at ?? ''));
      const stalePreviousReceipt = Number.isFinite(reqMs) && Number.isFinite(prevMs) && prevMs < reqMs;
      if (!stalePreviousReceipt && (!sameRevision || (!sameActor && !blockingPattern.test(normalized.verdict)))) {
        // Never let a receipt for another revision/workspace/auditor overwrite a pending vote.
        // A blocking veto for the same revision always wins fail-closed, even across failover.
        throw new Error('RECEIPT_ID_CONFLICT: audit_id already belongs to a different audit revision or auditor');
      }
      const positiveVerdicts = new Set(['PASS', 'APPROVE', 'APPROVED', 'OK']);
      const blockingVerdicts = new Set(['REJECT', 'REJECTED', 'BLOCK', 'BLOCKED', 'FAIL', 'FAILED', 'REQUEST_CHANGES']);
      const previousVerdict = String(previousReceipt.verdict || '').trim().toUpperCase();
      // A signed blocking veto must never be overwritten by a non-blocking verdict, even when the
      // previous receipt predates a retry request and has not been reconciled yet.
      if (blockingVerdicts.has(previousVerdict) && !blockingVerdicts.has(normalized.verdict)) {
        throw new Error('RECEIPT_VERDICT_DOWNGRADE: refusing to replace a blocking veto receipt with a non-blocking verdict');
      }
      if (blockingPattern.test(previousVerdict) && blockingPattern.test(normalized.verdict)) {
        const previousBlockMs = Date.parse(String(previousReceipt.finished_at || ''));
        if (Number.isFinite(previousBlockMs) && finishedMs < previousBlockMs) {
          throw new Error('RECEIPT_STALE_BLOCK: refusing to replace a newer blocking receipt with an older one');
        }
      }
      if (!stalePreviousReceipt) {
        if (
          positiveVerdicts.has(previousVerdict) &&
          !positiveVerdicts.has(normalized.verdict) &&
          !blockingVerdicts.has(normalized.verdict)
        ) {
          // A later inconclusive/unparsed retry must never overwrite a positive receipt.
          throw new Error('RECEIPT_VERDICT_DOWNGRADE: refusing to replace a positive receipt with an inconclusive verdict');
        }
        if (positiveVerdicts.has(previousVerdict) && positiveVerdicts.has(normalized.verdict)) {
          const previousRank = TIER_RANK[String(previousReceipt.tier || '').trim().toLowerCase()];
          const nextRank = TIER_RANK[String(normalized.tier || '').trim().toLowerCase()];
          if (Number.isFinite(previousRank) && (!Number.isFinite(nextRank) || nextRank < previousRank)) {
            throw new Error('RECEIPT_TIER_DOWNGRADE: refusing to replace a positive receipt with a lower tier');
          }
        }
      }
    }
    // A persisted request binds this audit_id to its workspace/revision even before any
    // receipt exists; a receipt for another revision may not claim it first.
    if (fs.existsSync(requestPath)) {
      let requestRecord = requestRecordForStale;
      if (!requestRecord) {
        try {
          requestRecord = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
        } catch {
          throw new Error('RECEIPT_REQUEST_UNREADABLE: persisted audit request is unreadable');
        }
      }
      if (
        !requestRecord ||
        typeof requestRecord !== 'object' ||
        !sameAuditedRoot(requestRecord.workspace_id, normalized.workspace_id) ||
        String(requestRecord.evidence_digest || '') !== normalized.evidence_digest
      ) {
        throw new Error('RECEIPT_REQUEST_CONFLICT: audit_id is bound to a different pending request');
      }
    }
    // Keep the previous receipt recoverable without allocating new file data: a hardlink (or copy
    // fallback) survives ENOSPC on the subsequent write, so restoring it is a rename, never a write.
    let backupPath = null;
    if (hadPrevious) {
      backupPath = path.join(receiptDir, `.${safeId}.receipt.backup.${process.pid}.${randomUUID()}`);
      try {
        try {
          fs.linkSync(receiptPath, backupPath);
        } catch {
          fs.copyFileSync(receiptPath, backupPath);
          fs.chmodSync(backupPath, 0o600);
        }
      } catch (error) {
        throw new Error(`RECEIPT_BACKUP_FAILED: ${error?.message || error}`);
      }
    }
    const cleanupBackup = () => {
      if (backupPath) {
        try { fs.unlinkSync(backupPath); } catch {}
      }
    };
    // Snapshot the existing ledger too so a failed receipt publish can restore it without
    // allocating new file data.
    const hadLedger = fs.existsSync(ledgerPath);
    let ledgerBackupPath = null;
    if (hadLedger) {
      ledgerBackupPath = path.join(receiptDir, `.ledger.jsonl.backup.${process.pid}.${randomUUID()}`);
      try {
        try {
          fs.linkSync(ledgerPath, ledgerBackupPath);
        } catch {
          fs.copyFileSync(ledgerPath, ledgerBackupPath);
          fs.chmodSync(ledgerBackupPath, 0o600);
        }
      } catch (error) {
        cleanupBackup();
        throw new Error(`LEDGER_BACKUP_FAILED: ${error?.message || error}`);
      }
    }
    const cleanupLedgerBackup = () => {
      if (ledgerBackupPath) {
        try { fs.unlinkSync(ledgerBackupPath); } catch {}
      }
    };
    // Prepare the complete next ledger BEFORE replacing the receipt, so most failures (including
    // ENOSPC while writing the temp ledger) leave both the receipt and the ledger untouched.
    const ledgerTmp = path.join(receiptDir, `.ledger.jsonl.tmp.${process.pid}.${randomUUID()}`);
    try {
      const existing = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath) : Buffer.alloc(0);
      fs.writeFileSync(
        ledgerTmp,
        Buffer.concat([existing, Buffer.from(JSON.stringify(signed) + '\n')]),
        { mode: 0o600, flag: 'wx' }
      );
    } catch (error) {
      try { fs.unlinkSync(ledgerTmp); } catch {}
      cleanupLedgerBackup();
      cleanupBackup();
      throw error;
    }
    // Publish the ledger entry first and the receipt last: reconcileAuditReceipts only credits
    // receipt files, so a concurrent reconciler can never credit a receipt whose ledger write
    // later rolls back. If the receipt write fails, restore the ledger from its backup.
    try {
      fs.renameSync(ledgerTmp, ledgerPath);
    } catch (error) {
      try { fs.unlinkSync(ledgerTmp); } catch {}
      cleanupLedgerBackup();
      cleanupBackup();
      throw error;
    }
    try {
      writeJsonAtomic(receiptPath, signed);
    } catch (error) {
      let restored = !hadLedger;
      if (hadLedger) {
        // Restore by rename only (no new data allocation). If that fails, leave the backup in place.
        try { fs.renameSync(ledgerBackupPath, ledgerPath); restored = true; } catch {}
      } else {
        try { fs.unlinkSync(ledgerPath); restored = true; } catch {}
      }
      if (restored) cleanupLedgerBackup();
      cleanupBackup();
      throw error;
    }
    cleanupLedgerBackup();
    cleanupBackup();
    return { receiptPath, receipt: signed };
  } finally {
    releaseReceiptLock();
  }
}

/**
 * Pillar D: Reconcile persisted async audit requests strictly against atomic digest-bound receipts.
 * - `in_progress` requests (no atomic receipt yet) are NEVER credited.
 * - Any 1-byte workspace change after snapshot invalidates the receipt (`toctou-digest-mismatch`).
 * - Workspace mismatch, corrupt JSON, or non-positive verdicts fail closed.
 */
export function reconcileAuditReceipts(state, policy, currentSnap, { receiptDir = RECEIPTS_DIR, home = '' } = {}) {
  const credited = [];
  const rejected = [];
  const stillPending = [];
  if (!state || typeof state !== 'object') {
    return { credited, rejected, pending: stillPending };
  }
  if (!Array.isArray(state.auditReceipts)) state.auditReceipts = [];
  if (!Array.isArray(state.auditVetoes)) state.auditVetoes = [];
  if (!Array.isArray(state.pendingAuditRequests)) state.pendingAuditRequests = [];
  {
    const expiredIds = new Set(
      state.auditVetoes.filter((v) => !isVetoActive(v)).map((v) => String(v.audit_id || '')).filter(Boolean)
    );
    state.auditVetoes = state.auditVetoes.filter((v) => isVetoActive(v));
    if (expiredIds.size > 0 && Array.isArray(state.recentAuditIds)) {
      state.recentAuditIds = state.recentAuditIds.filter((id) => !expiredIds.has(id));
    }
  }
  // Persisted vetoes survive across reconciliation calls: prune any vote for a vetoed revision
  // even when there are no pending requests left, and before early-returning.
  state.auditReceipts = state.auditReceipts.filter(
    (r) => !state.auditVetoes.some((v) => matchesVetoReceipt(r, v, v.evidence_digest, state))
  );
  const writerFamily = resolveWriterFamily(policy);
  const vetoScopes = [];
  const applyVeto = (receipt, vetoDigest) => {
    const vetoEntry = {
      workspace_id: String(receipt.workspace_id || ''),
      evidence_digest: String(vetoDigest || ''),
      audit_id: String(receipt.audit_id || ''),
      adapter: String(receipt.adapter || ''),
      family: String(receipt.family || '').toLowerCase(),
      verdict: String(receipt.verdict || '').toUpperCase(),
      created_at: new Date().toISOString(),
      finished_at: String(receipt.finished_at || ''),
      expires_at: new Date(Date.now() + AUDIT_VETO_TTL_MS).toISOString(),
    };
    const matchingExistingVetoes = state.auditVetoes.filter(
      (v) => sameAuditedRoot(v.workspace_id, vetoEntry.workspace_id) && String(v.evidence_digest || '') === vetoEntry.evidence_digest
    );
    const maxExistingStep = matchingExistingVetoes.reduce(
      (max, v) => (Number.isFinite(Number(v.step_idx)) ? Math.max(max, Number(v.step_idx)) : max),
      -1
    );
    if (maxExistingStep >= 0) vetoEntry.step_idx = maxExistingStep;
    if (matchingExistingVetoes.length > 0 && Array.isArray(state.recentAuditIds)) {
      const replacedIds = new Set(matchingExistingVetoes.map((v) => String(v.audit_id || '')).filter(Boolean));
      state.recentAuditIds = state.recentAuditIds.filter((id) => !replacedIds.has(id));
    }
    // Keep the newest veto timestamp for the same workspace/revision: an older receipt arriving
    // later must not weaken the supersession threshold established by a newer rejection.
    const newestExisting = matchingExistingVetoes.reduce((best, v) => {
      const ts = Date.parse(String(v.finished_at || ''));
      if (!best) return v;
      const bestTs = Date.parse(String(best.finished_at || ''));
      if (!Number.isFinite(bestTs)) return Number.isFinite(ts) ? v : best;
      return Number.isFinite(ts) && ts > bestTs ? v : best;
    }, null);
    const existingFinishedMs = newestExisting
      ? Date.parse(String(newestExisting.finished_at || ''))
      : Number.NEGATIVE_INFINITY;
    const incomingFinishedMs = Date.parse(String(vetoEntry.finished_at || ''));
    if (
      newestExisting &&
      Number.isFinite(existingFinishedMs) &&
      (!Number.isFinite(incomingFinishedMs) || existingFinishedMs >= incomingFinishedMs)
    ) {
      vetoEntry.finished_at = new Date(existingFinishedMs).toISOString();
      if (newestExisting.expires_at) vetoEntry.expires_at = String(newestExisting.expires_at);
      if (newestExisting.created_at) vetoEntry.created_at = String(newestExisting.created_at);
    }
    const vetoFinishedMs = Date.parse(String(vetoEntry.finished_at || ''));
    const newerPasses = state.auditReceipts.filter(
      (r) =>
        r &&
        matchesVetoReceipt(r, receipt, vetoDigest, state, { ignoreExpiry: true }) &&
        /^(?:PASS|APPROVE|APPROVED|OK)$/.test(String(r.verdict || '').trim().toUpperCase()) &&
        isStoredReceiptActive(r) &&
        receiptStartedAfter(r, vetoFinishedMs, vetoEntry.step_idx)
    );
    if (newerPasses.length > 0) {
      vetoEntry.superseded = true;
      if (Number.isFinite(Number(vetoEntry.step_idx))) {
        vetoEntry.barrier_step = Number(vetoEntry.step_idx);
      }
      vetoEntry.barrier_finished_at = String(vetoEntry.finished_at || '');
    }
    const newerPassSteps = new Set(
      newerPasses
        .map((r) => Number(r?.step_idx))
        .filter((n) => Number.isFinite(n))
    );
    const keepNewerStep = (step) => vetoEntry.superseded && newerPassSteps.has(Number(step));
    state.auditVetoes = [
      ...state.auditVetoes.filter(
        (v) => !(sameAuditedRoot(v.workspace_id, vetoEntry.workspace_id) && String(v.evidence_digest || '') === vetoEntry.evidence_digest)
      ),
      vetoEntry,
    ];
    state.auditReceipts = state.auditReceipts.filter((r) => {
      const matched = matchesVetoReceipt(r, receipt, vetoDigest, state, { ignoreExpiry: true });
      // F02 (I11): Also invalidate prompt-obligation receipts bound to this workspace_revision on async veto.
      const samePromptOb =
        state.auditObligation?.source === 'prompt' &&
        (!state.auditObligation.workspace_root || sameAuditedRoot(state.auditObligation.workspace_root, receipt.workspace_id)) &&
        (!state.auditObligation.workspace_revision || state.auditObligation.workspace_revision === vetoDigest) &&
        r &&
        r.obligation_id &&
        r.obligation_id === state.auditObligation.obligation_id;
      if (!matched && !samePromptOb) return true;
      return receiptStartedAfter(r, vetoFinishedMs, vetoEntry.step_idx);
    });
    if (Array.isArray(state.revisionContinuity)) {
      state.revisionContinuity = state.revisionContinuity.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        if (!sameAuditedRoot(entry.workspace_id, vetoEntry.workspace_id)) return true;
        const from = String(entry.from_revision || '');
        const to = String(entry.to_revision || '');
        if (to === String(vetoDigest || '')) return false;
        if (!vetoEntry.superseded && from === String(vetoDigest || '')) return false;
        return true;
      });
    }
    // A reconciled veto must also revoke the transcript-channel votes bound to that revision,
    // otherwise their byProvider steps keep counting in getEffectiveAuditView.
    for (const ps of Object.values(state.byProvider || {})) {
      if (!ps || typeof ps !== 'object') continue;
      if (sameAuditedRoot(ps.lastProAuditRoot, receipt.workspace_id) && ps.lastProAuditRevision === vetoDigest) {
        if (!keepNewerStep(ps.lastProStep)) ps.lastProStep = 0;
      }
      if (sameAuditedRoot(ps.lastRoot, receipt.workspace_id) && (!ps.lastRevision || ps.lastRevision === vetoDigest)) {
        if (!keepNewerStep(ps.lastStep)) ps.lastStep = 0;
      }
    }
    if (!vetoEntry.superseded) {
      if (
        sameAuditedRoot(state.byProvider?.dsh?.lastProAuditRoot, receipt.workspace_id) &&
        state.byProvider?.dsh?.lastProAuditRevision === vetoDigest
      ) {
        state.lastDshProStep = 0;
      }
      if (
        sameAuditedRoot(state.byProvider?.dsh?.lastRoot, receipt.workspace_id) &&
        (!state.byProvider?.dsh?.lastRevision || state.byProvider.dsh.lastRevision === vetoDigest)
      ) {
        state.lastDshStep = 0;
      }
      if (sameAuditedRoot(state.lastProAuditRoot, receipt.workspace_id) && state.lastProAuditRevision === vetoDigest) {
        state.lastProAuditRevision = '';
      }
    }
    // F04 (I10/I18): Avoid double-counting rejectedRounds when the transcript channel already recorded this veto.
    // Only a veto of the current candidate revision advances its round cap; other revisions' vetos stay scoped.
    const vetoMatchesCurrentCandidate =
      (!currentSnap?.root || sameAuditedRoot(vetoEntry.workspace_id, currentSnap.root)) &&
      (!currentSnap?.rev || String(currentSnap.rev) === String(vetoDigest));
    if (vetoMatchesCurrentCandidate && (!state.roundCap || state.roundCap.lastRevision !== vetoDigest || state.roundCap.lastVerdict !== 'REJECT')) {
      recordAuditRound(state, { verdict: 'veto', revision: vetoDigest });
    }
  };

  // A veto may replace a receipt whose request was already consumed and credited: scan the
  // current receipt files of credited votes on every reconciliation, even with an empty queue.
  if (!Array.isArray(state.recentAuditIds)) state.recentAuditIds = [];
  const creditedAuditIds = [...new Set([
    ...state.auditReceipts.map((r) => r && typeof r.audit_id === 'string' ? r.audit_id : '').filter(Boolean),
    ...state.recentAuditIds.filter((id) => typeof id === 'string' && id),
    ...(Array.isArray(state.auditVetoes) ? state.auditVetoes : [])
      .map((v) => v && typeof v.audit_id === 'string' ? v.audit_id : '')
      .filter(Boolean),
  ])];
  for (const auditId of creditedAuditIds) {
    let safeId;
    try { safeId = sanitizeAuditId(auditId); } catch { continue; }
    const rp = path.join(receiptDir, `${safeId}.receipt.json`);
    let receiptStat;
    try {
      receiptStat = fs.lstatSync(rp);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new Error(`RECEIPT_RECONCILE_READ_FAILED: ${error?.message || error}`);
    }
    if (!receiptStat.isFile() || receiptStat.isSymbolicLink()) continue;
    let currentReceipt = null;
    try {
      currentReceipt = JSON.parse(fs.readFileSync(rp, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new Error(`RECEIPT_RECONCILE_READ_FAILED: ${error?.message || error}`);
    }
    if (!currentReceipt || typeof currentReceipt !== 'object' || currentReceipt.audit_id !== safeId) continue;
    const currentVerdict = String(currentReceipt.verdict || '').trim().toUpperCase();
    if (!/^(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES)$/.test(currentVerdict)) continue;
    const currentTier = String(currentReceipt.tier || '').trim().toLowerCase().replace(/^auto:/, '');
    if (!currentTier || TIER_RANK[currentTier] === undefined) continue;
    const currentFam = String(currentReceipt.family || policy?.families?.[currentReceipt.adapter] || '')
      .trim()
      .toLowerCase();
    if (
      !currentFam ||
      !isAuthorizedVerifierReceipt(policy, String(currentReceipt.adapter || '').trim(), currentFam)
    ) continue;
    const sig = verifyReceiptSignature(currentReceipt, { home: home || GOVERNOR_HOME });
    if (!sig.ok) continue;
    const creditedEntry = state.auditReceipts.find((r) => r && r.audit_id === safeId);
    if (creditedEntry && !sameAuditedRoot(currentReceipt.workspace_id, creditedEntry.workspace_id)) continue;
    applyVeto(currentReceipt, String(currentReceipt.evidence_digest || creditedEntry?.evidence_digest || ''));
  }
  if (state.pendingAuditRequests.length === 0) {
    pruneAuditReceipts(state, currentSnap);
    return { credited, rejected, pending: stillPending };
  }

  for (const req of state.pendingAuditRequests) {
    if (!req || typeof req.audit_id !== 'string') continue;
    let safeId;
    try {
      safeId = sanitizeAuditId(req.audit_id);
    } catch {
      rejected.push({ audit_id: String(req.audit_id || ''), reason: 'invalid-audit-id' });
      continue;
    }
    const receiptPath = path.join(receiptDir, `${safeId}.receipt.json`);
    if (!fs.existsSync(receiptPath)) {
      // Still in_progress — NEVER credit on exit-0 or transcript scraping alone.
      stillPending.push(req);
      continue;
    }
    let receiptRaw = '';
    try {
      const st = fs.lstatSync(receiptPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        rejected.push({ audit_id: safeId, reason: 'invalid-receipt-file' });
        continue;
      }
      receiptRaw = fs.readFileSync(receiptPath, 'utf8');
    } catch {
      stillPending.push(req);
      continue;
    }
    let receipt = null;
    try {
      receipt = JSON.parse(receiptRaw);
    } catch {
      rejected.push({ audit_id: safeId, reason: 'corrupt-receipt' });
      continue;
    }

    if (!receipt || typeof receipt !== 'object' || receipt.audit_id !== safeId) {
      rejected.push({ audit_id: safeId, reason: 'audit-id-mismatch' });
      continue;
    }
    const requestCreatedMs = Date.parse(String(req.requested_at || ''));
    const receiptFinishedMs = Date.parse(String(receipt.finished_at ?? ''));
    if (Number.isFinite(requestCreatedMs) && Number.isFinite(receiptFinishedMs) && receiptFinishedMs < requestCreatedMs) {
      // A receipt from an earlier invocation cannot satisfy a new retry request (regardless of its
      // verdict or expiry); keep the request pending for the new audit's receipt.
      stillPending.push(req);
      continue;
    }
    const signatureCheck = verifyReceiptSignature(receipt, { home: home || GOVERNOR_HOME });
    if (!signatureCheck.ok) {
      rejected.push({ audit_id: safeId, reason: `invalid-receipt-signature:${signatureCheck.reason}` });
      continue;
    }
    if (!sameAuditedRoot(receipt.workspace_id, req.workspace_id)) {
      rejected.push({ audit_id: safeId, reason: 'workspace-mismatch' });
      continue;
    }
    if (currentSnap?.root && !sameAuditedRoot(receipt.workspace_id, currentSnap.root)) {
      // Request belongs to another repository: keep it pending for that repository's reconciliation.
      stillPending.push(req);
      continue;
    }
    // TOCTOU protection: receipt digest MUST match both request snapshot AND current workspace digest.
    const currentDigest = String(currentSnap?.rev || '').trim();
    if (!receipt.evidence_digest || receipt.evidence_digest !== req.evidence_digest) {
      rejected.push({ audit_id: safeId, reason: 'toctou-digest-mismatch' });
      continue;
    }
    const fam = String(receipt.family || policy?.families?.[receipt.adapter] || '').trim().toLowerCase();
    if (!fam || fam === writerFamily) {
      rejected.push({ audit_id: safeId, reason: 'self-or-missing-family' });
      continue;
    }
    const receiptAdapter = String(receipt.adapter || req.adapter || '').trim();
    if (!isAuthorizedVerifierReceipt(policy, receiptAdapter, fam)) {
      rejected.push({ audit_id: safeId, reason: 'ineligible-auditor' });
      continue;
    }

    // F03 (I16): A receipt (especially after failover) MUST declare its own valid tier; never inherit req.tier.
    // Validate provenance before the blocking branch so an uncreditable veto cannot revoke votes.
    const declaredReceiptTier = String(receipt.tier || '').trim().toLowerCase().replace(/^auto:/, '');
    if (!declaredReceiptTier || TIER_RANK[declaredReceiptTier] === undefined) {
      rejected.push({ audit_id: safeId, reason: 'failover-provenance-unknown' });
      continue;
    }
    const normTier = declaredReceiptTier;
    const verdict = String(receipt.verdict || '').trim().toUpperCase();
    if (/^(?:REJECT|REJECTED|BLOCK|BLOCKED|FAIL|FAILED|REQUEST_CHANGES)$/.test(verdict)) {
      rejected.push({ audit_id: safeId, reason: 'blocking-verdict' });
      const vetoDigest = receipt.evidence_digest;
      vetoScopes.push({ receipt, vetoDigest });
      if (!Array.isArray(state.recentAuditIds)) state.recentAuditIds = [];
      state.recentAuditIds = [...new Set([...state.recentAuditIds, safeId])].slice(-200);
      continue;
    }
    if (currentDigest && receipt.evidence_digest !== currentDigest) {
      // A non-blocking receipt for another revision stays pending until that revision is reconciled.
      stillPending.push(req);
      continue;
    }
    const receiptExpiresMs = Date.parse(String(receipt.expires_at || ''));
    if (!Number.isFinite(receiptExpiresMs) || receiptExpiresMs <= Date.now()) {
      rejected.push({ audit_id: safeId, reason: 'receipt-expired' });
      continue;
    }
    if (!/^(?:PASS|APPROVE|APPROVED|OK)$/.test(verdict)) {
      rejected.push({ audit_id: safeId, reason: 'non-positive-verdict' });
      continue;
    }
    const matchingReceiptVetoes = state.auditVetoes.filter((v) =>
      matchesVetoReceipt({ workspace_id: receipt.workspace_id, evidence_digest: receipt.evidence_digest }, v, v.evidence_digest, state, { includeSuperseded: true })
    );
    if (matchingReceiptVetoes.length > 0) {
      const receiptFinished = Date.parse(String(receipt.finished_at || ''));
      const requestStartedMs = Number.isFinite(requestCreatedMs) ? requestCreatedMs : receiptFinished;
      const superseded = matchingReceiptVetoes.filter((v) => {
        if (v.superseded) {
          const barrierTs = Date.parse(String(v.barrier_finished_at || v.finished_at || ''));
          return (
            Number.isFinite(receiptFinished) &&
            Number.isFinite(barrierTs) &&
            Number.isFinite(requestStartedMs) &&
            requestStartedMs > barrierTs &&
            receiptFinished > barrierTs
          );
        }
        const vetoFinished = Date.parse(String(v.finished_at || ''));
        return (
          Number.isFinite(receiptFinished) &&
          Number.isFinite(vetoFinished) &&
          Number.isFinite(requestStartedMs) &&
          requestStartedMs > vetoFinished &&
          receiptFinished > vetoFinished
        );
      });
      if (superseded.length > 0) {
        for (const v of superseded) {
          v.superseded = true;
          if (v.step_idx !== undefined && v.step_idx !== null && Number.isFinite(Number(v.step_idx))) {
            if (!Number.isFinite(Number(v.barrier_step))) v.barrier_step = Number(v.step_idx);
          }
          if (!v.barrier_finished_at) v.barrier_finished_at = String(v.finished_at || '');
        }
        if (Array.isArray(state.recentAuditIds)) {
          const supersededIds = new Set(superseded.map((v) => String(v.audit_id || '')).filter(Boolean));
          state.recentAuditIds = state.recentAuditIds.filter((id) => !supersededIds.has(id));
        }
      }
      if (matchingReceiptVetoes.some((v) => !superseded.includes(v))) {
        rejected.push({ audit_id: safeId, reason: 'vetoed-revision' });
        continue;
      }
    }

    const accepted = {
      audit_id: safeId,
      workspace_id: receipt.workspace_id,
      evidence_digest: receipt.evidence_digest,
      tier: normTier,
      adapter: String(receipt.adapter || req.adapter || ''),
      family: fam,
      verdict,
      requested_at: String(req.requested_at || ''),
      finished_at: String(receipt.finished_at || new Date().toISOString()),
      expires_at: String(receipt.expires_at || ''),
    };

    const existingIdx = state.auditReceipts.findIndex((r) => r && r.audit_id === safeId);
    if (existingIdx >= 0) {
      state.auditReceipts[existingIdx] = accepted;
    } else {
      state.auditReceipts = [...state.auditReceipts, accepted];
    }
    credited.push(accepted);
    if (!Array.isArray(state.recentAuditIds)) state.recentAuditIds = [];
    state.recentAuditIds = [...new Set([...state.recentAuditIds, safeId])].slice(-200);
  }

  // Process vetoes chronologically so later PASS receipts supersede an earlier veto even when
  // both arrive in the same reconciliation batch. Older PASS receipts are still invalidated.
  vetoScopes.sort((a, b) => {
    const at = Date.parse(String(a.receipt.finished_at || ''));
    const bt = Date.parse(String(b.receipt.finished_at || ''));
    return (Number.isFinite(at) ? at : Number.POSITIVE_INFINITY) -
      (Number.isFinite(bt) ? bt : Number.POSITIVE_INFINITY);
  });
  for (const scope of vetoScopes) {
    const vetoFinishedMs = Date.parse(String(scope.receipt.finished_at || ''));
    const matchesScope = (r) =>
      matchesVetoReceipt(r, scope.receipt, scope.vetoDigest, state, { ignoreExpiry: true });
    const isNewerPass = (r) => {
      return receiptStartedAfter(r, vetoFinishedMs);
    };
    const newerPasses = [...state.auditReceipts, ...credited]
      .filter((r) => r && matchesScope(r) && isNewerPass(r))
      .filter((r, index, list) => list.findIndex((x) => x.audit_id === r.audit_id) === index);
    applyVeto(scope.receipt, scope.vetoDigest);
    if (newerPasses.length > 0) {
      const vetoEntry = [...state.auditVetoes].reverse().find((v) =>
        sameAuditedRoot(v.workspace_id, scope.receipt.workspace_id) &&
        String(v.evidence_digest || '') === String(scope.vetoDigest || '') &&
        String(v.audit_id || '') === String(scope.receipt.audit_id || '')
      );
      if (vetoEntry) {
        vetoEntry.superseded = true;
        if (vetoEntry.step_idx !== undefined && vetoEntry.step_idx !== null && Number.isFinite(Number(vetoEntry.step_idx))) {
          if (!Number.isFinite(Number(vetoEntry.barrier_step))) vetoEntry.barrier_step = Number(vetoEntry.step_idx);
        }
        vetoEntry.barrier_finished_at = String(vetoEntry.finished_at || '');
      }
      if (Array.isArray(state.recentAuditIds)) {
        state.recentAuditIds = state.recentAuditIds.filter(
          (id) => id !== String(scope.receipt.audit_id || '')
        );
      }
      const newerIds = new Set(newerPasses.map((r) => r.audit_id));
      for (const pass of newerPasses) {
        if (!state.auditReceipts.some((r) => r && r.audit_id === pass.audit_id)) {
          state.auditReceipts.push(pass);
        }
      }
      for (let i = credited.length - 1; i >= 0; i -= 1) {
        if (matchesScope(credited[i]) && !newerIds.has(credited[i].audit_id)) credited.splice(i, 1);
      }
      continue;
    }
    for (let i = credited.length - 1; i >= 0; i -= 1) {
      if (matchesScope(credited[i])) credited.splice(i, 1);
    }
  }

  pruneAuditReceipts(state, currentSnap);
  state.pendingAuditRequests = stillPending;
  return { credited, rejected, pending: stillPending };
}

/**
 * Pillar A: Evaluate whether the persisted `state.auditObligation` is satisfied
 * by digest-bound atomic receipts (or matching verified provider votes) meeting the tier floor.
 */
export function evaluateAuditObligationSatisfaction(state, policy, currentSnap) {
  const ob = state?.auditObligation;
  if (!ob || typeof ob !== 'object' || !ob.tier || ob.tier === 'none') {
    return { active: false, satisfied: true, requiredTier: 'none', minFamilies: 0, verifiedFamilies: [], count: 0, obligation: null };
  }
  const reqTier = String(ob.tier).trim().toLowerCase();
  const reqRank = TIER_RANK[reqTier] ?? 2;
  const minFamilies = Math.max(1, Number(ob.min_families || policy?.minIndependentVerifiers || 2));
  const writerFamily = resolveWriterFamily(policy);
  const hasMutations = Number(state.lastMutationStep || 0) > 0 || Number(state.lastProMutationStep || 0) > 0 || ob.source === 'mutation';
  // F04 (I6): Unresolvable currentSnap on a mutating obligation MUST fail closed (never reuse stale digest).
  if (hasMutations && (!currentSnap || !currentSnap.root || !currentSnap.rev)) {
    return {
      active: true,
      satisfied: false,
      reason: 'unresolvable-snapshot',
      requiredTier: reqTier,
      minFamilies,
      verifiedFamilies: [],
      count: 0,
      obligation: ob,
    };
  }
  // F02/F05 (I5/I11/I17): If obligation is bound to a specific workspace_root, currentSnap (when present) must match it.
  const requiredRoot = String(ob.workspace_root || (hasMutations ? currentSnap?.root : '') || '').trim();
  if (requiredRoot && currentSnap?.root && !sameAuditedRoot(currentSnap.root, requiredRoot)) {
    return {
      active: true,
      satisfied: false,
      reason: 'obligation-workspace-mismatch',
      requiredTier: reqTier,
      minFamilies,
      verifiedFamilies: [],
      count: 0,
      obligation: ob,
    };
  }
  // F04 (I6/I11): If obligation is bound to a workspace_revision (including structural prompt obligations),
  // fail closed when currentSnap is missing or its revision no longer matches.
  if (ob.workspace_revision && (!currentSnap || !currentSnap.rev || currentSnap.rev !== ob.workspace_revision)) {
    return {
      active: true,
      satisfied: false,
      reason: 'obligation-revision-stale-or-unresolvable',
      requiredTier: reqTier,
      minFamilies,
      verifiedFamilies: [],
      count: 0,
      obligation: ob,
    };
  }
  const expectedDigest = hasMutations ? String(currentSnap.rev) : String(ob.evidence_digest || '');

  const verifiedFamilies = new Set();
  const activeVetoes = Array.isArray(state.auditVetoes) ? state.auditVetoes : [];
  const targetRoot = requiredRoot || currentSnap?.root || '';
  for (const r of Array.isArray(state.auditReceipts) ? state.auditReceipts : []) {
    if (!r || typeof r !== 'object') continue;
    if (
      activeVetoes.some(
        (v) =>
          isVetoActive(v) &&
          !v.superseded &&
          (matchesVetoReceipt(r, v, v.evidence_digest, state) ||
            Boolean(targetRoot || r.workspace_id) &&
              sameAuditedRoot(v.workspace_id, targetRoot || r.workspace_id) &&
              revisionContinuityCovers(
                state,
                targetRoot || r.workspace_id,
                r.evidence_digest,
                v.evidence_digest
              ))
      )
    ) continue;
    const verdict = String(r.verdict || '').trim().toUpperCase();
    if (!/^(?:PASS|APPROVE|APPROVED|OK)$/.test(verdict)) continue;
    if (!isStoredReceiptActive(r)) continue;
    const fam = String(r.family || policy?.families?.[r.adapter] || '').trim().toLowerCase();
    if (!fam || fam === writerFamily) continue;
    if (!isAuthorizedVerifierReceipt(policy, String(r.adapter || '').trim(), fam)) continue;
    const rRank = TIER_RANK[String(r.tier || '').trim().toLowerCase()];
    if (rRank === undefined || rRank < reqRank) continue;
    if (
      expectedDigest &&
      !revisionContinuityCovers(
        state,
        targetRoot,
        r.evidence_digest,
        expectedDigest
      )
    ) continue;
    if (requiredRoot && (!r.workspace_id || !sameAuditedRoot(r.workspace_id, requiredRoot))) continue;
    verifiedFamilies.add(fam);
  }

  // Transcript-channel audits (tracker run_command) are persisted in byProvider rather than as
  // atomic receipt files; they satisfy the same obligation only when they match the signed-policy
  // verifier list, current root/revision, tier floor, expiry, and post-mutation step.
  const mutationStep = Math.max(Number(state.lastMutationStep || 0), Number(state.lastProMutationStep || 0));
  for (const id of Array.isArray(policy?.verifiers) ? policy.verifiers : []) {
    const vote = state.byProvider?.[id];
    if (!vote || typeof vote !== 'object') continue;
    const fam = String(vote.family || policy?.families?.[id] || '').trim().toLowerCase();
    if (!fam || fam === writerFamily) continue;
    if (!isAuthorizedVerifierReceipt(policy, String(id || '').trim(), fam)) continue;
    const rawTier = String(vote.lastTier || '').trim().toLowerCase();
    const voteTier = rawTier === 'pro' ? 'frontier' : rawTier;
    const voteRank = TIER_RANK[voteTier];
    if (voteRank === undefined || voteRank < reqRank) continue;
    if (!sameAuditedRoot(vote.lastProAuditRoot, targetRoot)) continue;
    if (!revisionContinuityCovers(state, targetRoot, vote.lastProAuditRevision, expectedDigest)) continue;
    const voteRevision = String(vote.lastProAuditRevision || '');
    if (
      activeVetoes.some(
        (v) =>
          isVetoActive(v) &&
          !v.superseded &&
          sameAuditedRoot(v.workspace_id, targetRoot) &&
          (String(v.evidence_digest || '') === voteRevision ||
            revisionContinuityCovers(state, targetRoot, voteRevision, v.evidence_digest))
      )
    ) continue;
    if (!(Number(vote.lastProStep || 0) > mutationStep)) continue;
    const voteExpiresMs = Date.parse(String(vote.lastProExpiresAt || ''));
    if (!Number.isFinite(voteExpiresMs) || voteExpiresMs <= Date.now()) continue;
    const voteFamily = String(vote.lastFamily || vote.family || policy?.families?.[id] || '').trim().toLowerCase();
    if (voteFamily !== fam) continue;
    verifiedFamilies.add(fam);
  }

  const list = [...verifiedFamilies];
  return {
    active: true,
    satisfied: list.length >= minFamilies,
    requiredTier: reqTier,
    minFamilies,
    verifiedFamilies: list,
    count: list.length,
    obligation: ob,
  };
}
