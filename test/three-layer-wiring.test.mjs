import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli.mjs');
const PRE_INVOCATION_PATH = path.join(REPO_ROOT, 'src', 'hooks', 'ayudante-albanil.mjs');
const TRACKER_PATH = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-tracker.mjs');
const COMMIT_GUARD_PATH = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-commit-guard.mjs');
const STOP_GUARD_PATH = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-stop-guard.mjs');

function makeFakeBin(binDir, name, exitCode = 0, stdout = 'ok\n') {
  const full = path.join(binDir, name);
  fs.writeFileSync(
    full,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.exit(${exitCode});\n`,
    { mode: 0o755 },
  );
  return full;
}

test('W1 (L-CODEX-02): PreInvocation injects live 0-token capability inventory and CLI->API->browser precedence', () => {
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w1-bin-'));
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w1-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w1-ws-'));
  try {
    makeFakeBin(tmpBin, 'gh', 0, 'Logged in\n');
    makeFakeBin(tmpBin, 'git', 0, 'git version 2.45\n');
    makeFakeBin(tmpBin, 'codex', 0, 'codex 1.0\n');
    makeFakeBin(tmpBin, 'dsh', 1, 'not authenticated\n');
    makeFakeBin(tmpBin, 'mcode', 0, 'mcode 1.0\n');
    makeFakeBin(tmpBin, 'vibe', 0, 'vibe 1.0\n');
    makeFakeBin(tmpBin, 'kimi', 0, 'kimi 1.0\n');

    const w1Env = { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState, PATH: tmpBin };
    for (const key of [
      'DUAL_BRAIN_ORIGIN',
      'BRAIN_AUDITOR_DEPTH',
      'BRAIN_AUDITOR_READONLY',
      'BRAIN_WRITER_TOKEN',
      'TRASUNTO_WRITER_TOKEN',
      'BRAIN_CALLER_FAMILY',
      'MCODE_APP_SCHEME',
      '__CFBundleIdentifier',
    ]) delete w1Env[key];
    const rawOut = execFileSync(process.execPath, [PRE_INVOCATION_PATH], {
      input: JSON.stringify({
        conversationId: 'conv-w1-cap',
        cwd: tmpWs,
        invocationNum: 1,
        initialNumSteps: 0,
        lastUserInput: 'Check PR status for this repo',
      }),
      env: w1Env,
      encoding: 'utf8',
    });

    const parsed = JSON.parse(rawOut);
    const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg, /\[CAPABILITY INVENTORY \(0-token\)\]/);
    assert.match(msg, /Precedence: CLI -> API -> browser/);
    assert.match(msg, /Ready:.*gh/);
    assert.match(msg, /Ready:.*codex/);
    assert.match(msg, /Ready:.*mcode/);
    assert.match(msg, /Ready:.*vibe/);
    assert.match(msg, /Ready:.*kimi/);
    assert.match(msg, /Unauth:.*dsh/);
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('W2 (L-MINIMAX-04): tracker enforces hard fan-out cap per turn, hourly auditor cap, and anti-recursion', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w2-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w2-ws-'));
  const env = { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState };
  for (const key of [
    'DUAL_BRAIN_ORIGIN',
    'BRAIN_AUDITOR_DEPTH',
    'BRAIN_AUDITOR_READONLY',
    'BRAIN_WRITER_TOKEN',
    'TRASUNTO_WRITER_TOKEN',
    'BRAIN_CALLER_FAMILY',
    'MCODE_APP_SCHEME',
    '__CFBundleIdentifier',
  ]) delete env[key];

  const sendTracker = (payload, extraEnv = {}) =>
    JSON.parse(
      execFileSync(process.execPath, [TRACKER_PATH], {
        input: JSON.stringify(payload),
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      }),
    );

  try {
    // 2a: 4 research subagents pass; 5th trips FANOUT_MAX_SUBAGENTS_EXCEEDED
    const convSub = 'conv-w2-subagents';
    for (let i = 1; i <= 4; i += 1) {
      const res = sendTracker({
        conversationId: convSub,
        cwd: tmpWs,
        stepIdx: i,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: `R${i}` } },
        toolResponse: { output: 'ok' },
      });
      assert.doesNotMatch(res.systemMessage || '', /FAN-OUT CAP EXCEEDED/);
    }
    const fifth = sendTracker({
      conversationId: convSub,
      cwd: tmpWs,
      stepIdx: 5,
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'R5' } },
      toolResponse: { output: 'ok' },
    });
    assert.match(fifth.systemMessage || '', /FAN-OUT CAP EXCEEDED.*FANOUT_MAX_SUBAGENTS_EXCEEDED/);
    const subState = JSON.parse(fs.readFileSync(path.join(tmpState, `${convSub}.json`), 'utf8'));
    assert.equal(subState.fanOutBlocked?.blocked, true);
    assert.equal(subState.fanOutBlocked?.targetKind, 'delegation', 'delegation blocks must not masquerade as auditor blocks');
    assert.ok(subState.metrics.fanOutBlocks >= 1);
    assert.equal(Number(subState.lastMutationStep || 0), 0, 'read-only subagents must not arm mutation step');

    // P1 regression: a mandatory audit must remain creditable after the subagent budget is spent
    const convAuditAfterCap = 'conv-w2-audit-after-cap';
    for (let i = 1; i <= 4; i += 1) {
      sendTracker({
        conversationId: convAuditAfterCap,
        cwd: tmpWs,
        stepIdx: i,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: `A${i}` } },
        toolResponse: { output: 'ok' },
      });
    }
    const auditAfterCap = sendTracker({
      conversationId: convAuditAfterCap,
      cwd: tmpWs,
      stepIdx: 5,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'codex exec --ignore-user-config -s read-only --ephemeral --effort medium "review"' },
      },
      toolResponse: { output: 'VERDICT: PASS\n' },
    });
    assert.doesNotMatch(auditAfterCap.systemMessage || '', /FAN-OUT CAP EXCEEDED/);
    const auditAfterCapState = JSON.parse(fs.readFileSync(path.join(tmpState, `${convAuditAfterCap}.json`), 'utf8'));
    assert.notEqual(
      auditAfterCapState.lastAuditDecision,
      'uncreditable',
      'mandatory audit must not be denied positive credit by the subagent cap',
    );

    // P1 regression: swarm lifecycle actions must neither block at the cap nor consume a spawn slot
    const killRes = sendTracker({
      conversationId: convSub,
      cwd: tmpWs,
      stepIdx: 6,
      toolCall: { name: 'swarm', args: { action: 'kill', name: 'worker' } },
      toolResponse: { output: 'ok' },
    });
    assert.doesNotMatch(killRes.systemMessage || '', /FAN-OUT CAP EXCEEDED/);
    const subStateAfterKill = JSON.parse(fs.readFileSync(path.join(tmpState, `${convSub}.json`), 'utf8'));
    assert.equal(subStateAfterKill.fanOut.subagentsThisTurn, 4, 'swarm kill must not consume or reset a spawn slot');
    assert.equal(Number(subStateAfterKill.lastMutationStep || 0), 0, 'swarm kill must not arm a fake code mutation');
    assert.equal(Number(subStateAfterKill.lastProMutationStep || 0), 0, 'swarm kill must not invalidate verified quorum');
    const modelRes = sendTracker({
      conversationId: convSub,
      cwd: tmpWs,
      stepIdx: 7,
      toolCall: { name: 'swarm', args: { action: 'model', name: 'worker', model: 'm2' } },
      toolResponse: { output: 'ok' },
    });
    assert.doesNotMatch(modelRes.systemMessage || '', /FAN-OUT CAP EXCEEDED/);
    const subStateAfterModel = JSON.parse(fs.readFileSync(path.join(tmpState, `${convSub}.json`), 'utf8'));
    assert.equal(subStateAfterModel.fanOut.subagentsThisTurn, 4, 'swarm model must not consume or reset a spawn slot');
    assert.equal(Number(subStateAfterModel.lastMutationStep || 0), 0, 'swarm model must not arm a fake code mutation');
    assert.equal(Number(subStateAfterModel.lastProMutationStep || 0), 0, 'swarm model must not invalidate verified quorum');
    const preKill = JSON.parse(execFileSync(process.execPath, [COMMIT_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convSub,
        cwd: tmpWs,
        toolCall: { name: 'swarm', args: { action: 'kill', name: 'worker' } },
      }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(preKill.decision, 'allow', 'swarm kill must be allowed at the fan-out cap');

    // 2b: 12 codex audits pass; 13th trips FANOUT_AUDITOR_HOURLY_CAP
    const convAud = 'conv-w2-hourly';
    for (let i = 1; i <= 12; i += 1) {
      const res = sendTracker({
        conversationId: convAud,
        cwd: tmpWs,
        stepIdx: i,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'codex exec --ignore-user-config -s read-only --ephemeral --effort medium "review"' },
        },
        toolResponse: { output: 'VERDICT: PASS\n' },
      });
      assert.doesNotMatch(res.systemMessage || '', /FAN-OUT CAP EXCEEDED/);
    }
    const thirteenth = sendTracker({
      conversationId: convAud,
      cwd: tmpWs,
      stepIdx: 13,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'codex exec --ignore-user-config -s read-only --ephemeral --effort medium "review"' },
      },
      toolResponse: { output: 'VERDICT: PASS\n' },
    });
    assert.match(thirteenth.systemMessage || '', /FAN-OUT CAP EXCEEDED.*FANOUT_AUDITOR_HOURLY_CAP/);
    const audState = JSON.parse(fs.readFileSync(path.join(tmpState, `${convAud}.json`), 'utf8'));
    assert.equal(audState.fanOut.auditorCalls.length, 12, 'denied over-budget attempt must not inflate auditorCalls');
    assert.equal(audState.fanOutBlocked?.targetKind, 'auditor', 'auditor blocks must be identified independently of the provider label');
    assert.equal(audState.fanOutBlocked?.target, 'codex');
    assert.equal(audState.lastAuditDecision, 'uncreditable', 'over-budget positive audit must be denied quorum credit');

    // F01: over-budget REJECT veto MUST still be processed as a veto (never dropped as uncreditable)
    const vetoRes = sendTracker({
      conversationId: convAud,
      cwd: tmpWs,
      stepIdx: 14,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'codex exec --ignore-user-config -s read-only --ephemeral --effort medium "review"' },
      },
      toolResponse: { output: 'VERDICT: REJECT\n' },
    });
    assert.match(vetoRes.systemMessage || '', /FAN-OUT CAP EXCEEDED/);
    const audAfterVeto = JSON.parse(fs.readFileSync(path.join(tmpState, `${convAud}.json`), 'utf8'));
    assert.equal(audAfterVeto.lastAuditDecision, 'veto', 'over-budget REJECT must still record veto');

    // 2d: atomic batch reservation rejects swarm n=100 from 0 without inflating subagentsThisTurn
    const convSwarm = 'conv-w2-swarm-batch';
    const swarmRes = sendTracker({
      conversationId: convSwarm,
      cwd: tmpWs,
      stepIdx: 1,
      toolCall: { name: 'swarm', args: { action: 'add', n: 100, name: 'worker' } },
      toolResponse: { output: 'ok' },
    });
    assert.match(swarmRes.systemMessage || '', /FAN-OUT CAP EXCEEDED.*FANOUT_MAX_SUBAGENTS_EXCEEDED/);
    const swarmState = JSON.parse(fs.readFileSync(path.join(tmpState, `${convSwarm}.json`), 'utf8'));
    assert.equal(swarmState.fanOut.subagentsThisTurn, 0, 'denied batch must not inflate subagentsThisTurn');

    // F05: PreToolUse commit-guard blocks excess subagent/swarm BEFORE execution
    const preDenySwarm = JSON.parse(execFileSync(process.execPath, [COMMIT_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convSwarm,
        cwd: tmpWs,
        toolCall: { name: 'swarm', args: { action: 'add', n: 100, name: 'worker' } },
      }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(preDenySwarm.decision, 'deny');
    assert.match(preDenySwarm.reason || '', /FAN-OUT CAP EXCEEDED/);

    // P0 regression: auditor-origin env flags must not bypass the fan-out/pre-tool guard
    const auditorOriginEnv = {
      ...env,
      DUAL_BRAIN_ORIGIN: 'brain-coordinator',
      BRAIN_AUDITOR_DEPTH: '1',
      BRAIN_AUDITOR_READONLY: '1',
    };
    const preDenySwarmAuditorOrigin = JSON.parse(execFileSync(process.execPath, [COMMIT_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convSwarm,
        cwd: tmpWs,
        toolCall: { name: 'swarm', args: { action: 'add', n: 100, name: 'worker' } },
      }),
      env: auditorOriginEnv,
      encoding: 'utf8',
    }));
    assert.equal(preDenySwarmAuditorOrigin.decision, 'deny', 'auditor-origin env must not bypass the fan-out gate');

    const preDenyFifth = JSON.parse(execFileSync(process.execPath, [COMMIT_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convSub,
        cwd: tmpWs,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'R5' } },
      }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(preDenyFifth.decision, 'deny');

    // Auditors may inspect hook sources read-only, but executing/importing them stays blocked.
    const inspectHook = JSON.parse(execFileSync(process.execPath, [COMMIT_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convSwarm,
        cwd: tmpWs,
        toolCall: { name: 'run_command', args: { CommandLine: 'git diff -- src/hooks/brain-coordinator-state.mjs' } },
      }),
      env: auditorOriginEnv,
      encoding: 'utf8',
    }));
    assert.equal(inspectHook.decision, 'allow', 'read-only inspection of a governance hook must be allowed');
    const executeHook = JSON.parse(execFileSync(process.execPath, [COMMIT_GUARD_PATH], {
      input: JSON.stringify({
        conversationId: convSwarm,
        cwd: tmpWs,
        toolCall: { name: 'run_command', args: { CommandLine: 'node src/hooks/brain-coordinator-state.mjs' } },
      }),
      env: auditorOriginEnv,
      encoding: 'utf8',
    }));
    assert.equal(executeHook.decision, 'deny', 'executing a governance hook must stay blocked');

    // F01/kimi#1 & F03: over-budget background audit is still queued with denyPositiveCredit:true and does NOT persist an auditRequest
    sendTracker({
      conversationId: convAud,
      cwd: tmpWs,
      stepIdx: 15,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'agent-governor brain audit --auditor codex --audit-id cap-013' },
      },
      toolResponse: { output: `Tool is running as a background task with task id: ${convAud}/task-15\n` },
    });
    const audBg = JSON.parse(fs.readFileSync(path.join(tmpState, `${convAud}.json`), 'utf8'));
    const bgEntry = (audBg.pendingBackgroundAudits || []).find((e) => e.taskId === `${convAud}/task-15`);
    assert.ok(bgEntry, 'over-budget background audit must still be enqueued for veto/coverage reconciliation');
    assert.equal(bgEntry.denyPositiveCredit, true);
    assert.equal((audBg.pendingAuditRequests || []).some((r) => r.audit_id === 'cap-013'), false, 'over-budget bg audit must not persist positive auditRequest');

    // F02: over-budget unattributable run_code audit stays uncreditable (never provider failure)
    sendTracker({
      conversationId: convAud,
      cwd: tmpWs,
      stepIdx: 16,
      origin: 'run_code',
      outputAttribution: 'unattributable',
      outputAttributionReason: 'aggregated',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'agent-governor brain audit --auditor codex' },
      },
    });
    const audUnattr = JSON.parse(fs.readFileSync(path.join(tmpState, `${convAud}.json`), 'utf8'));
    assert.equal(audUnattr.lastAuditDecision, 'uncreditable');

    // F06: error:true with background banner records failure (never silently dropped)
    const convBgErr = 'conv-w2-bg-err';
    sendTracker({
      conversationId: convBgErr,
      cwd: tmpWs,
      stepIdx: 1,
      error: true,
      toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain audit --auditor codex' } },
      toolResponse: { output: `Tool is running as a background task with task id: ${convBgErr}/task-1\n` },
    });
    const stBgErr = JSON.parse(fs.readFileSync(path.join(tmpState, `${convBgErr}.json`), 'utf8'));
    assert.equal(stBgErr.lastAuditDecision, 'failure', 'error:true with bg banner must record failure');

    // 2c: auditor-spawns-auditor trips FANOUT_AUDITOR_RECURSION_FORBIDDEN
    const convRec = 'conv-w2-recursion';
    const recRes = sendTracker(
      {
        conversationId: convRec,
        cwd: tmpWs,
        stepIdx: 1,
        callerIsAuditor: true,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'codex exec --ignore-user-config -s read-only --ephemeral --effort medium "review"' },
        },
        toolResponse: { output: 'VERDICT: PASS\n' },
      },
      { DUAL_BRAIN_ORIGIN: 'codex' },
    );
    assert.match(recRes.systemMessage || '', /FAN-OUT CAP EXCEEDED.*FANOUT_AUDITOR_RECURSION_FORBIDDEN/);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('W3: brain audit fails closed at 0 tokens before invoking any LLM when writer.lock is active', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w3-repo-'));
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w3-state-'));
  try {
    execFileSync('git', ['init', '-q', tmpRepo], { stdio: 'ignore' });
    // Unborn HEAD is intentionally treated as a plain workspace by the audit path; create
    // one empty commit so this regression test exercises the Git lock preflight instead.
    execFileSync(
      'git',
      ['-C', tmpRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-q', '-m', 'init'],
      { stdio: 'ignore' },
    );
    const lockDir = path.join(tmpRepo, '.git', 'brain-coordinator', 'writer.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, 'deadbeefdeadbeefdeadbeefdeadbeef'),
      JSON.stringify({
        owner: 'MINIMAX',
        app: 'minimax-code',
        // A foreign writer, not the test runner (an ancestor of the CLI child would be
        // treated as the caller's own execution context by design).
        pid: 1,
        createdAt: new Date().toISOString(),
      }),
    );
    const blockedEnv = { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState };
    for (const key of [
      'MCODE_APP_SCHEME',
      '__CFBundleIdentifier',
      'BRAIN_CALLER_FAMILY',
      'DUAL_BRAIN_ORIGIN',
      'BRAIN_WRITER_TOKEN',
      'TRASUNTO_WRITER_TOKEN',
    ]) delete blockedEnv[key];
    const res = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'audit', '--repo', tmpRepo, '--auditor', 'codex', '--tier', 'frontier'],
      {
        env: blockedEnv,
        encoding: 'utf8',
      },
    );
    assert.equal(res.status, 2, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, 'blocked');
    assert.equal(out.reason, 'WRITER_LOCK_ACTIVE');
    assert.equal(out.holder.app, 'minimax-code');
    assert.equal(out.holder.activeRefs, 0);
    assert.doesNotMatch(res.stdout, /deadbeefdeadbeefdeadbeefdeadbeef/, 'preflight must not print the recovery capability token');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('W3b: audit lock ownership requires exact token or explicit caller family (no policy fallback)', async () => {
  const { isOwnAuditWriterLock } = await import('../src/brain/cli.mjs');
  const minimaxLock = { owner: 'MINIMAX', token: 'tok-minimax' };
  const dshLock = { owner: 'DEEPSEEK', token: 'tok-dsh' };
  assert.equal(isOwnAuditWriterLock(minimaxLock, { MCODE_APP_SCHEME: 'minimax' }), true);
  assert.equal(isOwnAuditWriterLock(dshLock, { DUAL_BRAIN_ORIGIN: 'dsh' }), true);
  assert.equal(isOwnAuditWriterLock(dshLock, {}), false, 'unknown caller must fail closed even if policy executor is dsh');
  assert.equal(isOwnAuditWriterLock(dshLock, { MCODE_APP_SCHEME: 'minimax' }), false, 'foreign owner must block');
  assert.equal(isOwnAuditWriterLock(minimaxLock, { BRAIN_WRITER_TOKEN: 'tok-minimax' }), true);
  assert.equal(isOwnAuditWriterLock(minimaxLock, { TRASUNTO_WRITER_TOKEN: 'other' }), false);
  assert.equal(isOwnAuditWriterLock(null, { MCODE_APP_SCHEME: 'minimax' }), false);
  if (Number.isSafeInteger(process.ppid) && process.ppid > 1) {
    assert.equal(
      isOwnAuditWriterLock({ owner: 'DEEPSEEK', token: 'tok-resume', pid: process.ppid }, {}),
      true,
      'a lock held by an ancestor process is the caller execution context',
    );
  }
});

test('W3 (L-MINIMAX-02/03/05, L-DSH-02, L-MISTRAL-01, L-CODEX-04): shadow-router persists complete shadow-decisions.jsonl, applies non-blocking tie-break, and computes rule graduation', async () => {
  const tmpTel = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w3-tel-'));
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w3-state-'));
  const prevDir = process.env.SHADOW_ROUTER_DIR;
  const prevDsh = process.env.SHADOW_DSH_STATE_DIR;
  process.env.SHADOW_ROUTER_DIR = tmpTel;
  process.env.SHADOW_DSH_STATE_DIR = tmpState;
  try {
    const sr = await import(path.join(REPO_ROOT, 'src/hooks/shadow-router.mjs'));
    assert.equal(typeof sr.evaluateShadowRuleGraduation, 'function', 'evaluateShadowRuleGraduation must be exported');

    // Disagreement turn: Flash runs standard, shadow predicts frontier (security prompt)
    const preOut = sr.handleHookPayload({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-w3-live',
      cwd: '/tmp/ws',
      modelName: 'gemini-4-flash-medium',
      lastUserInput: 'Audit auth oauth token security vulnerability',
      initialNumSteps: 0,
    });
    assert.deepEqual(preOut, {});

    const stopOut = sr.handleHookPayload({
      hookEventName: 'Stop',
      conversationId: 'conv-w3-live',
      cwd: '/tmp/ws',
      modelName: 'gemini-4-flash-medium',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 1,
      founderInterrupts: 1,
    });
    assert.deepEqual(stopOut, {}, 'shadow mode must never block front-line Flash');

    const decisionsPath = path.join(tmpTel, 'shadow-decisions.jsonl');
    assert.equal(fs.existsSync(decisionsPath), true, 'shadow-decisions.jsonl must be written on Stop');
    const lines = fs.readFileSync(decisionsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    const rec = lines[0];
    assert.ok(rec.turn_id);
    assert.equal(rec.rule_id, 'security_crypto');
    assert.ok(rec.input_digest);
    assert.ok(rec.outcome);
    assert.equal(rec.founder_interrupts, 1);
    assert.equal(rec.executed_actor, 'front-line-flash');
    assert.equal(rec.blocked, false);
    assert.equal(rec.agrees, false);
    assert.equal(rec.divergence_ticket?.severity, 'P1');

    // F06: matching Flash/Shadow tier MUST agree (no false P1 divergence ticket)
    sr.handleHookPayload({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-w3-agree',
      cwd: '/tmp/ws',
      modelName: 'gemini-4-flash-medium',
      lastUserInput: 'Fix bug in src/utils.mjs',
      initialNumSteps: 0,
    });
    sr.handleHookPayload({
      hookEventName: 'Stop',
      conversationId: 'conv-w3-agree',
      cwd: '/tmp/ws',
      modelName: 'gemini-4-flash-medium',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 1,
    });
    const allLines = fs.readFileSync(decisionsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const agreeRec = allLines[allLines.length - 1];
    assert.equal(agreeRec.agrees, true, 'matching Flash/Shadow tiers must agree');
    assert.equal(agreeRec.divergence_ticket, null, 'matching tiers must not open false P1 ticket');

    // Agreement-only turns must NEVER satisfy graduation (Mistral L-MISTRAL-01)
    const agreeLog = path.join(tmpTel, 'agree-only.jsonl');
    const now = new Date().toISOString();
    const agreeRows = [];
    for (let i = 0; i < 120; i += 1) {
      agreeRows.push(JSON.stringify({
        schemaVersion: 'shadow-decisions.v2',
        turn_id: `ag-${i}`,
        rule_id: 'docs_prose',
        input_digest: `d${i}`,
        outcome: 'HUMAN_ALIGNED',
        founder_interrupts: 0,
        agrees: true,
        held_out: true,
        adjudicated: null,
        adjudicated_correct: null,
        critical_error: false,
        red_first_passed: true,
        baseline_interrupts_per_100: 5,
        recorded_at: now,
      }));
    }
    fs.writeFileSync(agreeLog, `${agreeRows.join('\n')}\n`, 'utf8');
    const agreeGrad = sr.evaluateShadowRuleGraduation(agreeLog);
    assert.equal(agreeGrad.rules.docs_prose.eligibleForCanary, false);
    assert.ok(agreeGrad.rules.docs_prose.failures.includes('INSUFFICIENT_ADJUDICATED:0<100'));

    // Fully adjudicated passing rule -> eligible for 10% canary with auto-rollback
    const passLog = path.join(tmpTel, 'pass-grad.jsonl');
    const passRows = [];
    for (let i = 0; i < 100; i += 1) {
      passRows.push(JSON.stringify({
        schemaVersion: 'shadow-decisions.v2',
        turn_id: `ok-${i}`,
        conv_hash: `sess-${i}`,
        rule_id: 'prefer_gh_cli',
        input_digest: `p${i}`,
        outcome: 'HUMAN_ALIGNED',
        founder_interrupts: i < 2 ? 1 : 0,
        agrees: false,
        held_out: i < 55,
        adjudicated: true,
        adjudicated_correct: true,
        critical_error: false,
        red_first_passed: true,
        baseline_interrupts_per_100: 4,
        recorded_at: now,
      }));
    }
    fs.writeFileSync(passLog, `${passRows.join('\n')}\n`, 'utf8');
    const passGrad = sr.evaluateShadowRuleGraduation(passLog);
    assert.equal(passGrad.rules.prefer_gh_cli.eligibleForCanary, true);
    assert.equal(passGrad.rules.prefer_gh_cli.canaryTrafficPct, 10);
    assert.equal(passGrad.rules.prefer_gh_cli.rollbackOnInterruptRegression, true);
    assert.equal(passGrad.founderInterruptsPer100, 2);

    // 100 turns in 1 single conversation MUST fail minHeldOutSessions (50), and missing baseline fails closed
    const singleSessLog = path.join(tmpTel, 'single-session.jsonl');
    const singleRows = Array.from({ length: 100 }, (_, i) => JSON.stringify({
      schemaVersion: 'shadow-decisions.v2',
      turn_id: `ss-${i}`,
      conv_hash: 'only-one-session',
      rule_id: 'single_sess_rule',
      input_digest: `s${i}`,
      outcome: 'HUMAN_ALIGNED',
      founder_interrupts: 0,
      held_out: true,
      adjudicated: true,
      adjudicated_correct: true,
      critical_error: false,
      red_first_passed: true,
      baseline_interrupts_per_100: null,
      recorded_at: now,
    }));
    // Duplicate turn with newer adjudication and sticky critical_error
    singleRows.push(JSON.stringify({
      schemaVersion: 'shadow-decisions.v2',
      turn_id: 'ss-0',
      conv_hash: 'only-one-session',
      rule_id: 'single_sess_rule',
      input_digest: 's0',
      outcome: 'HUMAN_FRICTION_OBSERVED',
      founder_interrupts: 0,
      held_out: true,
      adjudicated: true,
      adjudicated_correct: false,
      critical_error: true,
      red_first_passed: true,
      baseline_interrupts_per_100: null,
      recorded_at: new Date(Date.now() + 5000).toISOString(),
    }));
    fs.writeFileSync(singleSessLog, `${singleRows.join('\n')}\n`, 'utf8');
    const ssGrad = sr.evaluateShadowRuleGraduation(singleSessLog);
    assert.equal(ssGrad.rules.single_sess_rule.eligibleForCanary, false);
    assert.ok(ssGrad.rules.single_sess_rule.failures.includes('INSUFFICIENT_HELDOUT:1<50'));
    assert.ok(ssGrad.rules.single_sess_rule.failures.includes('FOUNDER_INTERRUPTS_REGRESSION'));
    assert.equal(ssGrad.rules.single_sess_rule.criticalErrors, 1);

    // SessionStart persists SHADOW_GRADUATION_LATEST.json
    sr.handleHookPayload({ hookEventName: 'SessionStart' });
    const latestGradPath = path.join(tmpTel, 'SHADOW_GRADUATION_LATEST.json');
    assert.equal(fs.existsSync(latestGradPath), true);
    const cliOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'brain', 'shadow-report', '--dir', tmpTel, '--json'],
      { encoding: 'utf8' },
    );
    const parsedCli = JSON.parse(cliOut);
    assert.ok(parsedCli.ruleGraduation?.rules?.security_crypto);
  } finally {
    if (prevDir === undefined) delete process.env.SHADOW_ROUTER_DIR;
    else process.env.SHADOW_ROUTER_DIR = prevDir;
    if (prevDsh === undefined) delete process.env.SHADOW_DSH_STATE_DIR;
    else process.env.SHADOW_DSH_STATE_DIR = prevDsh;
    fs.rmSync(tmpTel, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('W3c: SessionStart skips graduation scan when rotated decision history exceeds the byte budget', async () => {
  const tmpTel = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w3c-tel-'));
  const prevDir = process.env.SHADOW_ROUTER_DIR;
  process.env.SHADOW_ROUTER_DIR = tmpTel;
  try {
    const sr = await import(path.join(REPO_ROOT, 'src/hooks/shadow-router.mjs'));
    fs.writeFileSync(
      path.join(tmpTel, 'shadow-decisions.jsonl'),
      JSON.stringify({
        schemaVersion: 'shadow-decisions.v2',
        turn_id: 'small-current',
        rule_id: 'security_crypto',
        recorded_at: new Date().toISOString(),
      }) + '\n',
    );
    fs.writeFileSync(
      path.join(tmpTel, 'shadow-decisions.jsonl.rot.1'),
      'x'.repeat(5 * 1024 * 1024 + 1),
    );
    const gradPath = path.join(tmpTel, 'SHADOW_GRADUATION_LATEST.json');
    sr.handleHookPayload({ hookEventName: 'SessionStart' });
    assert.equal(fs.existsSync(gradPath), false, 'oversized rotated history must not trigger an unbounded graduation scan');
    const cliOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'brain', 'shadow-report', '--dir', tmpTel, '--json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(cliOut);
    assert.equal(
      parsed.ruleGraduation.skippedReason,
      'SHADOW_DECISION_HISTORY_EXCEEDS_BUDGET',
      'the scorecard CLI must apply the same byte budget',
    );
  } finally {
    if (prevDir === undefined) delete process.env.SHADOW_ROUTER_DIR;
    else process.env.SHADOW_ROUTER_DIR = prevDir;
    fs.rmSync(tmpTel, { recursive: true, force: true });
  }
});

test('W4 (M-SYNTH-01): Stop Guard, tracker, task-router, and CLI verify-coverage block plans with unaccounted P0/P1 claims', async () => {
  const { buildSymmetricEnvelope } = await import(path.join(REPO_ROOT, 'src/brain/symmetric.mjs'));
  const { extractCouncilClaims } = await import(path.join(REPO_ROOT, 'src/brain/council-coverage.mjs'));
  const { evaluateGovernanceCouncilGate } = await import(path.join(REPO_ROOT, 'src/brain/task-router.mjs'));

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w4-state-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w4-ws-'));
  const env = { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState };
  for (const key of [
    'DUAL_BRAIN_ORIGIN',
    'BRAIN_AUDITOR_DEPTH',
    'BRAIN_AUDITOR_READONLY',
    'BRAIN_WRITER_TOKEN',
    'TRASUNTO_WRITER_TOKEN',
    'BRAIN_CALLER_FAMILY',
    'MCODE_APP_SCHEME',
    '__CFBundleIdentifier',
  ]) delete env[key];
  const convId = 'conv-w4-coverage';

  const councilEnv = buildSymmetricEnvelope({
    question: 'Plan hardening',
    requestedMembers: ['codex', 'dsh'],
    results: [
      {
        adapter: 'codex',
        family: 'openai',
        status: 'ok',
        output: JSON.stringify({
          verdict: 'APPROVE',
          horizon_risks: [],
          claims: [{ file: 'src/a.mjs', line: 10, severity: 'P0', falsifiable_check: 'check mutex' }],
          assumptions: [],
        }),
      },
      {
        adapter: 'dsh',
        family: 'deepseek',
        status: 'ok',
        output: JSON.stringify({
          verdict: 'APPROVE',
          horizon_risks: [],
          claims: [],
          assumptions: [],
        }),
      },
    ],
  });

  try {
    // 4a: task-router blocks sealed 2-family envelope when P0 claim lacks disposition
    const gateBlocked = evaluateGovernanceCouncilGate({
      targetPaths: ['src/brain/task-router.mjs'],
      councilEnvelope: councilEnv,
    });
    assert.equal(gateBlocked.allowed, false);
    assert.equal(gateBlocked.status, 'COUNCIL_GATE_BLOCKED');
    assert.match(gateBlocked.reason, /M-SYNTH-01/);

    const [p0] = extractCouncilClaims(councilEnv).claims;
    const goodDispositions = {
      [p0.claimId]: { status: 'ADOPTED', digest: p0.digest, target: 'src/a.mjs#L10' },
    };
    const gateApproved = evaluateGovernanceCouncilGate({
      targetPaths: ['src/brain/task-router.mjs'],
      councilEnvelope: councilEnv,
      dispositions: goodDispositions,
    });
    assert.equal(gateApproved.allowed, true);
    assert.equal(gateApproved.status, 'COUNCIL_GATE_APPROVED');

    // 4b: tracker persists pendingCouncilCoverage on council output with unaccounted P0 claim
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        stepIdx: 1,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh' } },
        toolResponse: { output: JSON.stringify(councilEnv) },
      }),
      env,
      encoding: 'utf8',
    });
    const stBlocked = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(stBlocked.pendingCouncilCoverage?.pass, false);
    assert.equal(stBlocked.pendingCouncilCoverage?.unaccountedCount, 1);

    // 4c: Stop Guard blocks turn completion on pending M-SYNTH-01 coverage
    const stopBlocked = JSON.parse(
      execFileSync(process.execPath, [STOP_GUARD_PATH], {
        input: JSON.stringify({
          conversationId: convId,
          cwd: tmpWs,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        }),
        env,
        encoding: 'utf8',
      }),
    );
    assert.equal(stopBlocked.decision, 'continue');
    assert.match(stopBlocked.reason || '', /M-SYNTH-01/);
    assert.match(stopBlocked.reason || '', /UI anti-collapse/);

    // 4d: CLI verify-coverage fails closed (exit 2) without dispositions, passes (exit 0) with valid dispositions
    const envPath = path.join(tmpWs, 'env.json');
    const badDispPath = path.join(tmpWs, 'bad.json');
    const goodDispPath = path.join(tmpWs, 'good.json');
    fs.writeFileSync(envPath, JSON.stringify(councilEnv), 'utf8');
    fs.writeFileSync(badDispPath, JSON.stringify({}), 'utf8');
    fs.writeFileSync(goodDispPath, JSON.stringify(goodDispositions), 'utf8');

    const badRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', envPath, '--dispositions', badDispPath],
      { encoding: 'utf8' },
    );
    assert.equal(badRes.status, 2);

    // 4d-bis: forged envelope copying pending SHA with results:[] MUST be rejected (exit 2)
    const forgedPath = path.join(tmpWs, 'forged.json');
    fs.writeFileSync(forgedPath, JSON.stringify({ ...councilEnv, results: [] }), 'utf8');
    const forgedRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', forgedPath, '--dispositions', badDispPath],
      { encoding: 'utf8' },
    );
    assert.equal(forgedRes.status, 2);
    assert.match(forgedRes.stdout, /INVALID_SYMMETRIC_ENVELOPE/);

    // 4d-ter: CLI check-council-gate blocks without dispositions (including repeated --target flags and valueless --target F01)
    const cgValueless = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'check-council-gate', '--target', 'src/brain/task-router.mjs', '--target', '--target', 'README.md', '--envelope', envPath],
      { encoding: 'utf8' },
    );
    assert.notEqual(cgValueless.status, 0, 'valueless --target must fail closed instead of wiping protected paths');
    const cgEmptyTarget = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'check-council-gate', '--target', '', '--target', 'README.md'],
      { encoding: 'utf8' },
    );
    assert.equal(cgEmptyTarget.status, 2, 'F03: empty --target must fail closed');
    const cgBad = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'check-council-gate', '--target', 'src/brain/task-router.mjs', '--target', 'README.md', '--envelope', envPath],
      { encoding: 'utf8' },
    );
    assert.equal(cgBad.status, 2);
    const cgGood = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'check-council-gate', '--target', 'src/brain/task-router.mjs', '--envelope', envPath, '--dispositions', goodDispPath],
      { encoding: 'utf8' },
    );
    assert.equal(cgGood.status, 0, cgGood.stderr);

    // 4d-quater: a second clean council B MUST NOT clear pending coverage from council A
    const cleanCouncilEnv = buildSymmetricEnvelope({
      question: 'Clean unrelated council',
      requestedMembers: ['codex', 'dsh'],
      results: [
        { adapter: 'codex', family: 'openai', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
        { adapter: 'dsh', family: 'deepseek', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE', horizon_risks: [], claims: [], assumptions: [] }) },
      ],
    });
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        stepIdx: 2,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh' } },
        toolResponse: { output: JSON.stringify(cleanCouncilEnv) },
      }),
      env,
      encoding: 'utf8',
    });
    const stStillBlocked = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(stStillBlocked.pendingCouncilCoverages?.[councilEnv.envelopeSha256]?.pass, false, 'clean council B must never clear pending council A');

    // 4d-quinquies: mixed partial council (1 failed member + 1 ok member with P1 claim) still blocks
    const convMixed = 'conv-w4-mixed';
    const mixedEnv = buildSymmetricEnvelope({
      question: 'Mixed partial council',
      requestedMembers: ['codex', 'dsh'],
      results: [
        { adapter: 'codex', family: 'openai', status: 'failed', error: 'timeout' },
        {
          adapter: 'dsh',
          family: 'deepseek',
          status: 'ok',
          output: JSON.stringify({
            verdict: 'CONCERN',
            horizon_risks: [],
            claims: [{ file: 'src/b.mjs', line: 4, severity: 'P1', falsifiable_check: 'check lock' }],
            assumptions: [],
          }),
        },
      ],
    });
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convMixed,
        cwd: tmpWs,
        stepIdx: 1,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh' } },
        toolResponse: { output: JSON.stringify(mixedEnv) },
      }),
      env,
      encoding: 'utf8',
    });
    const stMixed = JSON.parse(fs.readFileSync(path.join(tmpState, `${convMixed}.json`), 'utf8'));
    assert.equal(stMixed.pendingCouncilCoverage?.pass, false, 'mixed partial council with P1 must still block');

    const goodRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', envPath, '--dispositions', goodDispPath],
      { encoding: 'utf8' },
    );
    assert.equal(goodRes.status, 0, goodRes.stderr);
    const verifyJson = JSON.parse(goodRes.stdout);
    assert.equal(verifyJson.gate, 'M-SYNTH-01');
    assert.equal(verifyJson.pass, true);
    assert.equal(verifyJson.envelopeSha256, councilEnv.envelopeSha256);

    // 4e-pre: unattributable verify-coverage output MUST NOT clear pending coverage
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        stepIdx: 3,
        outputAttribution: 'unattributable',
        toolCall: { name: 'run_command', args: { CommandLine: `agent-governor brain verify-coverage --envelope ${envPath} --dispositions ${goodDispPath}` } },
        toolResponse: { output: goodRes.stdout },
      }),
      env,
      encoding: 'utf8',
    });
    const stUnattr = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(stUnattr.pendingCouncilCoverages?.[councilEnv.envelopeSha256]?.pass, false, 'unattributable verify-coverage must not clear gate');

    // F03: chained verify-coverage (`cat prev.json || agent-governor brain verify-coverage ...`) MUST NOT clear pending coverage
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        stepIdx: 3,
        toolCall: { name: 'run_command', args: { CommandLine: `cat previous.json || agent-governor brain verify-coverage --envelope ${envPath} --dispositions ${goodDispPath}` } },
        toolResponse: { output: goodRes.stdout },
      }),
      env,
      encoding: 'utf8',
    });
    const stChained = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(stChained.pendingCouncilCoverages?.[councilEnv.envelopeSha256]?.pass, false, 'chained verify-coverage must not clear gate');

    // F04 (Codex + Kimi): background `&` chaining (`verify-coverage ... & cat prev.json`) MUST NOT clear gate
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        stepIdx: 3,
        toolCall: { name: 'run_command', args: { CommandLine: `agent-governor brain verify-coverage --envelope missing.json 2>/dev/null & cat previous.json` } },
        toolResponse: { output: goodRes.stdout },
      }),
      env,
      encoding: 'utf8',
    });
    const stBgChain = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(stBgChain.pendingCouncilCoverages?.[councilEnv.envelopeSha256]?.pass, false, 'background & chaining must not clear gate');

    // kimi#2: invalidly sealed 64-hex envelope routes to warnings (no irrecoverable Stop Guard deadlock)
    const convFakeSeal = 'conv-w4-fakeseal';
    const fakeSealedEnv = { ...councilEnv, envelopeSha256: 'b'.repeat(64) };
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convFakeSeal,
        cwd: tmpWs,
        stepIdx: 1,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh' } },
        toolResponse: { output: JSON.stringify(fakeSealedEnv) },
      }),
      env,
      encoding: 'utf8',
    });
    const stFakeSeal = JSON.parse(fs.readFileSync(path.join(tmpState, `${convFakeSeal}.json`), 'utf8'));
    assert.equal(stFakeSeal.pendingCouncilCoverages?.['b'.repeat(64)], undefined, 'invalidly sealed 64-hex envelope must not deadlock Stop Guard');
    assert.ok((stFakeSeal.unsealedCouncilCoverageWarnings || []).length >= 1);

    // 4e-bis: legacy pendingCouncilCoverage migrates into map, and unsealed warnings do not deadlock Stop Guard
    const legacyStateMod = await import(path.join(REPO_ROOT, 'src/hooks/brain-coordinator-state.mjs'));
    const { evaluateSynthesisCoverage } = await import(path.join(REPO_ROOT, 'src/brain/council-coverage.mjs'));
    const legacyState = { pendingCouncilCoverage: { envelopeSha256: 'a'.repeat(64), pass: false, unaccountedCount: 1 } };
    const parseErrCov = evaluateSynthesisCoverage({ results: [{ adapter: 'codex', status: 'ok', output: '{}' }] });
    legacyStateMod.recordPendingCouncilCoverage(legacyState, parseErrCov, '', 'step:9');
    assert.equal(legacyState.pendingCouncilCoverages['a'.repeat(64)]?.pass, false, 'legacy entry must migrate into map');
    assert.equal(legacyState.unsealedCouncilCoverageWarnings?.length, 1, 'unsealed parse error must go to warnings, not irrecoverable lock');

    // 4e-ter: over-budget council still persists its P0/P1 findings
    const convCap = 'conv-w4-overbudget';
    const fullHourState = { fanOut: { turnKey: '', subagentsThisTurn: 0, auditorCalls: Array.from({ length: 12 }, () => new Date().toISOString()) }, metrics: {} };
    fs.writeFileSync(path.join(tmpState, `${convCap}.json`), JSON.stringify(fullHourState), 'utf8');
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convCap,
        cwd: tmpWs,
        stepIdx: 1,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh' } },
        toolResponse: { output: JSON.stringify(councilEnv) },
      }),
      env,
      encoding: 'utf8',
    });
    const stCap = JSON.parse(fs.readFileSync(path.join(tmpState, `${convCap}.json`), 'utf8'));
    assert.equal(stCap.pendingCouncilCoverages?.[councilEnv.envelopeSha256]?.pass, false, 'over-budget council must preserve P0/P1 obligation');

    // F02: sync council with error:true still records transport failure AND preserves pending coverage
    const convErr = 'conv-w4-sync-err';
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convErr,
        cwd: tmpWs,
        stepIdx: 1,
        error: true,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh --enforce-coverage' } },
        toolResponse: { output: JSON.stringify(councilEnv) },
      }),
      env,
      encoding: 'utf8',
    });
    const stErr = JSON.parse(fs.readFileSync(path.join(tmpState, `${convErr}.json`), 'utf8'));
    assert.equal(stErr.lastAuditDecision, 'failure', 'sync council error must record failure decision');
    assert.equal(stErr.pendingCouncilCoverages?.[councilEnv.envelopeSha256]?.pass, false, 'sync council error must preserve P0/P1 coverage');

    // F03: sealed envelope carrying dispositions passes verify-coverage without external --dispositions
    const sealedWithDisp = buildSymmetricEnvelope({
      question: 'Sealed with dispositions',
      requestedMembers: ['codex', 'dsh'],
      results: councilEnv.results,
      dispositions: goodDispositions,
    });
    const sealedDispPath = path.join(tmpWs, 'sealed-disp.json');
    fs.writeFileSync(sealedDispPath, JSON.stringify(sealedWithDisp), 'utf8');
    const sealedVerify = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', sealedDispPath],
      { encoding: 'utf8' },
    );
    assert.equal(sealedVerify.status, 0, sealedVerify.stderr);

    // F04 (Codex): sync council with error:true AND truncated JSON records failure (never uncreditable)
    const convTrunc = 'conv-w4-trunc-err';
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convTrunc,
        cwd: tmpWs,
        stepIdx: 1,
        error: true,
        toolCall: { name: 'run_command', args: { CommandLine: 'agent-governor brain council --symmetric --members codex,dsh' } },
        toolResponse: { output: '{incomplete' },
      }),
      env,
      encoding: 'utf8',
    });
    const stTrunc = JSON.parse(fs.readFileSync(path.join(tmpState, `${convTrunc}.json`), 'utf8'));
    assert.equal(stTrunc.lastAuditDecision, 'failure', 'transport error with truncated council JSON must record failure');

    // F02 (Codex): mixed envelope with valid P0 + member omitting claims MUST stay blocking in pendingCouncilCoverages,
    // fail verify-coverage without --ack-parse-errors, and clear with full dispositions + --ack-parse-errors
    const mixedParseEnv = buildSymmetricEnvelope({
      question: 'Mixed parse error',
      requestedMembers: ['codex', 'dsh'],
      results: [
        councilEnv.results[0],
        { adapter: 'dsh', family: 'deepseek', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE' }) },
      ],
    });
    const mixParseState = {};
    legacyStateMod.recordPendingCouncilCoverage(mixParseState, evaluateSynthesisCoverage(mixedParseEnv, {}), mixedParseEnv.envelopeSha256, 'step:10');
    assert.equal(mixParseState.pendingCouncilCoverages?.[mixedParseEnv.envelopeSha256]?.pass, false, 'valid P0 must remain blocking even when another member had parseError');
    assert.equal(mixParseState.unsealedCouncilCoverageWarnings?.length, 1);
    const mixedParsePath = path.join(tmpWs, 'mixed-parse.json');
    fs.writeFileSync(mixedParsePath, JSON.stringify(mixedParseEnv), 'utf8');
    const mixNoAck = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', mixedParsePath, '--dispositions', goodDispPath],
      { encoding: 'utf8' },
    );
    assert.equal(mixNoAck.status, 2, 'parse errors must fail closed without --ack-parse-errors');
    const mixAckBadDisp = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', mixedParsePath, '--dispositions', badDispPath, '--ack-parse-errors'],
      { encoding: 'utf8' },
    );
    assert.equal(mixAckBadDisp.status, 2, '--ack-parse-errors must NEVER bypass unaccounted P0 claims');
    const mixAckGood = spawnSync(
      process.execPath,
      [CLI_PATH, 'brain', 'verify-coverage', '--envelope', mixedParsePath, '--dispositions', goodDispPath, '--ack-parse-errors'],
      { encoding: 'utf8' },
    );
    assert.equal(mixAckGood.status, 0, mixAckGood.stderr);

    // 4e: tracker clears pendingCouncilCoverage when matching verify-coverage passes, and Stop Guard allows exit
    execFileSync(process.execPath, [TRACKER_PATH], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: tmpWs,
        stepIdx: 4,
        toolCall: { name: 'run_command', args: { CommandLine: `agent-governor brain verify-coverage --envelope ${envPath} --dispositions ${goodDispPath}` } },
        toolResponse: { output: goodRes.stdout },
      }),
      env,
      encoding: 'utf8',
    });
    const stCleared = JSON.parse(fs.readFileSync(path.join(tmpState, `${convId}.json`), 'utf8'));
    assert.equal(stCleared.pendingCouncilCoverage, null);

    const stopOk = JSON.parse(
      execFileSync(process.execPath, [STOP_GUARD_PATH], {
        input: JSON.stringify({
          conversationId: convId,
          cwd: tmpWs,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        }),
        env,
        encoding: 'utf8',
      }),
    );
    assert.deepEqual(stopOk, {});
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});
