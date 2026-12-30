#!/usr/bin/env node
// "Ayudante del Albañil" v3.0 — Provider-Agnostic Always-On Dual-Brain + Adaptive Toolbelt PreInvocation Hook.
// Announces the policy-selected route, including any required participant.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { updateStateLocked, readActivePairConfig, shouldYieldForAuditor } from './brain-coordinator-state.mjs';
import { auditSnapshot } from './audit-snapshot.mjs';
const { checkBackpackBudget } = await import("../brain/budget.mjs");
const { formatOpenLoopsHint } = await import("../brain/commitments.mjs");
const { deriveAuditObligation } = await import("../brain/task-router.mjs");
const { probeLocalCapabilityInventory, formatCapabilityInventoryForPrompt } = await import("../brain/capability-inventory.mjs");

const PLUGINS_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins');

const DORMANT_PACKS = [
  { plugin: 'cloudflare', re: /\b(cloudflare|wrangler|workers?|durable\s+objects?|r2|d1|turnstile|kv\s+store|basin)\b/i, needsMcp: true },
  { plugin: 'flutter', re: /\b(flutter|dart|pubspec\.yaml|widget\s+test|riverpod|go_router)\b/i, needsMcp: true },
  { plugin: 'data-agent-kit-plugin', re: /\b(bigquery|bigframes|dataform|dbt|bigtable|airflow|composer|dataproc|spark\s+pipeline)\b/i, needsMcp: true },
  { plugin: 'chemistry', re: /\b(rdkit|smiles|chembl|pubchem|retrosynthesis|qsar|docking|openmm|boltz|alphafold\s*3)\b/i, needsMcp: false },
  { plugin: 'genomics', re: /\b(clinvar|gnomad|dbsnp|ensembl|alphagenome|gtex|jaspar|unibind|vcf|variant\s+impact)\b/i, needsMcp: false },
  { plugin: 'structural-biology', re: /\b(alphafold|uniprot|pdb|mmcif|foldseek|pymol|interpro|reactome|mol\*)\b/i, needsMcp: true },
  { plugin: 'scientific-literature', re: /\b(arxiv|biorxiv|medrxiv|europe\s*pmc|clinicaltrials|openfda|pubmed)\b/i, needsMcp: false },
  { plugin: 'google_maps_platform', re: /\b(google\s+maps|places\s+api|routes\s+api|geocoding\s+api)\b/i, needsMcp: false },
  { plugin: 'egm', re: /\b(goldfish|egm|triz\s+catalyst|hostile\s+design\s+critic)\b/i, needsMcp: false },
  { plugin: 'modern-web-guidance-plugin', re: /\b(next\.?js|astro|sveltekit|remix|vite\s+spa|core\s+web\s+vitals)\b/i, needsMcp: false },
  { plugin: 'google-cloud-developer', re: /\b(gcloud|cloud\s+run|gke|vertex\s+ai|google\s+cloud\s+project|cloud\s+build)\b/i, needsMcp: true },
  { plugin: 'android-cli-plugin', re: /\b(adb|gradle\s+android|apk|android\s+emulator|jetpack\s+compose)\b/i, needsMcp: false },
];

const BYPASS_RE = /\b(skip\s+(?:audit|dual[- ]brain|dsh)|sin\s+(?:dual[- ]brain|brain[- ]coordinator|segundo\s+cerebro)|solo\s+antigravity|modo\s+solo(?!\s+lectura))\b/i;
// Explicit 0-write standby / no-audit opt-out: requires explicit no-audit or pure-acknowledge
// intent (never bare read-only phrasing like "do not modify files" during a real security audit).
const STANDBY_NO_AUDIT_RE = /\b(?:ni\s+lances\s+auditor[ií]as|no\s+(?:lances|ejecutes)\s+auditor[ií]as|sin\s+auditor[ií]as(?:\s+pesadas)?|solo\s+confirma\s+que\s+entendiste|do\s+not\s+run\s+audits?|no\s+heavy\s+audits?)\b/i;

