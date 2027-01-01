#!/usr/bin/env node
// Dual-Brain Stop Guard v3.0 — provider-agnostic deterministic enforcement preventing Antigravity
// from closing a turn with unaudited substantive edits/prompts/docs/subagent work.
// Recognizes verified cross-family audits from DSH OR Codex (respecting strict provider pin when set).
// Anti-loop & async safety: yields on !fullyIdle, continuationActive || executionNum > 1,
// explicit user bypass, shouldYieldForAuditor() (DUAL_BRAIN_ORIGIN + BRAIN_AUDITOR_DEPTH >= 1), with no outage exception.

import fs from 'node:fs';
import { auditSnapshot } from './audit-snapshot.mjs';
import {
  reconcileAndReadState,
  updateStateLocked,
  readActivePairConfig,
  getEffectiveAuditView,
  consumeHumanOverride,
  reconcileAuditReceipts,
  evaluateAuditObligationSatisfaction,
  shouldYieldForAuditor,
  isRoundCapFrozen,
  buildRoundCapEscalationCard,
} from './brain-coordinator-state.mjs';
import { buildRankedAdaptersSnapshot, selectTierMatchedQuorum } from '../brain/task-router.mjs';
import { loadPolicy } from '../brain/policy.mjs';
import { loadHealth } from '../brain/health.mjs';

const UI_ANTI_COLLAPSE_NOTE =
  ' IMPORTANT (UI anti-collapse): Antigravity collapses every earlier message under "Worked for ..."; ' +
  'deliver the COMPLETE final user-facing answer in your post-audit reply, not just an audit addendum.';

function formatAuditorHint(pairConfig, needsPro) {
  const provider = pairConfig.strictProvider ? pairConfig.secondBrain : 'any';
  const dshCmd =
    `$HOME/.local/bin/dsh --profile headless ` +
    `--patch $HOME/.gemini/config/skills/dsh-supervisor/overlays/${needsPro ? 'pro.yml' : '{pro.yml|flash.yml}'} ` +
    `--permission-mode read-only`;
  const codexCmd = needsPro
    ? `$HOME/.local/bin/codex exec --ignore-user-config -s read-only --ephemeral -c model_reasoning_effort=high "<prompt>" (or \`brain-coordinator audit\`)`
    : `$HOME/.local/bin/codex exec --ignore-user-config -s read-only --ephemeral -c model_reasoning_effort=low "<prompt>" (or \`brain-coordinator audit --tier reflex\`)`;
  const vibeCmd = `$HOME/.local/bin/vibe --output text --approval-policy ask --enabled-tools read_file --workdir "<dir>" --prompt="<prompt>"`;

  if (provider === 'codex') return codexCmd;
  if (provider === 'dsh') return dshCmd;
  if (provider === 'mistral-vibe') return vibeCmd;
  if (pairConfig.verifiers.includes('mistral-vibe')) return `${codexCmd} OR ${vibeCmd} OR ${dshCmd}`;
  return `${dshCmd} OR ${codexCmd}`;
}

