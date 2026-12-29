import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('C4-RED: shadow-scorecard v2 tracks falseEscalations, missedGovernanceGates, quotaStalls, and promotionReady gate', async () => {
  const { buildScorecard } = await import(path.join(REPO_ROOT, 'src/hooks/shadow-scorecard.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c4-sc-'));
  const logPath = path.join(tmpDir, 'shadow-router.jsonl');
  const now = new Date().toISOString();
  try {
    const records = [
      // Legacy v1 record must remain readable
      {
        schemaVersion: 'shadow-router.v1',
        type: 'shadow_outcome',
        timestamp: now,
        turnId: 't-v1',
        actualModelRaw: 'gemini-4-neon-medium',
        actualRank: 1,
        predictedTier: 'standard',
        predictedRank: 1,
        outcomeLabel: 'HUMAN_ALIGNED',
        observed: { turnCodeMutations: 0, turnProAudits: 0 },
      },
      // v2 false escalation ("misilazo a una mosca"): effectEvidence=none but turnProAudits=2
      {
        schemaVersion: 'shadow-router.v2',
        type: 'shadow_outcome',
        timestamp: now,
        turnId: 't-v2-false-esc',
        actualModelRaw: 'gemini-4-neon-medium',
        actualRank: 1,
        predictedTier: 'reflex',
        predictedRank: 0,
        effectEvidence: 'none',
        requiredTier: 'none',
        councilGateOutcome: 'not_required',
        quotaStallObserved: true,
        observed: { turnCodeMutations: 0, turnProAudits: 2 },
      },
      // v2 missed governance gate ("matamoscas contra una pared")
      {
        schemaVersion: 'shadow-router.v2',
        type: 'shadow_outcome',
        timestamp: now,
        turnId: 't-v2-missed-gate',
        actualModelRaw: 'gemini-4-neon-medium',
        actualRank: 1,
        predictedTier: 'standard',
        predictedRank: 1,
        effectEvidence: 'confirmed',
        requiredTier: 'frontier',
        councilGateOutcome: 'missed',
        quotaStallObserved: false,
        observed: { turnCodeMutations: 1, turnProAudits: 0 },
      },
    ];
    fs.writeFileSync(logPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const card = buildScorecard(logPath, { days: 7, minLabeledTurns: 1 });
    assert.equal(card.totalCompletedTurns, 3);
    assert.equal(card.calibration.v2LabeledTurns, 2);
    assert.equal(card.calibration.falseEscalations, 1);
    assert.equal(card.calibration.missedGovernanceGates, 1);
    assert.equal(card.calibration.quotaStalls, 1);
    // Promotion MUST be blocked whenever missedGovernanceGates > 0
    assert.equal(card.calibration.promotionReady, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C4-RED: shadow-router rotates log file when exceeding maxBytes', async () => {
  const { rotateLogIfNeeded } = await import(path.join(REPO_ROOT, 'src/hooks/shadow-router.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c4-rot-'));
  const logPath = path.join(tmpDir, 'shadow-router.jsonl');
  try {
    fs.writeFileSync(logPath, 'x'.repeat(2048), 'utf8');
    const rotated = rotateLogIfNeeded(logPath, { maxBytes: 1024 });
    assert.ok(rotated, 'expected rotation path when file exceeds maxBytes');
    assert.equal(fs.existsSync(rotated), true);
    assert.equal(fs.existsSync(logPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C4-RED: CLI `agent-governor brain shadow-report --json` runs cleanly at 0 tokens', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c4-cli-'));
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'src/cli.mjs'), 'brain', 'shadow-report', '--dir', tmpDir, '--json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.totalCompletedTurns, 0);
    assert.ok(parsed.calibration && typeof parsed.calibration.promotionReady === 'boolean');
    assert.equal(parsed.calibration.missedGovernanceGates, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C4-R2: rotated log (.1) still preserves missedGovernanceGates so rotation cannot enable premature promotion', async () => {
  const { buildScorecard } = await import(path.join(REPO_ROOT, 'src/hooks/shadow-scorecard.mjs'));
  const { rotateLogIfNeeded } = await import(path.join(REPO_ROOT, 'src/hooks/shadow-router.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c4-rot-pres-'));
  const logPath = path.join(tmpDir, 'shadow-router.jsonl');
  const now = new Date().toISOString();
  try {
    const missed = {
      schemaVersion: 'shadow-router.v2',
      type: 'shadow_outcome',
      timestamp: now,
      turnId: 't-missed',
      effectEvidence: 'confirmed',
      councilGateOutcome: 'missed',
      observed: { turnCodeMutations: 1, turnProAudits: 0 },
    };
    fs.writeFileSync(logPath, JSON.stringify(missed) + '\n', 'utf8');
    rotateLogIfNeeded(logPath, { maxBytes: 10 });
    const clean = {
      schemaVersion: 'shadow-router.v2',
      type: 'shadow_outcome',
      timestamp: now,
      turnId: 't-clean',
      effectEvidence: 'none',
      councilGateOutcome: 'not_required',
      observed: { turnCodeMutations: 0, turnProAudits: 0 },
    };
    fs.writeFileSync(logPath, JSON.stringify(clean) + '\n', 'utf8');
    const card = buildScorecard(logPath, { days: 7, minLabeledTurns: 1 });
    assert.equal(card.calibration.missedGovernanceGates, 1);
    assert.equal(card.calibration.promotionReady, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C4-R3: double rotation preserves missedGovernanceGates (F06) and unlabeled v2 records cannot satisfy promotionReady (F07)', async () => {
  const { buildScorecard } = await import(path.join(REPO_ROOT, 'src/hooks/shadow-scorecard.mjs'));
  const { rotateLogIfNeeded } = await import(path.join(REPO_ROOT, 'src/hooks/shadow-router.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c4-f06-'));
  const logPath = path.join(tmpDir, 'shadow-router.jsonl');
  const now = new Date().toISOString();
  try {
    // 1st log: missed gate -> rotate
    fs.writeFileSync(logPath, JSON.stringify({
      schemaVersion: 'shadow-router.v2', type: 'shadow_outcome', timestamp: now, turnId: 't1',
      effectEvidence: 'confirmed', councilGateOutcome: 'missed', observed: { turnCodeMutations: 1, turnProAudits: 0 },
    }) + '\n', 'utf8');
    rotateLogIfNeeded(logPath, { maxBytes: 10 });
    // 2nd log: clean -> rotate again (must NOT overwrite first rotated file!)
    fs.writeFileSync(logPath, JSON.stringify({
      schemaVersion: 'shadow-router.v2', type: 'shadow_outcome', timestamp: now, turnId: 't2',
      effectEvidence: 'none', councilGateOutcome: 'not_required', observed: { turnCodeMutations: 0, turnProAudits: 0 },
    }) + '\n', 'utf8');
    rotateLogIfNeeded(logPath, { maxBytes: 10 });
    // 3rd log: unlabeled v2 record (no effectEvidence / councilGateOutcome)
    fs.writeFileSync(logPath, JSON.stringify({
      schemaVersion: 'shadow-router.v2', type: 'shadow_outcome', timestamp: now, turnId: 't3',
    }) + '\n', 'utf8');
    const card = buildScorecard(logPath, { days: 7, minLabeledTurns: 1 });
    assert.equal(card.calibration.missedGovernanceGates, 1);
    assert.equal(card.calibration.v2LabeledTurns, 2, 'unlabeled v2 record must not increment v2LabeledTurns');
    assert.equal(card.calibration.promotionReady, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
