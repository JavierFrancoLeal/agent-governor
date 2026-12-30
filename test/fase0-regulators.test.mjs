import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifyAdapterError,
  detectCreditExhaustion,
  recordFailure,
} from '../src/brain/health.mjs';
import {
  acquireSessionWriter,
  acquireWriter,
  isReadOnlyShellCommand,
  lockStatus,
  releaseSessionAll,
  releaseWriter,
  revision,
} from '../src/brain/coordinator.mjs';
import {
  appendTaskEvent,
  readTaskLedger,
  summarizeTaskTimeline,
  verifyTaskLedgerChain,
} from '../src/brain/task-ledger.mjs';

const HOOKS_DIR = join(homedir(), '.gemini', 'config', 'hooks');
const TRACKER_HOOK = join(HOOKS_DIR, 'brain-coordinator-tracker.mjs');
const COMMIT_GUARD_HOOK = join(HOOKS_DIR, 'brain-coordinator-commit-guard.mjs');
const STOP_GUARD_HOOK = join(HOOKS_DIR, 'brain-coordinator-stop-guard.mjs');
const LOCAL_BIN = join(homedir(), '.local', 'bin');
const HAS_LOCAL_HOOKS = existsSync(TRACKER_HOOK) && existsSync(COMMIT_GUARD_HOOK) && existsSync(STOP_GUARD_HOOK);

