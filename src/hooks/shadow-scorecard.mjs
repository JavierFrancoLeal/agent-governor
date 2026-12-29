#!/usr/bin/env node
// shadow-scorecard — On-demand Stratum-0 analyzer for Modo Sombra v1 (~/.gemini/config/telemetry/shadow-router.jsonl).
// Strictly separates falsifiable ground-truth metrics from unverified counterfactual candidates.
// Zero external dependencies (Node.js >= 18).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export function parseArgs(argv) {
  const opts = {
    days: 7,
    json: false,
    dir:
      process.env.SHADOW_ROUTER_DIR && process.env.SHADOW_ROUTER_DIR.trim()
        ? path.resolve(process.env.SHADOW_ROUTER_DIR.trim())
        : path.join(os.homedir(), '.gemini', 'config', 'telemetry'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') {
      opts.json = true;
    } else if (a === '--days' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n > 0) opts.days = n;
      i += 1;
    } else if (a === '--dir' && argv[i + 1]) {
      opts.dir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

export function normalizeTier(tier) {
  return tier === 'habit' || tier === 'neocortex' ? 'standard' : tier;
}

export function buildScorecard(logPath, { days = 7, nowMs = Date.now(), minLabeledTurns = 30 } = {}) {
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
  const predictions = new Map();
  const outcomesByTurn = new Map();

  const logCandidates = [];
  const logDir = path.dirname(logPath);
  const logBase = path.basename(logPath);
  if (fs.existsSync(logDir)) {
    try {
      const rotated = fs
        .readdirSync(logDir)
        .filter((name) => name === `${logBase}.1` || name.startsWith(`${logBase}.rot.`))
        .sort()
        .map((name) => path.join(logDir, name));
      logCandidates.push(...rotated);
    } catch {
      // ignore unreadable dir
    }
  }
  logCandidates.push(logPath);
  for (const candidatePath of logCandidates) {
    if (!fs.existsSync(candidatePath)) continue;
    const raw = fs.readFileSync(candidatePath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(rec.timestamp || '');
      if (Number.isFinite(ts) && ts < cutoffMs) continue;
      if (rec.type === 'shadow_prediction' && rec.turnId) {
        predictions.set(rec.turnId, rec);
      } else if (rec.type === 'shadow_outcome' && rec.turnId) {
        // Deduplicate by turnId (guards against concurrent Stop races)
        if (!outcomesByTurn.has(rec.turnId)) {
          outcomesByTurn.set(rec.turnId, rec);
        }
      }
    }
  }

  const outcomes = [...outcomesByTurn.values()];
  const byActualModel = {};
  const byPredictedTier = {};
  const falsifiableCounts = {
    HUMAN_ALIGNED: 0,
    HUMAN_FRICTION_OBSERVED: 0,
    HUMAN_ESCALATED_NEXT_TURN: 0,
    HUMAN_DEESCALATED_NEXT_TURN: 0,
  };
  const heuristicActivityCounts = {
    SHADOW_ACTIVITY_UNDERPREDICTED: 0,
  };
  const counterfactualCounts = {
    LOW_OBSERVED_COMPLEXITY_FRONTIER: 0,
    SHADOW_OVERPREDICTED_CANDIDATE: 0,
    HUMAN_HIGHER_THAN_SHADOW: 0,
    HUMAN_LOWER_THAN_SHADOW_NO_FRICTION: 0,
    AUTO_OR_UNCLASSIFIED: 0,
  };
  const underpredictedSignals = {};
  const calibrationCounts = {
    v2LabeledTurns: 0,
    falseEscalations: 0,
    missedGovernanceGates: 0,
    quotaStalls: 0,
    unknownEffectTurns: 0,
  };

  for (const pred of predictions.values()) {
    if (pred.humanEscalatedFromPrevTurn) falsifiableCounts.HUMAN_ESCALATED_NEXT_TURN += 1;
    if (pred.humanDeescalatedFromPrevTurn) falsifiableCounts.HUMAN_DEESCALATED_NEXT_TURN += 1;
  }

  let comparableTurns = 0;
  for (const out of outcomes) {
    const modelKey = out.actualModelRaw || 'unknown';
    byActualModel[modelKey] = (byActualModel[modelKey] || 0) + 1;
    const tierKey = normalizeTier(out.predictedTier) || 'unknown';
    byPredictedTier[tierKey] = (byPredictedTier[tierKey] || 0) + 1;

    // Orthogonal human-vs-shadow alignment (never masked by counterfactual outcomeLabel)
    const isComparable = out.actualRank !== null && out.actualRank !== undefined;
    if (isComparable) {
      comparableTurns += 1;
      const aligned =
        typeof out.humanShadowAligned === 'boolean'
          ? out.humanShadowAligned
          : Number(out.actualRank) === Number(out.predictedRank);
      if (aligned) falsifiableCounts.HUMAN_ALIGNED += 1;
    }

    if (out.frictionObserved || out.outcomeLabel === 'HUMAN_FRICTION_OBSERVED') {
      falsifiableCounts.HUMAN_FRICTION_OBSERVED += 1;
    }

    if (out.outcomeLabel === 'SHADOW_ACTIVITY_UNDERPREDICTED' || out.outcomeLabel === 'SHADOW_UNDERPREDICTED') {
      heuristicActivityCounts.SHADOW_ACTIVITY_UNDERPREDICTED += 1;
      const tags = Array.isArray(out.signalTags) && out.signalTags.length > 0 ? out.signalTags : ['no_signal_tag'];
      for (const t of tags) {
        underpredictedSignals[t] = (underpredictedSignals[t] || 0) + 1;
      }
    } else if (out.outcomeLabel in counterfactualCounts) {
      counterfactualCounts[out.outcomeLabel] += 1;
    }

    if (out.councilGateOutcome === 'missed') {
      calibrationCounts.missedGovernanceGates += 1;
    }
    if (out.quotaStallObserved) {
      calibrationCounts.quotaStalls += 1;
    }
    const validEffect = out.effectEvidence === 'none' || out.effectEvidence === 'confirmed' || out.effectEvidence === 'unknown';
    const validGate =
      out.councilGateOutcome === 'not_required' ||
      out.councilGateOutcome === 'approved' ||
      out.councilGateOutcome === 'blocked' ||
      out.councilGateOutcome === 'missed';
    if (validEffect && validGate) {
      calibrationCounts.v2LabeledTurns += 1;
      if (out.effectEvidence === 'none' && Number(out.observed?.turnProAudits || 0) > 0) {
        calibrationCounts.falseEscalations += 1;
      }
      if (out.effectEvidence === 'unknown') {
        calibrationCounts.unknownEffectTurns += 1;
      }
    }
  }

  const totalCompletedTurns = outcomes.length;
  const underpredictionRate =
    totalCompletedTurns > 0
      ? Number(((heuristicActivityCounts.SHADOW_ACTIVITY_UNDERPREDICTED / totalCompletedTurns) * 100).toFixed(1))
      : 0;
  const alignmentRate =
    comparableTurns > 0 ? Number(((falsifiableCounts.HUMAN_ALIGNED / comparableTurns) * 100).toFixed(1)) : 0;

  const minReq = Math.max(1, Number(minLabeledTurns) || 30);
  const promotionReady =
    calibrationCounts.missedGovernanceGates === 0 &&
    calibrationCounts.v2LabeledTurns >= minReq;

  return {
    schemaVersion: 'shadow-scorecard.v2',
    windowDays: days,
    logPath,
    totalPredictions: predictions.size,
    totalCompletedTurns,
    comparableTurns,
    byActualModel,
    byPredictedTier,
    falsifiable: {
      ...falsifiableCounts,
      humanAlignmentRatePct: alignmentRate,
    },
    heuristicActivity: {
      note: 'Observed tool/mutation activity exceeded predicted floor (heuristic floor, not proof of model failure).',
      ...heuristicActivityCounts,
      activityUnderpredictionRatePct: underpredictionRate,
      underpredictedSignals,
    },
    unverifiedCounterfactuals: {
      note: 'Observable complexity only — NEVER proves an unchosen cheaper model would have matched quality.',
      ...counterfactualCounts,
    },
    calibration: {
      ...calibrationCounts,
      minLabeledTurns: minReq,
      promotionReady,
      promotionRule: 'missedGovernanceGates === 0 && v2LabeledTurns >= minLabeledTurns',
    },
  };
}

export function formatScorecardText(card) {
  const lines = [];
  lines.push(`=== Modo Sombra v1 — Shadow Scorecard (last ${card.windowDays}d) ===`);
  lines.push(`Log: ${card.logPath}`);
  lines.push(`Turns: ${card.totalCompletedTurns} completed (${card.totalPredictions} predictions)`);
  lines.push('');
  lines.push('[A] FALSIFIABLE REALITY METRICS (Proven Observations)');
  lines.push(`  - HUMAN_ALIGNED (shadow == human): ${card.falsifiable.HUMAN_ALIGNED}/${card.comparableTurns} (${card.falsifiable.humanAlignmentRatePct}%)`);
  lines.push(`  - HUMAN_FRICTION_OBSERVED:         ${card.falsifiable.HUMAN_FRICTION_OBSERVED}`);
  lines.push(`  - Manual escalations next turn:    ${card.falsifiable.HUMAN_ESCALATED_NEXT_TURN}`);
  lines.push(`  - Manual de-escalations next turn: ${card.falsifiable.HUMAN_DEESCALATED_NEXT_TURN}`);
  lines.push('');
  lines.push('[B] HEURISTIC ACTIVITY SIGNALS (Activity Exceeded Predicted Floor)');
  lines.push(`  Note: ${card.heuristicActivity.note}`);
  lines.push(`  - SHADOW_ACTIVITY_UNDERPREDICTED:  ${card.heuristicActivity.SHADOW_ACTIVITY_UNDERPREDICTED} (${card.heuristicActivity.activityUnderpredictionRatePct}%)`);
  lines.push('');
  lines.push('[C] UNVERIFIED COUNTERFACTUAL CANDIDATES (Human Judgment Required)');
  lines.push(`  Note: ${card.unverifiedCounterfactuals.note}`);
  lines.push(`  - LOW_OBSERVED_COMPLEXITY_FRONTIER: ${card.unverifiedCounterfactuals.LOW_OBSERVED_COMPLEXITY_FRONTIER}`);
  lines.push(`  - HUMAN_HIGHER_THAN_SHADOW:         ${card.unverifiedCounterfactuals.HUMAN_HIGHER_THAN_SHADOW}`);
  lines.push(`  - SHADOW_OVERPREDICTED_CANDIDATE:   ${card.unverifiedCounterfactuals.SHADOW_OVERPREDICTED_CANDIDATE}`);
  lines.push(`  - AUTO_OR_UNCLASSIFIED:             ${card.unverifiedCounterfactuals.AUTO_OR_UNCLASSIFIED}`);
  lines.push('');
  lines.push('[D] ACTUAL MODELS USED BY HUMAN');
  const modelEntries = Object.entries(card.byActualModel).sort((a, b) => b[1] - a[1]);
  if (modelEntries.length === 0) {
    lines.push('  (no completed turns recorded yet)');
  } else {
    for (const [m, count] of modelEntries) {
      lines.push(`  - ${m}: ${count}`);
    }
  }
  return lines.join('\n');
}

export function formatScorecardMarkdown(card) {
  const lines = [];
  lines.push(`# Modo Sombra v1 — Shadow Scorecard (last ${card.windowDays}d)`);
  lines.push('');
  lines.push(`- **Updated:** ${new Date().toISOString()}`);
  lines.push(`- **Completed turns:** ${card.totalCompletedTurns} (${card.totalPredictions} predictions)`);
  lines.push('');
  lines.push('## A. Falsifiable Reality Metrics (Proven Observations)');
  lines.push(`- **Human == Shadow alignment:** ${card.falsifiable.HUMAN_ALIGNED}/${card.comparableTurns} (${card.falsifiable.humanAlignmentRatePct}%)`);
  lines.push(`- **Observed friction turns:** ${card.falsifiable.HUMAN_FRICTION_OBSERVED}`);
  lines.push(`- **Manual escalations (next turn):** ${card.falsifiable.HUMAN_ESCALATED_NEXT_TURN}`);
  lines.push(`- **Manual de-escalations (next turn):** ${card.falsifiable.HUMAN_DEESCALATED_NEXT_TURN}`);
  lines.push('');
  lines.push('## B. Heuristic Activity Signals');
  lines.push(`> ${card.heuristicActivity.note}`);
  lines.push(`- **SHADOW_ACTIVITY_UNDERPREDICTED:** ${card.heuristicActivity.SHADOW_ACTIVITY_UNDERPREDICTED} (${card.heuristicActivity.activityUnderpredictionRatePct}%)`);
  lines.push('');
  lines.push('## C. Unverified Counterfactual Candidates (Human Judgment Required)');
  lines.push(`> ${card.unverifiedCounterfactuals.note}`);
  lines.push(`- **LOW_OBSERVED_COMPLEXITY_FRONTIER:** ${card.unverifiedCounterfactuals.LOW_OBSERVED_COMPLEXITY_FRONTIER}`);
  lines.push(`- **HUMAN_HIGHER_THAN_SHADOW:** ${card.unverifiedCounterfactuals.HUMAN_HIGHER_THAN_SHADOW}`);
  lines.push(`- **SHADOW_OVERPREDICTED_CANDIDATE:** ${card.unverifiedCounterfactuals.SHADOW_OVERPREDICTED_CANDIDATE}`);
  lines.push(`- **AUTO_OR_UNCLASSIFIED:** ${card.unverifiedCounterfactuals.AUTO_OR_UNCLASSIFIED}`);
  lines.push('');
  lines.push('## D. Actual Models Used by Human');
  const modelEntries = Object.entries(card.byActualModel).sort((a, b) => b[1] - a[1]);
  if (modelEntries.length === 0) {
    lines.push('- *(no completed turns recorded yet)*');
  } else {
    for (const [m, count] of modelEntries) {
      lines.push(`- \`${m}\`: ${count}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: shadow-scorecard [--days N] [--json] [--dir PATH]\n' +
        'Reads Modo Sombra v1 JSONL telemetry and prints falsifiable vs counterfactual metrics.\n',
    );
    return;
  }
  const logPath = path.join(opts.dir, 'shadow-router.jsonl');
  const card = buildScorecard(logPath, { days: opts.days });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(card, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatScorecardText(card)}\n`);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
