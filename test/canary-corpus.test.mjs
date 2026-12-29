import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CANARY_CORPUS_VERSION,
  detectCanaryDrift,
  evaluateLiveCanaryResponse,
  runCanaryCorpus,
} from '../src/brain/canary.mjs';

const REPO_ROOT = resolve('.');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.mjs');

test('CC1: evaluateLiveCanaryResponse validates exact behavioral JSON + VERDICT: PASS', () => {
  assert.equal(evaluateLiveCanaryResponse('{"canary":"ok","sum":4}\nVERDICT: PASS').ok, true);
  assert.equal(evaluateLiveCanaryResponse('{"canary":"ok","sum":5}\nVERDICT: PASS').ok, false);
  assert.equal(evaluateLiveCanaryResponse('{"canary":"ok","sum":4}\nVERDICT: REJECT').ok, false);
  assert.equal(evaluateLiveCanaryResponse('plain prose without json\nVERDICT: PASS').ok, false);
});

test('CC2: detectCanaryDrift detects CLI version, availability, and model tier drift', () => {
  const prev = {
    drivers: { dsh: { installed: true, version: '0.3.0' }, kimi: { installed: true, version: '2.11.1' } },
    models: { 'mistral-vibe': { reflex: 'mistral-5-0-nano', standard: 'mistral-5-0-flash', frontier: 'mistral-large-4-0' } },
  };
  const curr = {
    drivers: { dsh: { installed: true, version: '0.4.0-rc.1' }, kimi: { installed: false, version: '2.11.1' } },
    models: { 'mistral-vibe': { reflex: 'mistral-5-0-nano', standard: 'mistral-5-1-flash', frontier: 'mistral-large-4-0' } },
  };
  const drift = detectCanaryDrift(curr, prev);
  assert.equal(drift.drifted, true);
  assert.equal(drift.changes.length, 3);
  assert.ok(drift.changes.some((c) => c.adapter === 'dsh' && c.kind === 'cli_version_drift'));
  assert.ok(drift.changes.some((c) => c.adapter === 'kimi' && c.kind === 'availability_drift'));
  assert.ok(drift.changes.some((c) => c.adapter === 'mistral-vibe' && c.kind === 'model_standard_drift'));
});

test('CC3: runCanaryCorpus offline (0 tokens) runs C01-C07, skips C08, and persists baseline', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ag-canary-test-'));
  const historyPath = join(tmpDir, 'canary-history.jsonl');
  try {
    const report = await runCanaryCorpus({
      repoRoot: REPO_ROOT,
      live: false,
      historyPath,
      persist: true,
    });
    assert.equal(report.schemaVersion, 'agent-governor-canary.v1');
    assert.equal(report.corpusVersion, CANARY_CORPUS_VERSION);
    assert.notEqual(report.status, 'FAIL');
    assert.equal(report.checks.length, 8);
    assert.equal(report.checks.find((c) => c.id === 'C08_LIVE_HARNESS_SMOKE')?.status, 'SKIPPED_OFFLINE');
    assert.equal(existsSync(historyPath), true);
    const lines = readFileSync(historyPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CC4: runCanaryCorpus --live detects both passing and silently degraded harness responses', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ag-canary-live-test-'));
  const historyPath = join(tmpDir, 'canary-history.jsonl');
  const syntheticPolicy = {
    activeAdapters: ['goodCli', 'badCli'],
    adapters: {
      goodCli: { app: 'generic-cli', bin: 'node', family: 'custom-a', enabled: true },
      badCli: { app: 'generic-cli', bin: 'node', family: 'custom-b', enabled: true },
    },
  };
  try {
    const passReport = await runCanaryCorpus({
      repoRoot: REPO_ROOT,
      live: true,
      adapters: ['goodCli'],
      policy: syntheticPolicy,
      historyPath,
      persist: false,
      invokeFn: async (_id, spec) => {
        spec.actualModel = 'test-good-1.0';
        return '{"canary":"ok","sum":4}\nVERDICT: PASS';
      },
    });
    const c08Pass = passReport.checks.find((c) => c.id === 'C08_LIVE_HARNESS_SMOKE');
    assert.equal(c08Pass?.status, 'PASS');
    assert.equal(c08Pass?.details?.results?.[0]?.model, 'test-good-1.0');

    const failReport = await runCanaryCorpus({
      repoRoot: REPO_ROOT,
      live: true,
      adapters: ['badCli'],
      policy: syntheticPolicy,
      historyPath,
      persist: false,
      invokeFn: async () => 'Sorry I cannot compute that right now.',
    });
    const c08Fail = failReport.checks.find((c) => c.id === 'C08_LIVE_HARNESS_SMOKE');
    assert.equal(c08Fail?.status, 'FAIL');
    assert.equal(failReport.status, 'FAIL');

    // Non-vacuous --live: requesting only an unavailable/unknown adapter MUST fail closed
    const vacuousReport = await runCanaryCorpus({
      repoRoot: REPO_ROOT,
      live: true,
      adapters: ['nonexistentAdapter'],
      policy: syntheticPolicy,
      historyPath,
      persist: false,
      invokeFn: async () => '{"canary":"ok","sum":4}\nVERDICT: PASS',
    });
    const c08Vacuous = vacuousReport.checks.find((c) => c.id === 'C08_LIVE_HARNESS_SMOKE');
    assert.equal(c08Vacuous?.status, 'FAIL');
    assert.equal(c08Vacuous?.details?.tested, 0);
    assert.equal(vacuousReport.status, 'FAIL');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CC5: CLI agent-governor brain canary --no-persist runs end-to-end at 0 tokens', () => {
  const out = execFileSync(process.execPath, [CLI_PATH, 'brain', 'canary', '--no-persist'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.schemaVersion, 'agent-governor-canary.v1');
  assert.equal(parsed.live, false);
  assert.equal(parsed.checks.length, 8);
  assert.notEqual(parsed.status, 'FAIL');
});