function makeTempGitRepo(prefix = 'ag-fase0-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@trasunto.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'app.mjs'), 'export const v = 1;\n');
  execFileSync('git', ['add', 'app.mjs'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function runHook(scriptPath, payload, envExtra = {}) {
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
  });
  assert.equal(res.status, 0, `Hook ${scriptPath} failed: ${res.stderr}`);
  return JSON.parse((res.stdout || '{}').trim() || '{}');
}

test('Fase 0.1 — Unified credit classifier distinguishes transient rate limits from genuine exhaustion and honors refreshAt', () => {
  // Transient per-minute / RPM / RESOURCE_EXHAUSTED / retry-in -> RATE_LIMIT (not QUOTA_EXHAUSTED)
  assert.equal(classifyAdapterError('429 Too Many Requests: rate limit per minute exceeded'), 'RATE_LIMIT');
  assert.equal(classifyAdapterError('quota exceeded per minute'), 'RATE_LIMIT');
  assert.equal(classifyAdapterError('Usage limit reached per minute'), 'RATE_LIMIT');
  assert.equal(classifyAdapterError('RESOURCE_EXHAUSTED: retry in 15 seconds'), 'RATE_LIMIT');
  assert.equal(detectCreditExhaustion('Rate limit exceeded: 60 RPM').exhausted, false);

  // Genuine Antigravity credit exhaustion + refreshAt parsing
  const agMsg = 'You need at least 50 AI Credits to run this model. Credits refresh on 2026-12-21T10:00:00Z.';
  assert.equal(classifyAdapterError(agMsg), 'QUOTA_EXHAUSTED');
  const parsed = detectCreditExhaustion(agMsg, { provider: 'antigravity' });
  assert.equal(parsed.exhausted, true);
  assert.equal(parsed.refreshAt?.toISOString(), '2026-12-21T10:00:00.000Z');

  // Negated claim is NOT exhaustion
  assert.equal(detectCreditExhaustion('You did not reach your weekly usage limit yet.').exhausted, false);
  assert.notEqual(classifyAdapterError('You did not reach your weekly usage limit yet.'), 'QUOTA_EXHAUSTED');

  // Clause-scoped negation: negation in one clause must NOT hide hard quota in another clause
  assert.equal(
    classifyAdapterError('We did not hit the RPM limit; weekly usage limit reached.'),
    'QUOTA_EXHAUSTED',
  );
  assert.equal(
    classifyAdapterError('You did not exceed per-minute limits, but your monthly usage limit was exceeded.'),
    'QUOTA_EXHAUSTED',
  );

  // Timeout with retry-in hint must remain TIMEOUT (not reclassified as RATE_LIMIT)
  assert.equal(classifyAdapterError('request timed out, retry in 5 seconds'), 'TIMEOUT');

  // insufficient_quota & quota limit reached -> QUOTA_EXHAUSTED (even alongside RESOURCE_EXHAUSTED or "per request")
  assert.equal(classifyAdapterError('Error 429: insufficient_quota'), 'QUOTA_EXHAUSTED');
  assert.equal(classifyAdapterError('429 RESOURCE_EXHAUSTED: insufficient_quota'), 'QUOTA_EXHAUSTED');
  assert.equal(classifyAdapterError('Quota limit reached'), 'QUOTA_EXHAUSTED');
  assert.equal(classifyAdapterError('Quota has been exhausted'), 'QUOTA_EXHAUSTED');
  assert.equal(classifyAdapterError('Model quota is exhausted'), 'QUOTA_EXHAUSTED');
  assert.equal(
    classifyAdapterError('You exceeded your current quota, please check your plan and billing details.'),
    'QUOTA_EXHAUSTED',
  );
  assert.equal(classifyAdapterError('429 per minute: insufficient_quota'), 'QUOTA_EXHAUSTED');
  assert.equal(
    classifyAdapterError('weekly usage limit reached; retries are capped per minute'),
    'QUOTA_EXHAUSTED',
  );
  assert.equal(
    classifyAdapterError('Insufficient credits. Requests are capped per minute.'),
    'QUOTA_EXHAUSTED',
  );
  assert.equal(
    classifyAdapterError('Insufficient credits (requires 50 per request). Credits refresh on 2026-12-21T10:00:00Z.'),
    'QUOTA_EXHAUSTED',
  );

  // recordFailure honors parsed refreshAt when in the future
  const dir = mkdtempSync(join(tmpdir(), 'ag-health-'));
  try {
    const nowMs = Date.parse('2026-12-20T20:00:00.000Z');
    const res = recordFailure('antigravity', agMsg, {
      healthPath: join(dir, 'health.json'),
      failuresLogPath: join(dir, 'failures.jsonl'),
      nowMs,
    });
    assert.equal(res.errorClass, 'QUOTA_EXHAUSTED');
    assert.equal(res.entry.circuitOpenUntil, '2026-12-21T10:00:00.000Z');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fase 0.2 — Read-only > comparison is not misclassified as shell redirection or governance tamper', () => {
  // Quoted comparison in read-only inspection utility is read-only
  assert.equal(isReadOnlyShellCommand("grep '5 > 0' README.md"), true);
  assert.equal(isReadOnlyShellCommand("rg 'count > 0' src/"), true);
  // Real unquoted redirection remains mutating (fail-closed)
  assert.equal(isReadOnlyShellCommand('cat README.md > out.txt'), false);
  assert.equal(isReadOnlyShellCommand('echo hi >> log.txt'), false);
  // Apostrophe inside double quotes must NEVER hide a trailing redirection
  assert.equal(isReadOnlyShellCommand('grep "it\'s" README.md > evil.txt'), false);
  assert.equal(isReadOnlyShellCommand('grep "it\'s $(id)" README.md'), false);

  if (!HAS_LOCAL_HOOKS) return;

  // commit-guard must allow read-only node -e containing bp.dsh and > 0 inside quotes
  const stateDir = mkdtempSync(join(tmpdir(), 'ag-state-'));
  try {
    const safeRes = runHook(
      COMMIT_GUARD_HOOK,
      {
        conversationId: 'fase0-read-test',
        toolCall: {
          name: 'run_command',
          args: { CommandLine: "node -e 'const x = bp.dsh; if (x > 0) console.log(x);'" },
        },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );
    assert.equal(safeRes.decision, 'allow');

    // Real redirection into governance state MUST still be denied
    const tamperRes = runHook(
      COMMIT_GUARD_HOOK,
      {
        conversationId: 'fase0-tamper-test',
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'echo "{}" > ~/.agent-governor/state/evil.json' },
        },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );
    assert.equal(tamperRes.decision, 'deny');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Fase 0.3 — Two independent family audits complete quorum with zero overprovisioning; repeat/change behaves strictly', { skip: !HAS_LOCAL_HOOKS }, () => {
  const repo = makeTempGitRepo('ag-quorum-');
  const stateDir = mkdtempSync(join(tmpdir(), 'ag-qstate-'));
  const convId = 'fase0-quorum-conv';
  try {
    // Step 10: code mutation
    writeFileSync(join(repo, 'app.mjs'), 'export const v = 2;\n');
    runHook(
      TRACKER_HOOK,
      {
        conversationId: convId,
        cwd: repo,
        stepIdx: 10,
        toolCall: { name: 'edit_file', args: { Path: join(repo, 'app.mjs') } },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );

    // Step 11: Codex pro audit (family 1/2)
    runHook(
      TRACKER_HOOK,
      {
        conversationId: convId,
        cwd: repo,
        stepIdx: 11,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: `${join(LOCAL_BIN, 'codex')} exec --ignore-user-config -s read-only -c model_reasoning_effort=high "audit"` },
        },
        toolResponse: { output: 'VERDICT: PASS' },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );

    // Step 12: Mistral Vibe pro audit (family 2/2) on SAME revision — MUST NOT count as overprovisioned
    runHook(
      TRACKER_HOOK,
      {
        conversationId: convId,
        cwd: repo,
        stepIdx: 12,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: `${join(LOCAL_BIN, 'vibe')} --output text --approval-policy smart-approve --enabled-tools read_file --workdir "${repo}" -p "audit"` },
        },
        toolResponse: { output: 'VERDICT: PASS' },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );

    const stateAfterQuorum = JSON.parse(readFileSync(join(stateDir, `${convId}.json`), 'utf8'));
    assert.equal(stateAfterQuorum.metrics.overprovisionedProAudits, 0, '2nd required family must not be counted as overprovisioned');
    assert.equal(stateAfterQuorum.metrics.overprovisionedStreak, 0);

    // Stop guard must now ALLOW turn completion (2/2 families verified)
    const stopOk = runHook(
      STOP_GUARD_HOOK,
      { conversationId: convId, cwd: repo, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );
    assert.deepEqual(stopOk, {});

    // Step 13: Repeat Codex audit on SAME revision -> now truly redundant (overprovisioned = 1)
    runHook(
      TRACKER_HOOK,
      {
        conversationId: convId,
        cwd: repo,
        stepIdx: 13,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: `${join(LOCAL_BIN, 'codex')} exec --ignore-user-config -s read-only -c model_reasoning_effort=high "repeat audit"` },
        },
        toolResponse: { output: 'VERDICT: PASS' },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );
    const stateAfterRepeat = JSON.parse(readFileSync(join(stateDir, `${convId}.json`), 'utf8'));
    assert.equal(stateAfterRepeat.metrics.overprovisionedProAudits, 1, 'Repeated same-family audit after quorum must count as overprovisioned');

    // Mutating candidate invalidates prior approvals -> Stop guard must block again
    writeFileSync(join(repo, 'app.mjs'), 'export const v = 3;\n');
    const stopAfterChange = runHook(
      STOP_GUARD_HOOK,
      { conversationId: convId, cwd: repo, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );
    assert.equal(stopAfterChange.decision, 'continue', 'Candidate modification must invalidate prior approvals');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Fase 0.4 — Read-only independent auditor never triggers recursive stop-gate', { skip: !HAS_LOCAL_HOOKS }, () => {
  const repo = makeTempGitRepo('ag-antirec-');
  const stateDir = mkdtempSync(join(tmpdir(), 'ag-arstate-'));
  const convId = 'fase0-antirec';
  try {
    runHook(
      TRACKER_HOOK,
      {
        conversationId: convId,
        cwd: repo,
        stepIdx: 1,
        toolCall: { name: 'edit_file', args: { Path: join(repo, 'app.mjs') } },
      },
      { AGENT_GOVERNOR_STATE_DIR: stateDir },
    );
    for (const origin of ['codex', 'dsh', 'swarm-worker']) {
      const res = runHook(
        STOP_GUARD_HOOK,
        { conversationId: convId, cwd: repo, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
        {
          AGENT_GOVERNOR_STATE_DIR: stateDir,
          DUAL_BRAIN_ORIGIN: origin,
          BRAIN_AUDITOR_DEPTH: '1',
          BRAIN_AUDITOR_READONLY: '1',
        },
      );
      assert.deepEqual(res, {}, `Origin ${origin} must never trigger recursive audit`);
    }
    // Executors launched by invokeAdapter carry origin/depth too, but READONLY=0 must win:
    // the Stop Guard must enforce the unaudited edit instead of self-exempting.
    const execRes = runHook(
      STOP_GUARD_HOOK,
      { conversationId: convId, cwd: repo, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      {
        AGENT_GOVERNOR_STATE_DIR: stateDir,
        DUAL_BRAIN_ORIGIN: 'dsh',
        BRAIN_AUDITOR_DEPTH: '1',
        BRAIN_AUDITOR_READONLY: '0',
      },
    );
    assert.equal(execRes.decision, 'continue', 'an executor must not yield to the auditor stop-gate');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Fase 0.5 — Chronological task ledger is hash-chained, tamper-evident, and coordinator tracks monotonic writerEpoch', () => {
  const repo = makeTempGitRepo('ag-ledger-');
  const ledgerPath = join(repo, '.git', 'brain-coordinator', 'task-ledger.jsonl');
  try {
    // Monotonic writerEpoch across consecutive acquisitions
    const rel1 = acquireWriter(repo, 'GEMINI', undefined, { writerEpoch: 999, owner: 'SPOOF' });
    const st1 = lockStatus(repo);
    assert.equal(st1.writerEpoch, 1);
    assert.equal(st1.owner, 'GEMINI');
    rel1();

    const rel2 = acquireWriter(repo, 'CODEX');
    const st2 = lockStatus(repo);
    assert.equal(st2.writerEpoch, 2);
    rel2();

    // Reentrant session acquisition preserves writerEpoch
    const s1 = acquireSessionWriter(repo, { owner: 'GEMINI', sessionId: 'sess-1', stepId: 'a' });
    const s2 = acquireSessionWriter(repo, { owner: 'GEMINI', sessionId: 'sess-1', stepId: 'b' });
    assert.equal(s1.writerEpoch, 3);
    assert.equal(s2.writerEpoch, 3);
    releaseSessionAll(repo, 'GEMINI', 'sess-1');

    // Empty-candidate-only timeline must NOT credit verifiedFamilies
    const emptyTimeline = summarizeTaskTimeline([
      { eventType: 'AUDIT_VERDICT', candidateHash: '', family: 'openai', verdict: 'PASS' },
    ]);
    assert.deepEqual(emptyTimeline.verifiedFamilies, []);

    // Late PASS for stale candidate A after EXECUTE B must NOT roll latestCandidate back to A
    const staleVerdictSummary = summarizeTaskTimeline([
      { eventType: 'EXECUTE', candidateHash: 'rev-A', actor: 'antigravity' },
      { eventType: 'EXECUTE', candidateHash: 'rev-B', actor: 'antigravity' },
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-A', family: 'openai', verdict: 'PASS' },
    ]);
    assert.equal(staleVerdictSummary.latestCandidate, 'rev-B');
    assert.deepEqual(staleVerdictSummary.verifiedFamilies, []);

    // Reverting to candidate A after EXECUTE B must NOT resurrect pre-B PASS for A
    const revertedSummary = summarizeTaskTimeline([
      { eventType: 'EXECUTE', candidateHash: 'rev-A', actor: 'antigravity' },
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-A', family: 'openai', verdict: 'PASS' },
      { eventType: 'EXECUTE', candidateHash: 'rev-B', actor: 'antigravity' },
      { eventType: 'EXECUTE', candidateHash: 'rev-A', actor: 'antigravity' },
    ]);
    assert.equal(revertedSummary.latestCandidate, 'rev-A');
    assert.deepEqual(revertedSummary.verifiedFamilies, []);

    // Standalone AUDIT_VERDICT with valid candidateHash (no preceding EXECUTE) must still summarize cleanly
    const standaloneAudit = summarizeTaskTimeline([
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-solo', family: 'openai', verdict: 'PASS' },
    ]);
    assert.equal(standaloneAudit.latestCandidate, 'rev-solo');
    assert.deepEqual(standaloneAudit.verifiedFamilies, ['openai']);

    // Standalone AUDIT_VERDICT A -> B -> A must not resurrect pre-B PASS for A
    const standaloneRevert = summarizeTaskTimeline([
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-A', family: 'openai', verdict: 'PASS' },
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-B', family: 'deepseek', verdict: 'PASS' },
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-A', family: 'deepseek', verdict: 'PASS' },
    ]);
    assert.equal(standaloneRevert.latestCandidate, 'rev-A');
    assert.deepEqual(standaloneRevert.verifiedFamilies, ['deepseek']);

    // Duplicate parallel CANDIDATE_CHANGED for the same revision B must not wipe family 1's PASS
    const parallelChange = summarizeTaskTimeline([
      { eventType: 'CANDIDATE_CHANGED', candidateHash: 'rev-B', actor: 'worktree' },
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-B', family: 'openai', verdict: 'PASS' },
      { eventType: 'CANDIDATE_CHANGED', candidateHash: 'rev-B', actor: 'worktree' },
      { eventType: 'AUDIT_VERDICT', candidateHash: 'rev-B', family: 'deepseek', verdict: 'PASS' },
    ]);
    assert.deepEqual(parallelChange.verifiedFamilies.sort(), ['deepseek', 'openai']);

    // Non-object JSON line ("null") must return valid: false without throwing
    const nullLedger = join(repo, '.git', 'brain-coordinator', 'null-ledger.jsonl');
    writeFileSync(nullLedger, 'null\n', 'utf8');
    assert.equal(verifyTaskLedgerChain(nullLedger).valid, false);

    const rev = revision(repo);
    appendTaskEvent(ledgerPath, {
      taskId: 'TASK-001',
      worktree: repo,
      baseRevision: rev,
      candidateHash: rev,
      writerEpoch: 1,
      policyVersion: 2,
      actor: 'antigravity',
      family: 'google',
      eventType: 'EXECUTE',
      decision: 'allow',
      meta: { optional: undefined, note: 'normalized' },
    });
    appendTaskEvent(ledgerPath, {
      taskId: 'TASK-001',
      worktree: repo,
      baseRevision: rev,
      candidateHash: rev,
      writerEpoch: 1,
      policyVersion: 2,
      actor: 'codex',
      family: 'openai',
      eventType: 'AUDIT_VERDICT',
      verdict: 'PASS',
    });
    appendTaskEvent(ledgerPath, {
      taskId: 'TASK-001',
      worktree: repo,
      baseRevision: rev,
      candidateHash: rev,
      writerEpoch: 1,
      policyVersion: 2,
      actor: 'dsh',
      family: 'deepseek',
      eventType: 'AUDIT_VERDICT',
      verdict: 'PASS',
    });

    // Unbound audit verdict (empty candidateHash) must NOT credit verifiedFamilies
    appendTaskEvent(ledgerPath, {
      taskId: 'TASK-001',
      worktree: repo,
      baseRevision: rev,
      candidateHash: '',
      writerEpoch: 1,
      policyVersion: 2,
      actor: 'claude',
      family: 'anthropic',
      eventType: 'AUDIT_VERDICT',
      verdict: 'PASS',
    });

    const check = verifyTaskLedgerChain(ledgerPath);
    assert.equal(check.valid, true);
    assert.equal(check.count, 4);

    const entries = readTaskLedger(ledgerPath, { taskId: 'TASK-001' });
    const summary = summarizeTaskTimeline(entries);
    assert.equal(summary.verifiedFamilies.length, 2);
    assert.deepEqual(summary.verifiedFamilies.sort(), ['deepseek', 'openai']);
    assert.equal(summary.gateDenials, 0);

    // Non-monotonic writerEpoch MUST be rejected fail-closed
    appendTaskEvent(ledgerPath, {
      taskId: 'TASK-001',
      worktree: repo,
      baseRevision: rev,
      candidateHash: rev,
      writerEpoch: 3,
      actor: 'codex',
      family: 'openai',
      eventType: 'EXECUTE',
    });
    // Omitted writerEpoch on read-only AUDIT_VERDICT inherits current task epoch (never dropped)
    const inheritedEvent = appendTaskEvent(ledgerPath, {
      taskId: 'TASK-001',
      worktree: repo,
      baseRevision: rev,
      candidateHash: rev,
      actor: 'mistral-vibe',
      family: 'mistral',
      eventType: 'AUDIT_VERDICT',
      verdict: 'PASS',
    });
    assert.equal(inheritedEvent.writerEpoch, 3);

    assert.throws(
      () =>
        appendTaskEvent(ledgerPath, {
          taskId: 'TASK-001',
          worktree: repo,
          baseRevision: rev,
          candidateHash: rev,
          writerEpoch: 2,
          actor: 'antigravity',
          family: 'google',
          eventType: 'EXECUTE',
        }),
      /STALE_WRITER_EPOCH/,
    );

    // Generic decision='continue' must not inflate gateDenials; deny/force_ask/STOP_GATE+continue do
    const decisionSummary = summarizeTaskTimeline([
      { eventType: 'EVENT', decision: 'continue' },
      { eventType: 'STOP_GATE', decision: 'continue' },
      { eventType: 'COMMIT_GUARD', decision: 'deny' },
    ]);
    assert.equal(decisionSummary.gateDenials, 2);

    // Health lock must reclaim dead-PID stale lock, never live-PID lock
    const healthDir = mkdtempSync(join(tmpdir(), 'ag-hlock-'));
    try {
      const hp = join(healthDir, 'health.json');
      const fp = join(healthDir, 'failures.jsonl');
      const lockDir = `${hp}.lock`;
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, 'owner.dead-token'), JSON.stringify({ pid: 999999999, token: 'dead-token' }));
      const old = new Date(Date.now() - 10_000);
      utimesSync(lockDir, old, old);
      const reclaimedRes = recordFailure('codex', '429 rate limit per minute', { healthPath: hp, failuresLogPath: fp });
      assert.equal(reclaimedRes.errorClass, 'RATE_LIMIT');

      // Live PID lock > 5s old must NOT be stolen
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, 'owner.live-token'), JSON.stringify({ pid: process.pid, token: 'live-token' }));
      utimesSync(lockDir, old, old);
      assert.throws(
        () => recordFailure('codex', '429 rate limit per minute', { healthPath: hp, failuresLogPath: fp }),
        /Timed out waiting for health lock/,
      );
      rmSync(lockDir, { recursive: true, force: true });
    } finally {
      rmSync(healthDir, { recursive: true, force: true });
    }

    // Tampering a single character breaks hash chain verification
    const raw = readFileSync(ledgerPath, 'utf8');
    writeFileSync(ledgerPath, raw.replace('"PASS"', '"REJECT"'), 'utf8');
    const tampered = verifyTaskLedgerChain(ledgerPath);
    assert.equal(tampered.valid, false);
    assert.throws(
      () => {
        const corruptPath = join(repo, '.git', 'brain-coordinator', 'corrupt-tail.jsonl');
        writeFileSync(corruptPath, '{not-valid-json\n', 'utf8');
        appendTaskEvent(corruptPath, { taskId: 'TASK-001', writerEpoch: 1 });
      },
      /LEDGER_CORRUPT_TAIL/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
