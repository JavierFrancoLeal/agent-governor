import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  buildAuditHeadCommitFallback,
  diagnosePreSkippedAdapter,
} from '../src/brain/cli.mjs';
import { buildAgyAuditPrompt, buildVibeAuditPrompt, parseAgyUsageOutput } from '../src/brain/adapters.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trimEnd();
}

test('AF1: clean post-commit git repo supplies head_commit_stat and bounded head_commit_diff instead of empty changes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-head-fallback-'));
  try {
    git(tmp, 'init', '-b', 'main');
    git(tmp, 'config', 'user.email', 'test@example.com');
    git(tmp, 'config', 'user.name', 'Test User');
    fs.writeFileSync(path.join(tmp, 'app.mjs'), 'export const value = 42;\n', 'utf8');
    git(tmp, 'add', 'app.mjs');
    git(tmp, 'commit', '-m', 'feat: initial commit');

    const res = buildAuditHeadCommitFallback(tmp);
    assert.ok(res, 'Expected non-null HEAD commit fallback on clean committed git repo');
    assert.match(res.head_commit_stat, /feat: initial commit/);
    assert.match(res.head_commit_stat, /app\.mjs/);
    assert.match(res.head_commit_diff, /\+export const value = 42;/);

    // Bounded truncation check
    const tiny = buildAuditHeadCommitFallback(tmp, { maxDiffBytes: 32 });
    assert.ok(tiny.head_commit_diff.includes('[truncated]'), 'Expected truncation marker for oversized diff');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AF2: diagnosePreSkippedAdapter explains silent failover when requested auditor is skipped before run', () => {
  const futureIso = new Date(Date.now() + 60_000).toISOString();
  const policy = {
    adapters: {
      codex: { family: 'openai' },
      minimax: { family: 'minimax' },
      kimi: { family: 'moonshot' },
    },
  };

  const circuit = diagnosePreSkippedAdapter('codex', 'kimi', {
    policy,
    health: { adapters: { codex: { circuitOpenUntil: futureIso, lastErrorClass: 'QUOTA_EXHAUSTED' } } },
    forbidFamilies: [],
    isAvailable: () => true,
  });
  assert.equal(circuit.adapter, 'codex');
  assert.equal(circuit.errorClass, 'CIRCUIT_OPEN:QUOTA_EXHAUSTED');
  assert.equal(circuit.skippedBeforeRun, true);

  const sameFam = diagnosePreSkippedAdapter('minimax', 'kimi', {
    policy,
    health: { adapters: {} },
    forbidFamilies: ['minimax'],
    isAvailable: () => true,
  });
  assert.equal(sameFam.errorClass, 'FORBIDDEN_SAME_FAMILY');

  const unavail = diagnosePreSkippedAdapter('codex', 'kimi', {
    policy,
    health: { adapters: {} },
    forbidFamilies: [],
    isAvailable: () => false,
  });
  assert.equal(unavail.errorClass, 'ADAPTER_UNAVAILABLE');
});

test('AF3: buildVibeAuditPrompt uses embedded-diff fast-path when head_commit_diff is present on clean tree', () => {
  const promptWithHead = JSON.stringify({
    isolation: 'silo',
    changes: '',
    head_commit_stat: 'commit abc123\nfeat: demo',
    head_commit_diff: '+export const x = 1;',
  });
  const built = buildVibeAuditPrompt({ prompt: promptWithHead, vibeStatus: '', vibeDiff: '' });
  assert.match(built, /Do NOT call bash or any tools unless strictly necessary/);
  assert.match(built, /VERDICT: PASS or VERDICT: REJECT/);

  const builtEmpty = buildVibeAuditPrompt({ prompt: '{"isolation":"silo","changes":""}', vibeStatus: '', vibeDiff: '' });
  assert.match(builtEmpty, /read_file only/);
});

test('AF4: parseAgyUsageOutput parses real quota windows and exhaustion', () => {
  const parsed = parseAgyUsageOutput([
    'Gemini Models\tWeekly Limit Remaining\t100%\t2027-01-03T15:24:01Z',
    'Gemini Models\tFive Hour Limit Remaining\t98%\t2027-01-02T04:32:46Z',
    'Claude and GPT models\tWeekly Limit Remaining\t84%\t2027-01-05T03:33:27Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
    '',
  ].join('\n'));
  assert.equal(parsed.windows.length, 4);
  assert.equal(parsed.windows[1].scope, 'Gemini Models');
  assert.equal(parsed.windows[1].window, 'Five Hour Limit Remaining');
  assert.equal(parsed.windows[1].remainingPct, 98);
  assert.equal(parsed.windows[1].resetAt, '2027-01-02T04:32:46Z');
  assert.equal(parsed.exhausted, false);
  assert.equal(parseAgyUsageOutput('Gemini Models\tWeekly\t0%\t2027-01-02T00:00:00Z').exhausted, true);
});

test('AF5: buildAgyAuditPrompt embeds the complete diff so agy needs no command tool', () => {
  const built = buildAgyAuditPrompt({
    prompt: 'Audit this change',
    agyStatus: 'M src/a.mjs',
    agyDiff: 'diff --git a/src/a.mjs b/src/a.mjs\n+const x = 1;',
  });
  assert.match(built, /Do NOT call shell, bash, or any tools/);
  assert.match(built, /Audit this change/);
  assert.match(built, /Git status:\nM src\/a\.mjs/);
  assert.match(built, /```diff/);
  assert.match(built, /\+const x = 1;/);
  assert.match(built, /VERDICT: PASS or VERDICT: REJECT/);
});
