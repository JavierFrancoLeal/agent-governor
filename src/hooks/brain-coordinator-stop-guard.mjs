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
  readActivePairConfig,
  getEffectiveAuditView,
  shouldYieldForAuditor,
  isRoundCapFrozen,
  buildRoundCapEscalationCard,
} from './brain-coordinator-state.mjs';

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
          `Run a qualifying cross-family audit (${formatAuditorHint(pairConfig, true)}) now to re-establish verified state.`,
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
        reason: `[BRAIN COORDINATOR ROUND CAP] ${card.summary} Stop editing and present these 3 options to the human operator (5R): ${opts}`,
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
  const view = getEffectiveAuditView(state, pairConfig, effectiveSnap, lastProMut);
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
      'reconcile any blockers, and include the `Brain Coordinator:` traceability line in your reply. ' +
      'IMPORTANT (UI anti-collapse): Antigravity collapses every earlier message under "Worked for ..."; ' +
      'deliver the COMPLETE final user-facing answer in your post-audit reply, not just an audit addendum.';

    process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
    process.exit(0);
  }

  // Casebook reminders are handled non-blockingly in PreInvocation (ayudante-albanil.mjs)
  // so Stop never forces a redundant second LLM turn or duplicate UI output.
  process.stdout.write('{}');
} catch {
  process.stdout.write('{}');
}