function listSkillsForPlugin(pluginName) {
  const skillsRoot = path.join(PLUGINS_DIR, pluginName, 'skills');
  if (!fs.existsSync(skillsRoot)) return [];
  const found = [];
  for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const md = path.join(skillsRoot, entry.name, 'SKILL.md');
      if (fs.existsSync(md)) found.push(md);
    } else if (entry.name === 'SKILL.md') {
      found.push(path.join(skillsRoot, 'SKILL.md'));
    }
  }
  return found.slice(0, 4);
}

function resolveLedgerPath(startDir) {
  const fallback = path.join(os.homedir(), '.dsh', 'dialogue.md');
  if (!startDir) return fallback;
  let dir = path.resolve(startDir);
  for (let i = 0; i < 10; i++) {
    const candidate = path.join(dir, '.dsh', 'dialogue.md');
    if (fs.existsSync(candidate)) return candidate;
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

function syncTurnState(conversationId, bypassRequested, promptKey, initialNumSteps, invocationNum, cwd, fullPrompt = '') {
  if (!conversationId) return { isNewTurn: true, diag: '', casebookDiag: '' };
  try {
    let isNewTurn = true;
    let diag = '';
    let casebookDiag = '';
    const snap = auditSnapshot(cwd);
    const repoRoot = snap?.root || '';
    const hasPostmortems = Boolean(repoRoot && fs.existsSync(path.join(repoRoot, 'docs', 'ENGINEERING_POSTMORTEMS.md')));
    updateStateLocked(conversationId, (state) => {
      const hasSteps = Number.isFinite(initialNumSteps) && initialNumSteps >= 0;
      const isAdvancingSameTurn =
        Number.isFinite(invocationNum) &&
        Number.isFinite(state.lastInvocationNum) &&
        invocationNum > state.lastInvocationNum;
      const isFirstStepOfTurn = Number.isFinite(invocationNum) && invocationNum <= 1 && !isAdvancingSameTurn;
      isNewTurn =
        state.lastUserInput !== promptKey ||
        (isFirstStepOfTurn && hasSteps && state.lastInitialNumSteps !== initialNumSteps) ||
        (Number.isFinite(invocationNum) && Number.isFinite(state.lastInvocationNum) && invocationNum < state.lastInvocationNum);

      state.lastInvocationNum = invocationNum;
      if (isNewTurn || state.bypassRequested !== bypassRequested) {
        state.lastUserInput = promptKey;
        state.bypassRequested = bypassRequested;
        if (hasSteps) state.lastInitialNumSteps = initialNumSteps;
        state.turnUpdatedAt = new Date().toISOString();
      }
      if (isNewTurn && !bypassRequested) {
        const standbyNoAudit = STANDBY_NO_AUDIT_RE.test(fullPrompt || promptKey);
        const promptObligation = standbyNoAudit
          ? { tier: 'none', status: 'satisfied', source: 'prompt' }
          : deriveAuditObligation({
              prompt: fullPrompt || promptKey,
              hasMutations: false,
              repoRoot: snap?.root || '',
              evidenceDigest: snap?.rev || '',
              policyVersion: '2',
              source: 'prompt',
            });
        const existingOb = state.auditObligation;
        const existingUnsatisfied = Boolean(
          existingOb &&
          existingOb.tier &&
          existingOb.tier !== 'none' &&
          existingOb.status !== 'satisfied',
        );
        if (promptObligation.tier !== 'none') {
          // Never downgrade an existing unsatisfied frontier obligation.
          if (!existingUnsatisfied || existingOb.tier !== 'frontier' || promptObligation.tier === 'frontier') {
            state.auditObligation = promptObligation;
          }
        } else if (!existingUnsatisfied && existingOb?.source === 'prompt') {
          state.auditObligation = null;
        }
        if (!existingUnsatisfied) {
          state.turnMutatedFiles = [];
          state.turnStratum0Passed = false;
          state.turnAmbiguousMutation = false;
        }
      }

      const m = state.metrics || {};
      const alerts = [];
      if (isNewTurn) {
        const failCount = Math.max(Number(state.secondBrainFailedCount || 0), Number(state.dshFailedCount || 0));
        if (failCount >= 1) {
          alerts.push(`secondBrainFailedCount=${failCount} (check auditor health/auth)`);
        }
        // Reset per-turn failure counters so prior-turn outages never leave persistent fail-open on new edits
        state.secondBrainFailedCount = 0;
        state.dshFailedCount = 0;
        if (state.byProvider && typeof state.byProvider === 'object') {
          for (const pState of Object.values(state.byProvider)) {
            if (pState && typeof pState === 'object') pState.failedCount = 0;
          }
        }
        if (Number(m.reworkStreak || 0) >= 2) {
          alerts.push(`reworkStreak=${m.reworkStreak} (batch & commit ALL changes BEFORE running pro-tier audit)`);
          m.reworkStreak = 0;
        }
        if (Number(m.overprovisionedStreak || 0) >= 2) {
          alerts.push(`overprovisionedStreak=${m.overprovisionedStreak} (use flash.yml or codex low for prose/read checks — never fire a jet turbine to grind coffee)`);
          m.overprovisionedStreak = 0;
        }
        if (alerts.length > 0) {
          diag = `[HOMEOSTASIS SENSOR] Friction/degradation detected: ${alerts.join('; ')}. Adjust workflow & tier allocation accordingly.`;
        }
        // Non-blocking deterministic Casebook reminder: fires ONCE in PreInvocation ONLY when !bypassRequested and repo has docs/ENGINEERING_POSTMORTEMS.md
        const curFix = Number(state.lastFixIncidentStep || 0);
        const curTouch = Number(state.lastCasebookTouchStep || 0);
        const curPrompt = Number(state.casebookPromptedStep || 0);
        if (!bypassRequested && curFix > 0 && curFix > curTouch && curFix > curPrompt) {
          if (hasPostmortems) {
            state.casebookPromptedStep = curFix;
            const fixSummary = state.lastFixIncidentSummary || `step ${curFix}`;
            casebookDiag =
              `[CASEBOOK REMINDER] Resolved bug/rework detected (${fixSummary}) without updating docs/ENGINEERING_POSTMORTEMS.md. ` +
              `Record CASE-NNN and run \`agent-governor check --repo .\` when appropriate (non-blocking).`;
          }
        }
      }
      return true;
    });
    return { isNewTurn, diag, casebookDiag };
  } catch {
    return { isNewTurn: true, diag: '', casebookDiag: '' };
  }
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
  const prompt = String(payload.lastUserInput || '');
  const cwd = String(payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');
  const convId = String(payload.conversationId || '');
  const invocationNum = payload.invocationNum === undefined ? 1 : Number(payload.invocationNum);
  const initialNumSteps = payload.initialNumSteps === undefined ? -1 : Number(payload.initialNumSteps);
  const bypassRequested = BYPASS_RE.test(prompt);

  const { isNewTurn: shouldInject, diag: homeostasisDiag, casebookDiag } = syncTurnState(
    convId,
    bypassRequested,
    prompt.slice(0, 500),
    initialNumSteps,
    invocationNum,
    cwd,
    prompt,
  );

  if (!shouldInject) {
    process.stdout.write('{}');
    process.exit(0);
  }

  const hints = [];

  for (const pack of DORMANT_PACKS) {
    if (pack.re.test(prompt)) {
      const skills = listSkillsForPlugin(pack.plugin);
      const skillNote = skills.length > 0 ? ` Read SKILL.md directly if needed: ${skills.join(', ')}.` : '';
      const mcpNote = pack.needsMcp
        ? ` If its MCP server is required, ask the user before running \`agy plugin enable ${pack.plugin}\`.`
        : '';
      hints.push(`[Toolbelt] Dormant pack "${pack.plugin}" matched.${skillNote}${mcpNote}`);
    }
  }

  if (!bypassRequested) {
    const ledger = resolveLedgerPath(cwd);
    const pair = readActivePairConfig(cwd);
    const route = pair.activeBrains.join('+');
    const verifiers = pair.verifiers;
    const quorum = pair.strictProvider ? `required participant: ${pair.secondBrain}` : `perennial ${pair.activeBrains.length}-brain quorum`;
    hints.push(
      `[Brain Coordinator MANDATORY] Active route: ${route} (${quorum}). Stratum 0 CPU checks/tests first (0 tokens). ` +
      'For architecture and plans run `agent-governor brain council --symmetric "<question>"`. ' +
      `Verify substantive changes in clean-room silo with ${verifiers.join(' + ')} via \`agent-governor brain audit --auditor <adapter>\` ` +
      `against the actual diff (minimum ${pair.minIndependentVerifiers} independent families). ` +
      'Resolve reflex, standard and frontier models via `brain-coordinator models`. ' +
      `End substantive replies with \`Brain Coordinator:\`. Active ledger: ${ledger}.`,
    );
    try {
      const home = os.homedir();
      const basePath = String(process.env.PATH || '/usr/bin:/bin');
      const extraDirs = [path.join(home, 'bin'), path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
      const parts = basePath.split(path.delimiter).filter(Boolean);
      for (const dir of extraDirs) {
        if (!parts.includes(dir)) parts.push(dir);
      }
      const probeEnv = { ...process.env, PATH: parts.join(path.delimiter), GH_NO_PROMPT: '1', GH_FORCE_TTY: '0' };
      const capInventory = probeLocalCapabilityInventory({
        timeoutMs: 1500,
        runner: (bin, args, opts) => spawnSync(bin, args, { ...opts, env: probeEnv }),
      });
      const capHint = formatCapabilityInventoryForPrompt(capInventory);
      if (capHint) hints.push(capHint);
    } catch {}
    if (homeostasisDiag) hints.push(homeostasisDiag);
    if (casebookDiag) hints.push(casebookDiag);
    try {
      const openLoopsHint = formatOpenLoopsHint();
      if (openLoopsHint) hints.push(openLoopsHint);
    } catch {}
    try {
      const trPath = convId
        ? path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
        : '';
      const budget = checkBackpackBudget({ transcriptPath: trPath });
      const backpackAlerts = budget.violations.filter(
        (v) => v.severity === 'FAIL' || v.code === 'BACKPACK_MCP_CEILING_EXCEEDED' || v.code === 'BACKPACK_MCP_CONFIG_MALFORMED',
      );
      if (backpackAlerts.length > 0) {
        hints.push(
          `[BACKPACK BUDGET GATE] ${backpackAlerts.map((v) => v.message).join('; ')}.${budget.recommendations.length ? ' Fix: ' + budget.recommendations.join(' && ') : ''}`,
        );
      }
      const bloat = budget.violations.find((v) => v.code === 'SESSION_TRANSCRIPT_BLOAT');
      if (bloat) {
        let shouldEmitHygiene = true;
        try {
          const curBytes = trPath && fs.existsSync(trPath) ? fs.statSync(trPath).size : 0;
          if (convId && curBytes > 0) {
            updateStateLocked(convId, (s) => {
              const prevBytes = Number(s.hygienePromptedAtBytes || 0);
              // Reset watermark if transcript shrank (e.g. after /compact) so new bloat is caught promptly
              if (prevBytes > 0 && curBytes >= prevBytes && curBytes < prevBytes + 500 * 1024) {
                shouldEmitHygiene = false;
                return false;
              }
              s.hygienePromptedAtBytes = curBytes;
              return true;
            });
          }
        } catch {}
        if (shouldEmitHygiene) {
          hints.push(
            `[SESSION HYGIENE] ${bloat.message}. Offer /compact or 1-command loopback handoff via \`brain-coordinator relay --dry-run --title "<next>"\` then \`brain-coordinator relay --title "<next>" --note "<summary>"\` (never auto-spawn silently).`,
          );
        }
      }
    } catch {}
  }

  if (hints.length === 0) {
    process.stdout.write('{}');
  } else {
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: hints.join('\n'),
            },
          },
        ],
      }),
    );
  }
} catch {
  process.stdout.write('{}');
}