try {
  if (shouldYieldForAuditor(process.env)) {
    process.stdout.write('{}');
    process.exit(0);
  }
  const raw = fs.readFileSync(0, 'utf8');
  const payload = raw.trim() ? JSON.parse(raw) : {};
  if (payload.isSubagent === true || Boolean(payload.parentConversationId)) {
    process.stdout.write('{}');
    process.exit(0);
  }

  const termReason = String(payload.terminationReason || '');
  const fullyIdle = payload.fullyIdle !== false;
  const continuationActive = Boolean(payload.continuationActive) || Number(payload.executionNum || 0) > 1;
  const convId = String(payload.conversationId || '');
  const cwd = String(payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');

  if (
    !convId ||
    (termReason !== 'NO_TOOL_CALL' && termReason !== 'TERMINAL_STEP_TYPE') ||
    !fullyIdle ||
    continuationActive
  ) {
    process.stdout.write('{}');
    process.exit(0);
  }

  const pairConfig = readActivePairConfig(cwd);
  const { exists, corrupt, state } = reconcileAndReadState(convId, pairConfig);
  if (!exists) {
    process.stdout.write('{}');
    process.exit(0);
  }

  if (corrupt) {
    process.stdout.write(
      JSON.stringify({
        decision: 'continue',
        reason:
          '[BRAIN COORDINATOR STOP GATE] Enforcement state file is corrupt (fail-closed). ' +
          `Run a qualifying cross-family audit (${formatAuditorHint(pairConfig, true)}) now to re-establish verified state.` +
          UI_ANTI_COLLAPSE_NOTE,
      }),
    );
    process.exit(0);
  }

  if (state.bypassRequested) {
    process.stdout.write('{}');
    process.exit(0);
  }

  // Mechanical 2-round Round Cap (5R escalation card, #loop-002 / P1-2):
  // when edits are frozen after 2 rejected rounds, surface the 3-option human decision card
  // instead of telling the executor to keep retrying audit rounds.
  if (isRoundCapFrozen(state)) {
    const card = buildRoundCapEscalationCard(state);
    const opts = card.options.map((o, i) => `${i + 1}) ${o.label}: ${o.action}`).join(' | ');
    process.stdout.write(
      JSON.stringify({
        decision: 'continue',
        reason:
          `[BRAIN COORDINATOR ROUND CAP] ${card.summary} Stop editing and present these 3 options to the human operator (5R): ${opts}` +
          UI_ANTI_COLLAPSE_NOTE,
      }),
    );
    process.exit(0);
  }

  // M-SYNTH-01 Lossless Council Synthesis Gate: block plan/turn completion when any council
  // emitted unaccounted P0/P1 claims (or malformed claim JSON) pending disposition verification.
  const pendingCoverages = state.pendingCouncilCoverages && typeof state.pendingCouncilCoverages === 'object' && !Array.isArray(state.pendingCouncilCoverages)
    ? Object.values(state.pendingCouncilCoverages).filter((e) => e && e.pass === false)
    : [];
  if (pendingCoverages.length === 0 && state.pendingCouncilCoverage && state.pendingCouncilCoverage.pass === false) {
    pendingCoverages.push(state.pendingCouncilCoverage);
  }
  if (pendingCoverages.length > 0) {
    const missing = pendingCoverages.reduce((sum, c) => sum + Number(c.unaccountedCount || 0), 0);
    const errs = pendingCoverages.reduce((sum, c) => sum + Number(c.parseErrorCount || 0), 0);
    const allIds = pendingCoverages.flatMap((c) => Array.isArray(c.unaccountedIds) ? c.unaccountedIds : []);
    const ids = allIds.length > 0 ? ` [${allIds.slice(0, 5).join(', ')}]` : '';
    const ackFlag = errs > 0 ? ' --ack-parse-errors' : '';
    process.stdout.write(
      JSON.stringify({
        decision: 'continue',
        reason:
          `[M-SYNTH-01 SYNTHESIS COVERAGE GATE] Blocked turn completion: ${pendingCoverages.length} council envelope(s) have ` +
          `${missing} unaccounted P0/P1 claim(s) and ${errs} parse error(s)${ids}. ` +
          `Dispose every P0/P1 claim (ADOPTED, REJECTED_WITH_REASON, or DEFERRED) and run ` +
          `\`agent-governor brain verify-coverage --envelope <env.json> --dispositions <disp.json>${ackFlag}\` before closing.` +
          UI_ANTI_COLLAPSE_NOTE,
      }),
    );
    process.exit(0);
  }

  const lastMut = Number(state.lastMutationStep || 0);
  const lastProMut = Number(state.lastProMutationStep || 0);
  const cwdSnap = auditSnapshot(cwd);
  // When cwd is non-git (rev === '') but the last mutation targeted a real git repo,
  // validate quorum against that edited repo while preserving strict cross-repo isolation for git cwds.
  const effectiveSnap =
    cwdSnap && (!cwdSnap.rev || cwdSnap.isGit === false) && state.lastMutationRoot && fs.existsSync(state.lastMutationRoot)
      ? auditSnapshot(state.lastMutationRoot) || cwdSnap
      : cwdSnap;

  // Pillar D: reconcile persisted async audit requests strictly against atomic digest-bound receipts.
  let effectiveState = state;
  const hasPendingAuditRequests = Array.isArray(state?.pendingAuditRequests) && state.pendingAuditRequests.length > 0;
  const hasActiveAuditObligation = Boolean(
    state?.auditObligation &&
    typeof state.auditObligation === 'object' &&
    state.auditObligation.tier &&
    state.auditObligation.tier !== 'none'
  );
  const mustEnforceReconciliation = hasPendingAuditRequests || hasActiveAuditObligation;
  if (state && typeof state === 'object') {
    try {
      const rec = updateStateLocked(convId, (s) => {
        reconcileAuditReceipts(s, pairConfig, effectiveSnap);
        return true;
      });
      if (rec.lockTimedOut) {
        if (mustEnforceReconciliation) {
          process.stdout.write(
            JSON.stringify({
              decision: 'continue',
              reason:
                '[BRAIN COORDINATOR STOP GATE] State lock timed out during reconciliation (fail-closed); cannot verify audit quorum.' +
                UI_ANTI_COLLAPSE_NOTE,
            }),
          );
          process.exit(0);
        }
      } else {
        effectiveState = rec.state || state;
      }
    } catch (error) {
      if (mustEnforceReconciliation) {
        process.stdout.write(
          JSON.stringify({
            decision: 'continue',
            reason:
              '[BRAIN COORDINATOR STOP GATE] State reconciliation failed (fail-closed); cannot verify audit quorum: ' +
              String(error?.message || error) +
              UI_ANTI_COLLAPSE_NOTE,
          }),
        );
        process.exit(0);
      }
    }
  }

  // Pillar A + B: evaluate persisted risk-derived audit obligation using the same frozen snapshot.
  const obEval = evaluateAuditObligationSatisfaction(effectiveState, pairConfig, effectiveSnap);
  if (obEval.active) {
    if (obEval.satisfied) {
      if (effectiveState.auditObligation && effectiveState.auditObligation.status !== 'satisfied') {
        updateStateLocked(convId, (s) => {
          if (s.auditObligation && s.auditObligation.obligation_id === obEval.obligation.obligation_id) {
            s.auditObligation.status = 'satisfied';
            return true;
          }
          return false;
        });
      }
      // If obligation covers mutations (bound to effectiveSnap.rev) or 0-write structural turn, release cleanly.
      // If there are unrepresented legacy mutations on top of a prompt-only obligation, fall through to legacy gate.
      if (obEval.obligation.source !== 'prompt' || (lastMut === 0 && lastProMut === 0)) {
        process.stdout.write('{}');
        process.exit(0);
      }
    } else {
      const consumedOverride = consumeHumanOverride({
        repoRoot: effectiveSnap?.root || '',
        revision: effectiveSnap?.rev || '',
        actions: ['mutation'],
      });
      if (consumedOverride) {
        process.stdout.write('{}');
        process.exit(0);
      }
      let snapshotNote = '';
      try {
        const fullPolicy = loadPolicy(effectiveSnap?.root || '');
        const frozenSnap = buildRankedAdaptersSnapshot({ policy: fullPolicy, health: loadHealth() });
        const effectiveExecutorId = fullPolicy?.roles?.executor || pairConfig.primaryBrain;
        const writerFamily = String(
          fullPolicy?.adapters?.[effectiveExecutorId]?.family ||
          pairConfig.families?.[effectiveExecutorId] ||
          pairConfig.families?.[pairConfig.primaryBrain] ||
          'google',
        );
        const quorumPick = selectTierMatchedQuorum({
          requiredTier: obEval.requiredTier,
          minFamilies: obEval.minFamilies,
          snapshot: frozenSnap,
          executorFamily: writerFamily,
        });
        const recAdapters = quorumPick.selected.map((a) => `${a.id}(${a.family})`).join(', ');
        snapshotNote = quorumPick.satisfied
          ? ` [snapshot=${frozenSnap.snapshot_id} recommended=${recAdapters}]`
          : ` [snapshot=${frozenSnap.snapshot_id} status=${quorumPick.status} — fewer than ${obEval.minFamilies} healthy independent families available; escalate to human without retrying unavailable adapters]`;
      } catch {
        snapshotNote = '';
      }
      const ob = obEval.obligation;
      const reason =
        `[BRAIN COORDINATOR STOP GATE] Blocked turn completion: persisted ${obEval.requiredTier} audit obligation ` +
        `(obligation_id=${ob.obligation_id}, policy_version=${ob.policy_version}, digest=${String(ob.evidence_digest || '').slice(0, 12)}) ` +
        `requires ${obEval.minFamilies} independent families at tier>=${obEval.requiredTier} ` +
        `(verified ${obEval.count}/${obEval.minFamilies}).${snapshotNote} ` +
        `Run \`agent-governor brain audit --tier ${obEval.requiredTier} --auditor <adapter>\` ` +
        `(or \`agent-governor brain council --symmetric\` for structural decisions) now and include the \`Brain Coordinator:\` traceability line.` +
        UI_ANTI_COLLAPSE_NOTE;
      process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
      process.exit(0);
    }
  }

  const view = getEffectiveAuditView(effectiveState, pairConfig, effectiveSnap, lastProMut);
  const needsAnyAudit = lastMut > view.lastAuditStep;
  const needsProAudit = lastProMut > 0 && !view.satisfied;
  const quorumHint = needsProAudit
    ? `Verified ${view.count}/${pairConfig.minIndependentVerifiers} independent families. Run agent-governor brain audit --auditor <adapter> for each missing family`
    : '';

  if (needsAnyAudit || needsProAudit) {
    const summary = state.lastMutationSummary || `step ${Math.max(lastMut, lastProMut)}`;
    const pinNote = view.strictProvider ? ` [strict provider=${view.strictProvider}]` : '';
    const tierHint = needsProAudit
      ? `${view.strictProvider === 'codex' ? 'codex-pro REQUIRED' : 'pro.yml REQUIRED (or codex-pro)'} (substantive write/mutation cannot be cleared by flash/reflex; lastProMutationStep=${lastProMut}, lastProAuditStep=${view.lastProAuditStep})`
      : `pro or reflex tier (lastMutationStep=${lastMut}, lastAuditStep=${view.lastAuditStep})`;
    const reason =
      `[BRAIN COORDINATOR STOP GATE] Blocked turn completion: substantive work detected (${summary}) ` +
      `without a qualifying cross-family audit${pinNote} (${tierHint}). ` +
      (quorumHint || `Run ${formatAuditorHint(pairConfig, needsProAudit)}`) +
      ' against the real files/diff now, ' +
      'reconcile any blockers, and include the `Brain Coordinator:` traceability line in your reply.' +
      UI_ANTI_COLLAPSE_NOTE;

    process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
    process.exit(0);
  }

  // Casebook reminders are handled non-blockingly in PreInvocation (ayudante-albanil.mjs)
  // so Stop never forces a redundant second LLM turn or duplicate UI output.
  process.stdout.write('{}');
} catch {
  process.stdout.write('{}');
}
