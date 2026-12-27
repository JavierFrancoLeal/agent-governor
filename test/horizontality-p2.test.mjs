import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRACKER = path.join(ROOT, 'src', 'hooks', 'brain-coordinator-tracker.mjs');
const COMMIT_GUARD = path.join(ROOT, 'src', 'hooks', 'brain-coordinator-commit-guard.mjs');
const MINIMAX_HOOK = path.join(ROOT, 'src', 'hooks', 'minimax-dispatch.mjs');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(dir) {
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return dir;
}

test('P1-A: truncated background task preview recovers full VERDICT from steps/<N>/output.txt', async () => {
  const tmpHome = mkTmp('ag-p1a-home-');
  const stateDir = path.join(tmpHome, '.agent-governor', 'state');
  const brainDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain');
  const convId = 'conv-p1a-trunc-1234';
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  const stepsDir = path.join(brainDir, convId, '.system_generated', 'steps', '53');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(stepsDir, { recursive: true });

  const stepOutPath = path.join(stepsDir, 'output.txt');
  fs.writeFileSync(
    stepOutPath,
    'Command exited with code 0.\n\nCommand output:\nChecked all files carefully.\n\nVERDICT: PASS\n',
  );

  const taskId = `${convId}/task-53`;
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  const msg = {
    step_index: 56,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content:
      `[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\n` +
      `The tool's output was truncated due to being too long. You can find the full output in a file at file://${stepOutPath}.\n\n` +
      `Here is a preview with the middle of the output truncated:\n` +
      `Command exited with code 0.\n\nCommand output:\nWARNING: truncated preview without verdict line`,
  };
  fs.writeFileSync(transcriptPath, JSON.stringify(msg) + '\n');

  const repo = initRepo(mkTmp('ag-p1a-repo-'));
  const prevStateDir = process.env.AGENT_GOVERNOR_STATE_DIR;
  const prevBrainDir = process.env.AGENT_GOVERNOR_BRAIN_DIR;
  process.env.AGENT_GOVERNOR_STATE_DIR = stateDir;
  process.env.AGENT_GOVERNOR_BRAIN_DIR = brainDir;
  try {
    const { defaultState, reconcilePendingBackgroundAudits } = await import(
      `../src/hooks/brain-coordinator-state.mjs?p1a=${Date.now()}`
    );
    const { auditSnapshot } = await import('../src/hooks/audit-snapshot.mjs');
    const snap = auditSnapshot(repo);
    const state = defaultState();
    state.lastMutationStep = 10;
    state.lastProMutationStep = 10;
    state.pendingBackgroundAudits = [
      {
        taskId,
        logPath: path.join(brainDir, convId, '.system_generated', 'tasks', 'task-53.log'),
        transcriptOffset: 0,
        stepIdx: 11,
        prevProMut: 10,
        prevProAudit: 0,
        auditOrigin: 'direct',
        outputAttribution: '',
        audit: { provider: 'codex', tier: 'pro', detail: 'codex:exec:frontier' },
        target: snap,
        createdAt: new Date().toISOString(),
      },
    ];
    const policy = {
      primaryBrain: 'antigravity',
      verifiers: ['codex', 'mistral-vibe'],
      families: { antigravity: 'google', codex: 'openai', 'mistral-vibe': 'mistral' },
      minIndependentVerifiers: 2,
      council: {},
    };
    const changed = reconcilePendingBackgroundAudits(convId, state, policy);
    assert.equal(changed, true);
    assert.equal(state.pendingBackgroundAudits.length, 0);
    assert.equal(state.byProvider.codex.lastProStep, 11, 'must recover VERDICT: PASS from steps/53/output.txt');
    assert.equal(state.lastAuditDecision, 'vote');

    // F-01 regression: structured JSON brain-audit envelope inside truncated steps/<N>/output.txt
    // must strip the "Command exited with code 0.\n\nCommand output:\n" banner so JSON.parse succeeds.
    const jsonStepDir = path.join(brainDir, convId, '.system_generated', 'steps', '54');
    fs.mkdirSync(jsonStepDir, { recursive: true });
    const jsonStepOut = path.join(jsonStepDir, 'output.txt');
    fs.writeFileSync(
      jsonStepOut,
      'Created At: 2026-12-27\nCommand exited with code 0.\n\nCommand output:\n' +
        JSON.stringify({ auditor: 'mistral-vibe', family: 'mistral', tier: 'standard', status: 'ok', verdict: 'PASS', audit: '' }) +
        '\n',
    );
    const jsonTaskId = `${convId}/task-54`;
    const jsonMsg = {
      step_index: 57,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content:
        `[Message] sender=${jsonTaskId} content=Task id "${jsonTaskId}" finished with result:\n` +
        `The tool's output was truncated due to being too long. You can find the full output in a file at file://${jsonStepOut}.\n\n` +
        `Command exited with code 0.\n\nCommand output:\n{"auditor":"mistral-vibe"...truncated`,
    };
    fs.appendFileSync(transcriptPath, JSON.stringify(jsonMsg) + '\n');
    state.pendingBackgroundAudits = [
      {
        taskId: jsonTaskId,
        logPath: path.join(brainDir, convId, '.system_generated', 'tasks', 'task-54.log'),
        transcriptOffset: 0,
        stepIdx: 12,
        prevProMut: 10,
        prevProAudit: 11,
        auditOrigin: 'direct',
        outputAttribution: '',
        audit: { provider: 'mistral-vibe', tier: 'pro', detail: 'agent-governor:audit(mistral-vibe/pro)', isBrainAudit: true },
        target: snap,
        createdAt: new Date().toISOString(),
      },
    ];
    const changedJson = reconcilePendingBackgroundAudits(convId, state, policy);
    assert.equal(changedJson, true);
    assert.equal(state.byProvider['mistral-vibe'].lastProStep, 12, 'must parse JSON envelope after stripping Command output banner');
    assert.equal(state.lastAuditDecision, 'vote');

    // F-01 regression: partial task-<N>.log must not shadow complete steps/<N>/output.txt
    const tasksDir = path.join(brainDir, convId, '.system_generated', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    const partialLog = path.join(tasksDir, 'task-55.log');
    fs.writeFileSync(partialLog, 'Checked partial line.\n');
    const fullStepDir = path.join(brainDir, convId, '.system_generated', 'steps', '55');
    fs.mkdirSync(fullStepDir, { recursive: true });
    const fullStepOut = path.join(fullStepDir, 'output.txt');
    fs.writeFileSync(fullStepOut, 'Command exited with code 0.\n\nCommand output:\nChecked all files carefully.\n\nVERDICT: PASS\n');
    const t55 = `${convId}/task-55`;
    fs.appendFileSync(transcriptPath, JSON.stringify({
      step_index: 58, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${t55} content=Task id "${t55}" finished with result:\nThe tool's output was truncated due to being too long. You can find the full output in a file at file://${fullStepOut}.\n\nCommand exited with code 0.\n\nCommand output:\ntruncated`,
    }) + '\n');
    state.pendingBackgroundAudits = [{
      taskId: t55, logPath: partialLog, transcriptOffset: 0, stepIdx: 13, prevProMut: 10, prevProAudit: 12,
      auditOrigin: 'direct', outputAttribution: '', audit: { provider: 'codex', tier: 'pro', detail: 'codex:exec' },
      target: snap, createdAt: new Date().toISOString(),
    }];
    assert.equal(reconcilePendingBackgroundAudits(convId, state, policy), true);
    assert.equal(state.byProvider.codex.lastProStep, 13, 'F-01: full step output must beat partial task log');

    // F-01 spoof regression: auditor output mentioning ANOTHER step's output.txt must NEVER hijack a REJECT into PASS
    const t57 = `${convId}/task-57`;
    const spoofLog = path.join(tasksDir, 'task-57.log');
    fs.writeFileSync(spoofLog, `See /.system_generated/steps/53/output.txt\nVERDICT: REJECT\n`);
    fs.appendFileSync(transcriptPath, JSON.stringify({
      step_index: 60, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${t57} content=Task id "${t57}" finished with result:\nCommand exited with code 0.\n\nCommand output:\nSee /.system_generated/steps/53/output.txt\nVERDICT: REJECT\n`,
    }) + '\n');
    state.pendingBackgroundAudits = [{
      taskId: t57, logPath: spoofLog, transcriptOffset: 0, stepIdx: 15, prevProMut: 10, prevProAudit: 13,
      auditOrigin: 'direct', outputAttribution: '', audit: { provider: 'codex', tier: 'pro', detail: 'codex:exec' },
      target: snap, createdAt: new Date().toISOString(),
    }];
    assert.equal(reconcilePendingBackgroundAudits(convId, state, policy), true);
    assert.equal(state.lastAuditDecision, 'veto', 'F-01 spoof: foreign stepRef in output must never turn REJECT into PASS');

    // F-02 regression: non-zero exit with JSON error envelope attributes failure to named auditor
    const errStepDir = path.join(brainDir, convId, '.system_generated', 'steps', '56');
    fs.mkdirSync(errStepDir, { recursive: true });
    const errStepOut = path.join(errStepDir, 'output.txt');
    fs.writeFileSync(errStepOut, 'Command exited with code 1.\n\nCommand output:\n{"auditor":"mistral-vibe","status":"error"}\n');
    const t56 = `${convId}/task-56`;
    fs.appendFileSync(transcriptPath, JSON.stringify({
      step_index: 59, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${t56} content=Task id "${t56}" finished with result:\nThe tool's output was truncated due to being too long. You can find the full output in a file at file://${errStepOut}.\n\nCommand exited with code 1.\n\nCommand output:\ntruncated`,
    }) + '\n');
    state.pendingBackgroundAudits = [{
      taskId: t56, logPath: path.join(tasksDir, 'task-56.log'), transcriptOffset: 0, stepIdx: 14, prevProMut: 10, prevProAudit: 13,
      auditOrigin: 'direct', outputAttribution: '', audit: { provider: 'codex', tier: 'pro', detail: 'agent-governor:audit', isBrainAudit: true },
      target: snap, createdAt: new Date().toISOString(),
    }];
    const codexFailsBefore = state.byProvider.codex.failedCount;
    const vibeFailsBefore = state.byProvider['mistral-vibe'].failedCount;
    assert.equal(reconcilePendingBackgroundAudits(convId, state, policy), true);
    assert.equal(state.byProvider.codex.failedCount, codexFailsBefore, 'F-02: failure must not blame queued codex');
    assert.equal(state.byProvider['mistral-vibe'].failedCount, vibeFailsBefore + 1, 'F-02: failure must attribute to named mistral-vibe');
  } finally {
    if (prevStateDir === undefined) delete process.env.AGENT_GOVERNOR_STATE_DIR;
    else process.env.AGENT_GOVERNOR_STATE_DIR = prevStateDir;
    if (prevBrainDir === undefined) delete process.env.AGENT_GOVERNOR_BRAIN_DIR;
    else process.env.AGENT_GOVERNOR_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('P1-B: tracker credits read-only vibe smart-approve and codex stdin redirect without false mutations', () => {
  const tmpHome = mkTmp('ag-p1b-home-');
  const govDir = path.join(tmpHome, '.agent-governor');
  const stateDir = path.join(govDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(govDir, 'policy.json'),
    JSON.stringify({
      version: 2,
      activeAdapters: ['antigravity', 'codex', 'mistral-vibe'],
      roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'mistral-vibe' },
      quorum: { minIndependentVerifiers: 2 },
    }),
  );

  const repo = initRepo(mkTmp('ag-p1b-repo-'));
  const convId = 'conv-p1b-audit-1234';
  const env = { ...process.env, HOME: tmpHome, AGENT_GOVERNOR_STATE_DIR: stateDir };
  delete env.BRAIN_AUDITOR_DEPTH;
  delete env.DUAL_BRAIN_ORIGIN;

  const runTracker = (cmd, outputText) => {
    const res = spawnSync(process.execPath, [TRACKER], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
        toolResponse: { output: outputText },
      }),
      encoding: 'utf8',
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(fs.readFileSync(path.join(stateDir, `${convId}.json`), 'utf8'));
  };

  try {
    // 1. Read-only vibe with --approval-policy smart-approve + --enabled-tools read_file MUST credit audit, NOT mutate
    const st1 = runTracker(
      `vibe --output text --approval-policy smart-approve --enabled-tools read_file --workdir "${repo}" -p "audit"`,
      'Looks clean.\nVERDICT: PASS\n',
    );
    assert.equal(st1.lastProMutationStep, 0, 'read-only vibe smart-approve must NOT arm mutation');
    assert.ok(st1.byProvider['mistral-vibe'].lastProStep > 0, 'read-only vibe smart-approve must credit audit');

    // 2. Codex exec -s read-only with stdin redirect `< /tmp/prompt.txt` MUST credit audit
    const st2 = runTracker(
      `codex exec --ignore-user-config -s read-only --ephemeral -m gpt-6.3-astra -c model_reasoning_effort=high -C "${repo}" < /tmp/audit-prompt.txt`,
      'VERDICT: PASS\n',
    );
    assert.equal(st2.lastProMutationStep, 0, 'read-only codex stdin redirect must NOT arm mutation');
    assert.ok(st2.byProvider.codex.lastProStep > 0, 'read-only codex stdin redirect must credit audit');

    // 3. Fail-closed: vibe smart-approve WITHOUT read-only --enabled-tools MUST still arm mutation
    const st3 = runTracker(
      `vibe --output text --approval-policy smart-approve --workdir "${repo}" -p "edit"`,
      'done\nVERDICT: PASS\n',
    );
    assert.ok(st3.lastProMutationStep > 0, 'unbounded vibe smart-approve without read-only tools must arm mutation');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('P2-A & P2-B: MiniMax read-only auditor never acquires writer.lock; skill & tool_search allowed, mcp_invoke denied', () => {
  const tmpHome = mkTmp('ag-p2ab-home-');
  const repo = initRepo(mkTmp('ag-p2ab-repo-'));
  const hooksData = path.join(tmpHome, 'hooks-state');
  fs.mkdirSync(hooksData, { recursive: true });

  const baseEnv = {
    ...process.env,
    HOME: tmpHome,
    AGENT_GOVERNOR_ROOT: ROOT,
    MINIMAX_HOOKS_DATA: hooksData,
  };
  delete baseEnv.BRAIN_AUDITOR_DEPTH;
  delete baseEnv.DUAL_BRAIN_ORIGIN;

  try {
    // P2-B (F3): skill and tool_search allowed; mcp_invoke remains denied fail-closed
    for (const tool of ['skill', 'tool_search']) {
      const res = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
        input: JSON.stringify({ session_id: 's-f3', cwd: repo, tool_name: tool, tool_input: {} }),
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(res.status, 0, `${tool} should be allowed as read-only host tool: ${res.stderr}`);
    }
    const mcpRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
      input: JSON.stringify({ session_id: 's-f3', cwd: repo, tool_name: 'mcp_invoke', tool_input: {} }),
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.equal(mcpRes.status, 2, 'mcp_invoke must remain denied fail-closed');

    // P2-A: read-only auditor (BRAIN_AUDITOR_READONLY=1) must allow verified read-only commands
    // without acquiring writer.lock, and MUST deny write/edit, mutating bash, and self-audit commands.
    const auditorEnv = { ...baseEnv, BRAIN_AUDITOR_DEPTH: '1', BRAIN_AUDITOR_READONLY: '1' };
    const bashRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
      input: JSON.stringify({
        session_id: 's-auditor',
        cwd: repo,
        tool_name: 'bash',
        tool_input: { command: 'git status -sb' },
      }),
      encoding: 'utf8',
      env: auditorEnv,
    });
    assert.equal(bashRes.status, 0, `auditor read-only bash should succeed without lock: ${bashRes.stderr}`);
    const lockDir = path.join(repo, '.git', 'brain-coordinator', 'writer.lock');
    assert.equal(fs.existsSync(lockDir), false, 'read-only auditor must never create writer.lock');

    const mutBashRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
      input: JSON.stringify({
        session_id: 's-auditor',
        cwd: repo,
        tool_name: 'bash',
        tool_input: { command: 'git commit -am hacked' },
      }),
      encoding: 'utf8',
      env: auditorEnv,
    });
    assert.equal(mutBashRes.status, 2, 'read-only auditor must be denied mutating bash');
    assert.equal(fs.existsSync(lockDir), false, 'denied mutating bash must not leave writer.lock');

    const selfAudRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
      input: JSON.stringify({
        session_id: 's-auditor',
        cwd: repo,
        tool_name: 'bash',
        tool_input: { command: 'agent-governor brain council --members minimax' },
      }),
      encoding: 'utf8',
      env: auditorEnv,
    });
    assert.equal(selfAudRes.status, 2, 'read-only auditor must still refuse self-audit commands');

    const writeRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
      input: JSON.stringify({
        session_id: 's-auditor',
        cwd: repo,
        tool_name: 'edit',
        tool_input: { file_path: path.join(repo, 'a.txt') },
      }),
      encoding: 'utf8',
      env: auditorEnv,
    });
    assert.equal(writeRes.status, 2, 'read-only auditor must be denied file writes');
    assert.match(writeRes.stderr, /READONLY_AUDITOR|read-only auditor/i);
    assert.equal(fs.existsSync(lockDir), false, 'denied write must not leave writer.lock');

    const promptRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'prompt'], {
      input: JSON.stringify({ session_id: 's-auditor', cwd: repo, prompt: 'Audit diff' }),
      encoding: 'utf8',
      env: auditorEnv,
    });
    assert.equal(promptRes.status, 0);
    assert.equal(fs.existsSync(lockDir), false, 'auditor prompt must not acquire writer.lock');

    // F-03 regression: execute-mode MiniMax session (BRAIN_AUDITOR_READONLY=0 + DUAL_BRAIN_ORIGIN=minimax + depth=1)
    // must NOT be misclassified as read-only auditor.
    const execEnv = { ...baseEnv, DUAL_BRAIN_ORIGIN: 'minimax', BRAIN_AUDITOR_DEPTH: '1', BRAIN_AUDITOR_READONLY: '0' };
    const execWriteRes = spawnSync(process.execPath, [MINIMAX_HOOK, 'pretool'], {
      input: JSON.stringify({
        session_id: 's-exec',
        cwd: repo,
        tool_name: 'edit',
        tool_input: { file_path: path.join(repo, 'a.txt') },
      }),
      encoding: 'utf8',
      env: execEnv,
    });
    assert.equal(execWriteRes.status, 0, `F-03: execute-mode MiniMax must be allowed to write: ${execWriteRes.stderr}`);
    // Clean up lock taken by s-exec
    spawnSync(process.execPath, [MINIMAX_HOOK, 'stop'], {
      input: JSON.stringify({ session_id: 's-exec', cwd: repo }),
      encoding: 'utf8',
      env: execEnv,
    });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('P2-C (F2): Round Cap freeze blocks mutating run_command on shell channel while allowing read-only inspection', async () => {
  const stateDir = mkTmp('ag-p2c-state-');
  const convId = 'roundcap-shell-conv';
  const { defaultState, recordAuditRound } = await import('../src/hooks/brain-coordinator-state.mjs');
  const frozenState = defaultState();
  recordAuditRound(frozenState, { verdict: 'veto', revision: 'rev-1' });
  recordAuditRound(frozenState, { verdict: 'veto', revision: 'rev-2' });
  fs.writeFileSync(path.join(stateDir, `${convId}.json`), JSON.stringify(frozenState));

  const env = { ...process.env, AGENT_GOVERNOR_STATE_DIR: stateDir };
  delete env.BRAIN_AUDITOR_DEPTH;
  delete env.DUAL_BRAIN_ORIGIN;

  const runGuard = (cmd) => {
    const res = spawnSync(process.execPath, [COMMIT_GUARD], {
      input: JSON.stringify({
        conversationId: convId,
        cwd: ROOT,
        toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: ROOT } },
      }),
      encoding: 'utf8',
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  try {
    for (const mutCmd of [
      'echo hacked > a.txt',
      'sed -i "" "s/a/b/" a.txt',
      'rm a.txt',
      'mv a.txt b.txt',
      'node -e "require(\'fs\').writeFileSync(\'a.txt\',\'x\')"',
      'git checkout -- .',
      'git diff "--output=report.patch"',
    ]) {
      const out = runGuard(mutCmd);
      assert.equal(out.decision, 'force_ask', `expected Round Cap freeze on mutating shell: ${mutCmd}`);
      assert.match(out.reason, /ROUND CAP/i);
    }

    for (const roCmd of ['git status -sb', 'git diff', 'git log -1 --grep=chmod']) {
      const out = runGuard(roCmd);
      assert.equal(out.decision, 'allow', `expected read-only command allowed during freeze: ${roCmd}`);
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P2-D: beta.ptc YAML parser is deduplicated (minimax-dispatch delegates to adapters.mjs)', () => {
  const hookSrc = fs.readFileSync(MINIMAX_HOOK, 'utf8');
  assert.doesNotMatch(hookSrc, /betaIndent/, 'minimax-dispatch.mjs must not duplicate the beta.ptc YAML parser');
  assert.match(hookSrc, /detectMinimaxPtcConflict/, 'minimax-dispatch.mjs must delegate to adapters.mjs');
});
