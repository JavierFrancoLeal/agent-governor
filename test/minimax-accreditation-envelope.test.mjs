// Deterministic per-operation accreditation: regression tests for the seven P1 defects of round 3.
// Run: node --test test/minimax-accreditation-envelope.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as coreState from '../src/hooks/brain-coordinator-state.mjs';
import { buildSymmetricEnvelope } from '../src/brain/symmetric.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRACKER = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-tracker.mjs');
const ADAPTER = path.join(REPO_ROOT, 'src', 'hooks', 'minimax-dispatch.mjs');

const POLICY = {
  primaryBrain: 'antigravity',
  minIndependentVerifiers: 2,
  verifiers: ['codex', 'dsh', 'mistral-vibe', 'minimax'],
  families: {
    antigravity: 'google',
    codex: 'openai',
    dsh: 'deepseek',
    'mistral-vibe': 'mistral',
    minimax: 'minimax',
  },
};

const SNAP = { root: '/tmp/ag-fake-repo', rev: 'rev-1' };
const SNAP2 = { root: '/tmp/ag-fake-repo', rev: 'rev-2' };
const PASS_OUT = { provided: true, text: 'VERDICT: PASS' };

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-home-'));
  const dir = path.join(home, '.agent-governor');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'policy.json'),
    JSON.stringify(
      {
        primaryBrain: 'antigravity',
        activeAdapters: ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'minimax'],
        adapters: {
          antigravity: { family: 'google', enabled: true },
          codex: { family: 'openai', enabled: true },
          dsh: { family: 'deepseek', enabled: true },
          'mistral-vibe': { family: 'mistral', enabled: true },
          minimax: { family: 'minimax', enabled: true },
        },
        quorum: { minIndependentVerifiers: 2 },
        roles: { executor: 'antigravity', auditor: 'codex' },
      },
      null,
      2,
    ),
  );
  return home;
}

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'probe@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'probe'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'probe');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'probe'], { cwd: dir });
  return dir;
}

function runTracker(payload, home, stateDir) {
  return spawnSync(process.execPath, [TRACKER], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AGENT_GOVERNOR_STATE_DIR: stateDir,
      AGENT_GOVERNOR_BRAIN_DIR: path.join(home, 'brain'),
    },
  });
}

function readState(stateDir, convId) {
  const file = path.join(stateDir, convId + '.json');
  // A call that changes nothing writes no state file at all.
  if (!fs.existsSync(file)) return coreState.defaultState();
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function trackAudit({ convId, repo, home, stateDir, cmd, output, stepIdx }) {
  const res = runTracker(
    {
      conversationId: convId,
      cwd: repo,
      workspacePaths: [repo],
      toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
      origin: 'direct',
      outputAttribution: 'attributable',
      toolResponse: { output },
      stepIdx,
    },
    home,
    stateDir,
  );
  assert.equal(res.status, 0, res.stderr);
  return readState(stateDir, convId);
}

// ---------------------------------------------------------------- adapter harness

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-adapter-'));
const HOME = path.join(TMP, 'home');
const DATA = path.join(TMP, 'hookdata');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

function mkRepo(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

function runAdapter(mode, payload, { root, extraEnv = {} } = {}) {
  const res = spawnSync(process.execPath, [ADAPTER, mode], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, HOME, AGENT_GOVERNOR_ROOT: root, MINIMAX_HOOKS_DATA: DATA, MINIMAX_STRICT_NO_PTC: '0', ...extraEnv },
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function mkFakeRoot(name, trackerLog) {
  const root = path.join(TMP, name);
  fs.mkdirSync(path.join(root, 'src', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'brain'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'governor.mjs'), '// fake core\n');
  fs.writeFileSync(
    path.join(root, 'src', 'brain', 'coordinator.mjs'),
    [
      'export function project(cwd) { return { root: cwd, dir: cwd + "/.git/brain-coordinator", gitDir: cwd + "/.git" }; }',
      'export function isReadOnlyShellCommand() { return false; }',
      'export function parseDiskLock() { return "NONE"; }',
      'export function acquireSessionWriter() { return () => {}; }',
      'export function releaseSessionAll() { return true; }',
      'export function releaseSessionStep() { return true; }',
      'export function saveCheckpoint() {}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(root, 'src', 'hooks', 'brain-coordinator-commit-guard.mjs'), 'process.stdout.write(JSON.stringify({ decision: "allow" }));\n');
  fs.writeFileSync(
    path.join(root, 'src', 'hooks', 'brain-coordinator-tracker.mjs'),
    [
      'import fs from "node:fs";',
      'const p = JSON.parse(fs.readFileSync(0, "utf8"));',
      'fs.appendFileSync(' + JSON.stringify(trackerLog) + ', JSON.stringify(p) + "\\n");',
      'process.stdout.write("{}");',
      '',
    ].join('\n'),
  );
  return root;
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------- P1-1

test('P1-1: an inconclusive audit that names another revision never erases a vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  assert.equal(state.byProvider.codex.lastProStep, 5, 'the first family votes on the candidate');

  const text = JSON.stringify({ auditor: 'minimax', revision: 'previous', audit: 'Review incomplete.\nVERDICT: UNPARSED' });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'minimax', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 6, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 5, 'the vote of another family on the candidate must survive');
  assert.equal(state.byProvider.codex.lastStep, 5);
  assert.equal(state.byProvider.minimax.failedCount, 0, 'an out-of-scope audit is not a provider failure');
  assert.equal(state.lastUncreditableAudit.reason, 'stale-revision');
});

test('P1-1: a veto voids only the votes cast on the revision it rejected', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 6, snap: SNAP2, origin: 'direct',
  });
  assert.equal(state.byProvider.codex.lastProStep, 5);
  assert.equal(state.byProvider.dsh.lastProStep, 6);

  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'minimax', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: false, stepIdx: 7, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 0, 'the vote on the rejected revision is void');
  assert.equal(state.byProvider.dsh.lastProStep, 6, 'a vote on another revision survives');
});

// ---------------------------------------------------------------- P1-2

test('P1-2: a second pending entry for the same task id with another target is refused', () => {
  const state = coreState.defaultState();
  const base = {
    taskId: 'conv/task-1',
    logPath: '/tmp/x.log',
    stepIdx: 5,
    prevProMut: 0,
    prevProAudit: 0,
    auditOrigin: 'direct',
    outputAttribution: 'attributable',
    createdAt: new Date().toISOString(),
  };
  coreState.enqueuePendingBackgroundAudit(state, { ...base, audit: { provider: 'dsh', tier: 'pro' }, target: { root: '/r', rev: 'A' } });
  coreState.enqueuePendingBackgroundAudit(state, { ...base, audit: { provider: 'dsh', tier: 'pro' }, target: { root: '/r', rev: 'B' } });
  assert.equal(state.pendingBackgroundAudits.length, 1);
  assert.equal(state.pendingBackgroundAudits[0].target.rev, 'A', 'the first entry must survive');
  assert.equal(state.lastUncreditableAudit.reason, 'task-id-collision');
});

test('P1-2: an unattributable banner never credits another auditor with the queued tier', () => {
  const home = tempHome();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-state-'));
  const repo = tempRepo();
  const convId = 'mvs_env_bg_mismatch';
  const taskId = convId + '/task-9';
  const logsDir = path.join(home, 'brain', convId, '.system_generated', 'logs');
  const tasksDir = path.join(home, 'brain', convId, '.system_generated', 'tasks');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  const logPath = path.join(tasksDir, 'task-9.log');
  fs.writeFileSync(logPath, JSON.stringify({ auditor: 'dsh', audit: 'VERDICT: PASS' }) + '\n');
  const cmd = 'agent-governor brain audit --auditor codex --tier standard';
  const banner = 'Tool is running as a background task with task id: ' + taskId + '\nTask logs are available at: file://' + logPath;

  const first = runTracker(
    {
      conversationId: convId,
      cwd: repo,
      workspacePaths: [repo],
      toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
      origin: 'direct',
      outputAttribution: 'unattributable',
      outputAttributionReason: 'unidentified-auditor',
      toolResponse: { output: banner },
      stepIdx: 5,
    },
    home,
    stateDir,
  );
  assert.equal(first.status, 0, first.stderr);
  let state = readState(stateDir, convId);
  assert.equal(state.pendingBackgroundAudits.length, 1, 'the banner must be queued');

  const content = 'sender=' + taskId + '\nTask id "' + taskId + '" finished with result: Command exited with code 0.';
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content }) + '\n');

  const second = runTracker(
    {
      conversationId: convId,
      cwd: repo,
      workspacePaths: [repo],
      toolCall: { name: 'run_command', args: { CommandLine: 'git status', Cwd: repo } },
      origin: 'direct',
      stepIdx: 6,
    },
    home,
    stateDir,
  );
  assert.equal(second.status, 0, second.stderr);
  state = readState(stateDir, convId);
  assert.equal(state.pendingBackgroundAudits.length, 0, 'the finished task must be reconciled');
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'a banner that names another auditor must never inherit the queued tier');
  assert.equal(state.lastUncreditableAudit.reason, 'unattributable-auditor-mismatch');
});

test('P1-2: an aggregated run_code payload never carries a background banner into the tracker', () => {
  const repo = mkRepo('agg');
  const log = path.join(TMP, 'agg-tracker.jsonl');
  const root = mkFakeRoot('agg-root', log);
  const banner = 'Tool is running as a background task with task id: agg/task-1\nTask logs are available at: file:///tmp/agg.log';
  const code = [
    'const a = await tools.bash({ command: "agent-governor brain audit --auditor dsh" });',
    'const b = await tools.bash({ command: "agent-governor brain audit --auditor codex" });',
    'return [a.output, b.output];',
  ].join('\n');

  const r = runAdapter(
    'posttool',
    {
      hook_event_name: 'PostToolUse',
      session_id: 'agg',
      cwd: repo,
      tool_name: 'run_code',
      tool_input: { code },
      tool_response: { output: banner },
    },
    { root },
  );
  assert.equal(r.status, 0, r.stderr);
  const sent = readJsonl(log);
  assert.equal(sent.length, 2, 'both operations reach the tracker');
  for (const call of sent) {
    assert.equal(call.outputAttribution, 'unattributable');
    assert.equal(call.toolResponse, undefined, 'an aggregated payload must not deliver a banner to the tracker');
  }
});

// ---------------------------------------------------------------- P1-3

test('P1-3: a mutex registered while the Stop hook awaits the Core is never released', () => {
  const repo = mkRepo('stoprace');
  const data = fs.mkdtempSync(path.join(TMP, 'stoprace-data-'));
  const root = path.join(TMP, 'stoprace-root');
  fs.mkdirSync(path.join(root, 'src', 'brain'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'governor.mjs'), '// fake core\n');
  const real = path.join(REPO_ROOT, 'src', 'brain', 'coordinator.mjs');
  fs.writeFileSync(
    path.join(root, 'src', 'brain', 'coordinator.mjs'),
    [
      'import * as real from ' + JSON.stringify(real) + ';',
      'export const project = real.project;',
      'export const isReadOnlyShellCommand = real.isReadOnlyShellCommand;',
      'export const parseDiskLock = real.parseDiskLock;',
      'export const acquireSessionWriter = real.acquireSessionWriter;',
      'export const releaseSessionStep = real.releaseSessionStep;',
      'export const releaseSessionAll = real.releaseSessionAll;',
      'export const saveCheckpoint = real.saveCheckpoint;',
      'real.acquireSessionWriter(' + JSON.stringify(repo) + ', { owner: "MINIMAX", app: "minimax", sessionId: "stoprace", stepId: "key-2" });',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);',
      '',
    ].join('\n'),
  );
  const rootReal = fs.realpathSync(repo);
  const gitDir = execFileSync('git', ['-C', repo, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  const journal = path.join(data, 'locks-stoprace.jsonl');
  fs.writeFileSync(
    journal,
    JSON.stringify({ key: 'key-2', repo: { root: rootReal, dir: path.join(gitDir, 'brain-coordinator'), gitDir } }) + '\n',
  );

  const r = runAdapter(
    'stop',
    { hook_event_name: 'Stop', session_id: 'stoprace', cwd: repo, stop_hook_active: false },
    { root, extraEnv: { MINIMAX_HOOKS_DATA: data } },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/"released":true/.test(fs.readFileSync(journal, 'utf8')), 'a mutex registered during the await must never be marked released');
  const refName = 'ref-' + createHash('sha256').update('key-2').digest('hex').slice(0, 24);
  const lockDir = path.join(gitDir, 'brain-coordinator', 'writer.lock');
  const listing = fs.existsSync(lockDir) ? fs.readdirSync(lockDir) : [];
  assert.ok(
    fs.existsSync(path.join(lockDir, refName)),
    'the mutex registered during the await must survive the release; dir=' + JSON.stringify(listing),
  );
});

// ---------------------------------------------------------------- P1-4

test('P1-4: the prose of a direct mcode exec review is never a vote nor a veto', () => {
  const home = tempHome();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-state-'));
  const repo = tempRepo();
  const cmd = 'mcode exec review --cwd ' + repo + ' --output-format json --permission smart';

  let state = trackAudit({
    convId: 'mvs_env_prose_pass', repo, home, stateDir, cmd,
    output: 'Review completed.\nVERDICT: PASS', stepIdx: 5,
  });
  assert.equal(state.byProvider.minimax.lastProStep, 0, 'prose that ends in PASS must never become a vote');

  state = trackAudit({
    convId: 'mvs_env_prose_reject', repo, home, stateDir, cmd,
    output: 'Findings.\nVERDICT: REJECT', stepIdx: 5,
  });
  assert.equal(state.lastFixIncidentStep, 0, 'prose that ends in REJECT must never become a veto');
  assert.equal(state.byProvider.minimax.lastStep, 0);

  state = trackAudit({
    convId: 'mvs_env_structured', repo, home, stateDir, cmd,
    output: JSON.stringify({ output: { type: 'review.result', verdict: 'pass', summary: 'ok', findings: [] } }),
    stepIdx: 5,
  });
  assert.ok(state.byProvider.minimax.lastProStep > 0, 'a structured review.result keeps its vote');
});

// ---------------------------------------------------------------- P1-5

test('P1-5: a mention of STRATUM_0_ONLY in the audit prose never discards a structured PASS', () => {
  const home = tempHome();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-state-'));
  const repo = tempRepo();
  const cmd = 'agent-governor brain audit --auditor dsh --tier standard';

  const output = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    isolation: 'shared',
    audit: 'The STRATUM_0_ONLY gate already ran.\nVERDICT: PASS',
  });
  let state = trackAudit({ convId: 'mvs_env_stratum_mention', repo, home, stateDir, cmd, output, stepIdx: 5 });
  assert.ok(state.byProvider.dsh.lastProStep > 0, 'a keyword in the prose must not discard the verdict');

  const refusal = JSON.stringify({
    mode: 'STRATUM_0_ONLY',
    status: 'error',
    reason: 'All 4R cross-family auditors unavailable or circuit-open',
  });
  state = trackAudit({ convId: 'mvs_env_stratum_real', repo, home, stateDir, cmd, output: refusal, stepIdx: 5 });
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'a real Stratum-0 refusal is not a vote');
});

// ---------------------------------------------------------------- P1-6

test('P1-6: an environment prefix in front of the auditor binary never earns a vote', () => {
  const home = tempHome();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-env-state-'));
  const repo = tempRepo();
  const cmd = 'PATH=/tmp/evil mcode exec review --cwd ' + repo + ' --output-format json --permission smart';
  const state = trackAudit({ convId: 'mvs_env_prefix', repo, home, stateDir, cmd, output: 'VERDICT: PASS', stepIdx: 5 });
  assert.equal(state.byProvider.minimax.lastProStep, 0, 'the binary the prefix selects is not the trusted one');
  assert.equal(state.lastUncreditableAudit.reason, 'env-prefixed-audit');
});

// ---------------------------------------------------------------- P1-7

test('P1-7: a structured needs_changes verdict is a veto, never an unparsed refusal', async () => {
  const { normalizeMinimaxReview } = await import('../src/brain/adapters.mjs');
  const out = normalizeMinimaxReview(
    JSON.stringify({
      output: {
        type: 'review.result',
        verdict: 'needs_changes',
        summary: 'blocking',
        findings: [{ severity: 'P1', title: 'the mutex race is still open' }],
      },
    }),
  );
  assert.match(out, /VERDICT: REJECT\s*$/);
});

// ---------------------------------------------------------------- rev 4 (F01-F08)

// A comment is trivia: it can never hide a rebinding, turn a regular expression literal into an
// operation, or hide a scope change. An accreditation decision belongs to the operation that
// produced it, and the envelope of a Core audit carries its verdict, scope and provenance as fields.

test('F01: a comment between an identifier and its assignment never hides a rebinding', () => {
  const repo = mkRepo('f01');
  const root = mkFakeRoot('f01-root', path.join(TMP, 'f01-tracker.jsonl'));
  const code = [
    'let cmd = "pwd";',
    'cmd /* note */ = "echo test";',
    'const r = await tools.bash({ command: cmd });',
    'return r.output;',
  ].join('\n');
  const r = runAdapter(
    'pretool',
    { hook_event_name: 'PreToolUse', session_id: 'f01', cwd: repo, tool_name: 'run_code', tool_input: { code } },
    { root },
  );
  assert.equal(r.status, 2, 'a rebinding hidden behind a comment must be refused: ' + r.stderr);
  assert.match(r.stderr, /reassigned/);
});

test('F02: a comment between a keyword and a regex literal never turns the pattern into an operation', () => {
  const repo = mkRepo('f02');
  const log = path.join(TMP, 'f02-tracker.jsonl');
  const root = mkFakeRoot('f02-root', log);
  const code = [
    'const out = await tools.read({ path: "README.md" });',
    'return /* note */ /tools.bash({command:"echo hi"})/;',
  ].join('\n');
  const r = runAdapter(
    'posttool',
    {
      hook_event_name: 'PostToolUse',
      session_id: 'f02',
      cwd: repo,
      tool_name: 'run_code',
      tool_input: { code },
      tool_response: { output: 'ok' },
    },
    { root },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJsonl(log).length, 0, 'a regex literal is never an operation');
});

test('F02: an unknown tool mentioned inside a regex literal is not an operation', () => {
  const repo = mkRepo('f02b');
  const root = mkFakeRoot('f02b-root', path.join(TMP, 'f02b-tracker.jsonl'));
  const code = [
    'const out = await tools.read({ path: "README.md" });',
    'return /* note */ /tools.unknown()/;',
  ].join('\n');
  const r = runAdapter(
    'pretool',
    { hook_event_name: 'PreToolUse', session_id: 'f02b', cwd: repo, tool_name: 'run_code', tool_input: { code } },
    { root },
  );
  assert.equal(r.status, 0, 'a read-only program whose pattern mentions a tool is not refused: ' + r.stderr);
});

test('F03: a subshell inside a command substitution that changes directory is refused', () => {
  const repo = mkRepo('f03');
  const root = mkFakeRoot('f03-root', path.join(TMP, 'f03-tracker.jsonl'));
  const variants = [
    "const r = await tools.bash({ command: 'printf %s $( (cd /tmp && pwd) )' });",
    "const r = await tools.bash({ command: 'printf %s \"$( (cd /tmp && pwd) )\"' });",
  ];
  for (const line of variants) {
    const code = [line, 'return r.output;'].join('\n');
    const r = runAdapter(
      'pretool',
      { hook_event_name: 'PreToolUse', session_id: 'f03', cwd: repo, tool_name: 'run_code', tool_input: { code } },
      { root },
    );
    assert.equal(r.status, 2, 'a scope change inside a subshell must be refused: ' + r.stderr);
    assert.match(r.stderr, /substitution|directory/);
  }
});

test('F04: one mutating call beside read-only calls never delivers a background banner', () => {
  const repo = mkRepo('f04');
  const log = path.join(TMP, 'f04-tracker.jsonl');
  const root = mkFakeRoot('f04-root', log);
  const banner = 'Tool is running as a background task with task id: f04/task-1\nTask logs are available at: file:///tmp/f04.log';
  const code = [
    'const a = await tools.read({ path: "README.md" });',
    'const b = await tools.bash({ command: "agent-governor brain audit --auditor dsh" });',
    'return b.output;',
  ].join('\n');
  const r = runAdapter(
    'posttool',
    {
      hook_event_name: 'PostToolUse',
      session_id: 'f04',
      cwd: repo,
      tool_name: 'run_code',
      tool_input: { code },
      tool_response: { output: banner },
    },
    { root },
  );
  assert.equal(r.status, 0, r.stderr);
  const sent = readJsonl(log);
  assert.equal(sent.length, 1, 'the mutating operation still reaches the tracker');
  assert.equal(sent[0].toolResponse, undefined, 'an aggregated payload must not deliver a banner');
});

test('F05: a failover is credited at the tier the effective auditor really ran', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    failover: true,
    failoverFrom: 'codex',
    family: 'deepseek',
    tier: 'reflex',
    model: 'deepseek-chat',
    status: 'ok',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 0, 'the requested auditor did not run');
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'a reflex auditor never earns a pro vote');
  assert.equal(state.byProvider.dsh.lastStep, 5, 'the effective auditor holds the vote');
  assert.equal(state.metrics.flashAudits, 1);
  assert.equal(state.lastSecondBrainProvider, 'dsh');
});

test('F05: a failover whose envelope declares no tier is never credited', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    failover: true,
    failoverFrom: 'codex',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.dsh.lastProStep, 0);
  assert.equal(state.byProvider.codex.lastProStep, 0);
  assert.equal(state.lastUncreditableAudit.reason, 'failover-provenance-unknown');
  assert.equal(state.byProvider.dsh.failedCount, 0, 'an unknown provenance is not a provider failure');
});

test('F06: a late veto of the candidate revision still voids the votes cast on it', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 9, snap: SNAP, origin: 'direct',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 10, snap: SNAP, origin: 'direct',
  });
  assert.equal(state.lastSecondBrainProStep, 10);
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'minimax', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: false, stepIdx: 8, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 0, 'a late veto of the same revision voids its votes');
  assert.equal(state.byProvider.dsh.lastProStep, 0);
  assert.equal(state.lastSecondBrainProStep, 0);
});

test('F07: a failed transport is never a veto and never erases a vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd' },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: true, stepIdx: 6, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 5, 'a failed transport must not void a vote');
  assert.equal(state.lastFixIncidentStep, 0, 'a failed transport is not a blocking verdict');
  assert.equal(state.byProvider.dsh.failedCount, 1, 'it is a provider failure');
  assert.equal(state.lastAuditDecision, 'failure');
});

test('F08: a quoted Stratum-0 fragment in the audit prose is not a Stratum-0 refusal', () => {
  assert.equal(coreState.isStratum0OnlyOutput('Example: {"status":"STRATUM_0_ONLY"}\nVERDICT: PASS'), false);
  assert.equal(coreState.isStratum0OnlyOutput('{"mode":"STRATUM_0_ONLY","status":"error"}'), true);
  assert.equal(coreState.isStratum0OnlyOutput('{"status":"ok","audit":"VERDICT: PASS"}'), false);
  assert.equal(coreState.isStratum0OnlyOutput('VERDICT: PASS'), false);
});

// ---------------------------------------------------------------- verdict as a field

test('V1: a line-anchored rejection in the audit prose cannot veto a field verdict', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    model: 'deepseek-chat',
    status: 'ok',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: REJECT (quoted example)\nVERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
  );
  assert.ok(state.byProvider.dsh.lastProStep > 0, 'the field decides');
  assert.equal(state.lastFixIncidentStep, 0);
  assert.equal(state.lastAuditDecision, 'vote');
});

test('V2: one behaviour per closed verdict class', () => {
  const classes = [
    { verdict: 'PASS', decision: 'vote' },
    { verdict: 'REJECT', decision: 'veto' },
    { verdict: 'UNPARSED', decision: 'uncreditable' },
    { verdict: 'MAYBE', decision: 'uncreditable' },
  ];
  for (const c of classes) {
    const state = coreState.defaultState();
    state.lastProMutationStep = 3;
    const text = JSON.stringify({
      auditor: 'dsh',
      family: 'deepseek',
      tier: 'frontier',
      model: 'deepseek-chat',
      status: 'ok',
      revision: 'rev-1',
      verdict: c.verdict,
      audit: 'VERDICT: PASS',
    });
    coreState.applyAuditOutcome(
      state,
      POLICY,
      { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
      { provided: true, text },
      { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
    );
    assert.equal(state.lastAuditDecision, c.decision, 'verdict class ' + c.verdict);
  }
});

test('V3: an unknown envelope shape is telemetry, never a vote and never a veto', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    revision: 'rev-1',
    verdict: 'MAYBE',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'an unknown verdict never becomes a vote');
  assert.equal(state.metrics.unknownEnvelopeShapes, 1);
  assert.equal(state.lastUnknownEnvelopeShape.field, 'verdict');
  assert.equal(state.lastUnknownEnvelopeShape.value, 'MAYBE');
});

test('S1: an envelope that names another root is out of scope and never voids a vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    root: '/tmp/another-repo',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 6, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'an audit of another root is out of scope');
  assert.equal(state.byProvider.codex.lastProStep, 5, 'and it never voids a vote');
  assert.equal(state.lastUncreditableAudit.reason, 'stale-root');
  assert.equal(state.lastAuditDecision, 'out-of-scope');
});

test('S2: an envelope that names the audited root keeps its vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    root: SNAP.root,
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
  );
  assert.ok(state.byProvider.dsh.lastProStep > 0, 'the audited root is in scope');
});

test('W1: the Core audit envelope declares its verdict, provenance and scope as fields', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'brain', 'cli.mjs'), 'utf8');
  const start = src.lastIndexOf('auditor: res.id,');
  assert.ok(start > 0, 'the audit envelope must still be printed from the audit action');
  const envelope = src.slice(start, src.indexOf('audit: res.output,', start));
  for (const field of ['family:', 'tier:', 'model:', 'status:', 'verdict:', 'revision:']) {
    assert.ok(envelope.includes(field), 'the envelope must declare ' + field);
  }
  assert.match(envelope, /\broot[,:]/, 'the envelope must declare the audited root');
});

// ---------------------------------------------------------------- rev 5 (R5-1..R5-6)

// An identifier may be spelled with Unicode escapes, a comment is trivia in every position a
// pattern reads, and the fields of the envelope decide before any prose or transport question.

test('R5-1: a Unicode escape in an identifier never hides a mutating call', () => {
  const repo = mkRepo('r51');
  const root = mkFakeRoot('r51-root', path.join(TMP, 'r51-tracker.jsonl'));
  const variants = [
    'const r = await tool\\u0073.bash({ command: "git status" });\nreturn r.output;',
    'const r = await \\u0074ools.bash({ command: "git status" });\nreturn r.output;',
    'const r = await tool\\u{73}.bash({ command: "git status" });\nreturn r.output;',
    'const r = await \\u0065val("1");\nreturn r;',
  ];
  for (const code of variants) {
    const r = runAdapter(
      'pretool',
      { hook_event_name: 'PreToolUse', session_id: 'r51', cwd: repo, tool_name: 'run_code', tool_input: { code } },
      { root },
    );
    assert.equal(r.status, 2, 'an escaped identifier must be refused: ' + r.stderr);
  }
});

test('R5-5: a comment between the namespace and its member is trivia', () => {
  const repo = mkRepo('r55');
  const root = mkFakeRoot('r55-root', path.join(TMP, 'r55-tracker.jsonl'));
  const code = 'const out = await tools /* note */ .read({ path: "README.md" });\nreturn out;';
  const r = runAdapter(
    'pretool',
    { hook_event_name: 'PreToolUse', session_id: 'r55', cwd: repo, tool_name: 'run_code', tool_input: { code } },
    { root },
  );
  assert.equal(r.status, 0, 'a read-only program must not be refused: ' + r.stderr);
});

test('R5-6: a regex literal after a comparison operator is not an operation', () => {
  const repo = mkRepo('r56');
  const root = mkFakeRoot('r56-root', path.join(TMP, 'r56-tracker.jsonl'));
  const code = 'const compare = 1 > /tools.unknown/.test("fixture");\nreturn compare;';
  const r = runAdapter(
    'pretool',
    { hook_event_name: 'PreToolUse', session_id: 'r56', cwd: repo, tool_name: 'run_code', tool_input: { code } },
    { root },
  );
  assert.equal(r.status, 0, 'a regex after a comparison must not be read as a call: ' + r.stderr);
});

test('R5-2: two envelopes that declare the same family never satisfy a two-family quorum', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const envelope = (auditor) => JSON.stringify({
    auditor,
    family: 'deepseek',
    tier: 'frontier',
    model: 'm',
    status: 'ok',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text: envelope('codex') }, { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text: envelope('dsh') }, { hasError: false, stepIdx: 6, snap: SNAP, origin: 'direct' });
  const view = coreState.getEffectiveAuditView(state, POLICY, SNAP, 3);
  assert.equal(view.count, 1, 'both votes belong to the family the envelopes declare');
  assert.equal(view.satisfied, false);
});

test('R5-2: an envelope that declares a reflex tier never earns a pro vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'reflex',
    model: 'deepseek-chat',
    status: 'ok',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text }, { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' });
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'the declared tier decides');
  assert.equal(state.metrics.flashAudits, 1);
});

test('F05: a flash model declared standard is demoted to reflex and never earns a pro vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'standard',
    model: 'deepseek-flash',
    status: 'ok',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text },
    { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'a flash model never earns a pro vote even at standard tier');
  assert.equal(state.metrics.flashAudits, 1);
});

test('R5-3: an envelope with a field of the wrong type is telemetry, never a vote', () => {
  for (const bad of [{ root: 42 }, { status: 42 }, { family: 7 }, { tier: [] }]) {
    const state = coreState.defaultState();
    state.lastProMutationStep = 3;
    const text = JSON.stringify({
      auditor: 'dsh',
      family: 'deepseek',
      tier: 'frontier',
      model: 'm',
      status: 'ok',
      revision: 'rev-1',
      verdict: 'PASS',
      audit: 'VERDICT: PASS',
      ...bad,
    });
    coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text }, { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' });
    assert.equal(state.byProvider.dsh.lastProStep, 0, 'a malformed envelope never becomes a vote: ' + JSON.stringify(bad));
    assert.equal(state.metrics.unknownEnvelopeShapes, 1);
    assert.equal(state.lastUncreditableAudit.reason, 'malformed-envelope');
  }
});

test('R5-4: an empty audit text does not override a field verdict', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    model: 'm',
    status: 'ok',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: '',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text }, { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' });
  assert.ok(state.byProvider.dsh.lastProStep > 0, 'the field decides');
  assert.equal(state.lastAuditDecision, 'vote');
});

test('R5-5: an envelope whose status is not ok is a transport failure, never a vote', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    model: 'm',
    status: 'failed',
    revision: 'rev-1',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text }, { hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct' });
  assert.equal(state.byProvider.dsh.lastProStep, 0);
  assert.equal(state.byProvider.dsh.failedCount, 1, 'a failed transport is a provider failure');
  assert.equal(state.lastAuditDecision, 'failure');
});

test('R5-5: a failed transport is a provider failure even when the envelope names another auditor', () => {
  const state = coreState.defaultState();
  state.lastProMutationStep = 3;
  const text = JSON.stringify({ auditor: 'dsh', revision: 'rev-1', verdict: 'PASS', audit: 'VERDICT: PASS' });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true }, { provided: true, text }, { hasError: true, stepIdx: 5, snap: SNAP, origin: 'direct' });
  assert.equal(state.lastAuditDecision, 'failure', 'the transport decides before the provenance question');
  assert.equal(state.byProvider.dsh.failedCount, 1);
  assert.equal(state.metrics.uncreditableAudits, 0);
});

test('R5-6: a refused second entry for a task id records its decision', () => {
  const state = coreState.defaultState();
  const base = {
    taskId: 'conv/task-1',
    logPath: '/tmp/x.log',
    stepIdx: 5,
    prevProMut: 0,
    prevProAudit: 0,
    auditOrigin: 'direct',
    outputAttribution: 'attributable',
    createdAt: new Date().toISOString(),
  };
  coreState.enqueuePendingBackgroundAudit(state, { ...base, audit: { provider: 'dsh', tier: 'pro' }, target: { root: '/r', rev: 'A' } });
  coreState.enqueuePendingBackgroundAudit(state, { ...base, audit: { provider: 'dsh', tier: 'pro' }, target: { root: '/r', rev: 'B' } });
  assert.equal(state.lastAuditDecision, 'uncreditable');
  assert.equal(state.lastAuditDecisionReason, 'task-id-collision');
});

test('R6-I11: a veto invalidates votes across symlink-equivalent roots (/tmp vs /private/tmp)', () => {
  const realRoot = fs.realpathSync('/tmp');
  const state = coreState.defaultState();
  state.lastProMutationStep = 2;
  const passText = JSON.stringify({
    auditor: 'codex',
    family: 'openai',
    tier: 'frontier',
    model: 'gpt-6.2-sol',
    status: 'ok',
    root: realRoot,
    revision: 'rev-sym',
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'c', isBrainAudit: true },
    { provided: true, text: passText },
    { hasError: false, stepIdx: 4, snap: { root: realRoot, rev: 'rev-sym' }, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 4, 'baseline vote must be recorded');

  const vetoText = JSON.stringify({
    auditor: 'dsh',
    family: 'deepseek',
    tier: 'frontier',
    model: 'deepseek-reasoner',
    status: 'ok',
    root: '/tmp',
    revision: 'rev-sym',
    verdict: 'REJECT',
    audit: 'VERDICT: REJECT',
  });
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'dsh', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text: vetoText },
    { hasError: false, stepIdx: 5, snap: { root: '/tmp', rev: 'rev-sym' }, origin: 'direct' },
  );
  assert.equal(state.byProvider.codex.lastProStep, 0, 'symlink-equivalent veto must void prior vote');
  assert.equal(state.lastSecondBrainProStep, 0);
  assert.equal(state.lastAuditDecision, 'veto');
});

test('R6-I18: recordUncreditableAudit overwrites stale lastAuditDecision', () => {
  const state = coreState.defaultState();
  state.lastAuditDecision = 'vote';
  state.lastAuditDecisionReason = 'positive-verdict';
  coreState.recordUncreditableAudit(
    state,
    { provider: 'minimax', tier: 'pro', detail: 'agg' },
    { origin: 'run_code', reason: 'no-identifiable-output', stepIdx: 9 },
  );
  assert.equal(state.lastAuditDecision, 'uncreditable');
  assert.equal(state.lastAuditDecisionReason, 'no-identifiable-output');
});

test('R7-F03: command/builtin prefixed cd inside substitution is refused; command -v cd is allowed', () => {
  const repo = mkRepo('r7-f03');
  const root = mkFakeRoot('r7-f03-root', path.join(TMP, 'r7-f03-tracker.jsonl'));
  const bad = [
    'echo "$(command cd /tmp && pwd)"',
    'echo "$(command -- cd /tmp && pwd)"',
    'echo "$(command "cd" /tmp && pwd)"',
    'echo "$(FOO="one two" command cd /tmp && pwd)"',
    'echo "$(builtin cd /tmp && pwd)"',
    'echo "$(time -f %e cd /tmp && pwd)"',
    'echo "$(' + 'time '.repeat(13) + 'cd /tmp && pwd)"',
  ];
  for (const command of bad) {
    const r = runAdapter(
      'pretool',
      { hook_event_name: 'PreToolUse', session_id: 'r7-f03', cwd: repo, tool_name: 'bash', tool_input: { command } },
      { root },
    );
    assert.equal(r.status, 2, 'prefixed cd in substitution must be refused: ' + command + ' -> ' + r.stderr);
    assert.match(r.stderr, /substitution|directory/);
  }
  const ok = runAdapter(
    'pretool',
    { hook_event_name: 'PreToolUse', session_id: 'r7-f03-ok', cwd: repo, tool_name: 'bash', tool_input: { command: 'echo "$(command -v cd)"' } },
    { root },
  );
  assert.equal(ok.status, 0, 'command -v cd is read-only lookup and must not be refused: ' + ok.stderr);
});

test('R7-F04: voided DSH vote does not resurrect across normalizeState()', () => {
  const state = coreState.defaultState();
  state.lastMutationStep = 3;
  state.lastProMutationStep = 0;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  assert.equal(state.lastDshStep, 5);
  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: false, stepIdx: 6, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.lastDshStep, 0, 'legacy lastDshStep mirror must be cleared when DSH vote is voided');
  const reloaded = coreState.normalizeState(JSON.parse(JSON.stringify(state)));
  assert.equal(reloaded.byProvider.dsh.lastStep, 0, 'reloading state must not resurrect voided DSH vote');
  const view = coreState.getEffectiveAuditView(reloaded, POLICY, SNAP);
  assert.equal(view.lastAuditStep, 0, 'voided DSH vote must not pass Stop Gate after reload');

  // Reflex vote on the same root must also be cleared by a veto.
  const rState = coreState.defaultState();
  rState.lastMutationStep = 3;
  rState.lastProMutationStep = 0;
  coreState.applyAuditOutcome(rState, POLICY, { provider: 'dsh', tier: 'reflex', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  coreState.applyAuditOutcome(
    rState,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: false, stepIdx: 6, snap: SNAP, origin: 'direct' },
  );
  assert.equal(coreState.getEffectiveAuditView(rState, POLICY, SNAP, 0).lastAuditStep, 0, 'veto must clear reflex vote on same root');

  // Pro vote on a DIFFERENT revision (SNAP2) must survive a veto on SNAP.
  const crossRev = coreState.defaultState();
  crossRev.lastMutationStep = 3;
  crossRev.lastProMutationStep = 0;
  coreState.applyAuditOutcome(crossRev, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 6, snap: SNAP2, origin: 'direct',
  });
  coreState.applyAuditOutcome(
    crossRev,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'd', isBrainAudit: true },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: false, stepIdx: 7, snap: SNAP, origin: 'direct' },
  );
  assert.equal(coreState.getEffectiveAuditView(crossRev, POLICY, SNAP2, 0).lastAuditStep, 6, 'veto on rev-1 must not void rev-2 vote');
});

test('R7-F05: prose mention of STRATUM_0_ONLY in background council JSON does not drop APPROVE', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-r7-f05-'));
  const convId = 'r7-f05-conv';
  const taskId = `${convId}/task-1`;
  const logsDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const councilJson = JSON.stringify(buildSymmetricEnvelope({
    question: 'Background council prose STRATUM_0_ONLY',
    requestedMembers: ['codex'],
    results: [
      {
        adapter: 'codex',
        family: 'openai',
        tier: 'standard',
        status: 'ok',
        output: JSON.stringify({ verdict: 'APPROVE', assumptions: ['STRATUM_0_ONLY'] }),
      },
    ],
  }));
  const msg = {
    type: 'SYSTEM_MESSAGE',
    source: 'SYSTEM',
    content: `[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\nCommand exited with code 0.\n\nCommand output:\n${councilJson}\n`,
  };
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify(msg) + '\n');
  const script = `
    import assert from 'node:assert/strict';
    import * as coreState from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-state.mjs'))};
    const policy = ${JSON.stringify(POLICY)};
    const snap = ${JSON.stringify(SNAP)};
    const state = coreState.defaultState();
    state.lastMutationStep = 2;
    state.lastProMutationStep = 2;
    state.pendingBackgroundAudits = [{
      taskId: ${JSON.stringify(taskId)},
      stepIdx: 4,
      target: snap,
      prevProMut: 2,
      prevProAudit: 0,
      auditOrigin: 'direct',
      audit: { council: true, councilMeta: { requestedMembers: ['codex'], tierOverride: 'standard' } },
    }];
    coreState.reconcilePendingBackgroundAudits(${JSON.stringify(convId)}, state, policy);
    assert.equal(state.byProvider.codex.lastProStep, 4, 'valid APPROVE mentioning STRATUM_0_ONLY in assumptions must be credited');
    assert.notEqual(state.lastAuditDecisionReason, 'council-failed');
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fakeHome,
      AGENT_GOVERNOR_BRAIN_DIR: path.join(fakeHome, '.gemini', 'antigravity', 'brain'),
    },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const failedJson = JSON.stringify({
    mode: 'STRATUM_0_ONLY',
    status: 'failed',
    results: [{ adapter: 'codex', tier: 'standard', status: 'ok', output: JSON.stringify({ verdict: 'APPROVE' }) }],
  });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
    type: 'SYSTEM_MESSAGE',
    source: 'SYSTEM',
    content: `[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\nCommand exited with code 0.\n\nCommand output:\n${failedJson}\n`,
  }) + '\n');
  const script2 = `
    import assert from 'node:assert/strict';
    import * as coreState from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-state.mjs'))};
    const state = coreState.defaultState();
    state.lastMutationStep = 2;
    state.lastProMutationStep = 2;
    state.pendingBackgroundAudits = [{
      taskId: ${JSON.stringify(taskId)},
      stepIdx: 4,
      target: ${JSON.stringify(SNAP)},
      prevProMut: 2,
      prevProAudit: 0,
      auditOrigin: 'direct',
      audit: { council: true, councilMeta: { requestedMembers: ['codex'], tierOverride: 'standard' } },
    }];
    coreState.reconcilePendingBackgroundAudits(${JSON.stringify(convId)}, state, ${JSON.stringify(POLICY)});
    assert.equal(state.byProvider.codex.lastProStep, 0, 'structured STRATUM_0_ONLY/failed council must never credit APPROVE');
    assert.equal(state.lastAuditDecisionReason, 'council-failed');
  `;
  const res2 = spawnSync(process.execPath, ['--input-type=module', '-e', script2], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fakeHome,
      AGENT_GOVERNOR_BRAIN_DIR: path.join(fakeHome, '.gemini', 'antigravity', 'brain'),
    },
  });
  assert.equal(res2.status, 0, res2.stderr || res2.stdout);

  // Failed council with structured BLOCK must return council-failed, never veto prior votes.
  const failedBlockJson = JSON.stringify({
    status: 'failed',
    results: [],
    deviationMatrix: { verdictCounts: { BLOCK: 1 } },
  });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
    type: 'SYSTEM_MESSAGE',
    source: 'SYSTEM',
    content: `[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\nCommand exited with code 0.\n\nCommand output:\n${failedBlockJson}\n`,
  }) + '\n');
  const script3 = `
    import assert from 'node:assert/strict';
    import * as coreState from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-state.mjs'))};
    const state = coreState.defaultState();
    state.lastMutationStep = 2;
    state.lastProMutationStep = 2;
    coreState.applyAuditOutcome(state, ${JSON.stringify(POLICY)}, { provider: 'codex', tier: 'pro', detail: 'd' }, ${JSON.stringify(PASS_OUT)}, {
      hasError: false, stepIdx: 3, snap: ${JSON.stringify(SNAP)}, origin: 'direct',
    });
    state.pendingBackgroundAudits = [{
      taskId: ${JSON.stringify(taskId)},
      stepIdx: 4,
      target: ${JSON.stringify(SNAP)},
      prevProMut: 2,
      prevProAudit: 3,
      auditOrigin: 'direct',
      audit: { council: true, councilMeta: { requestedMembers: ['dsh'], tierOverride: 'standard' } },
    }];
    coreState.reconcilePendingBackgroundAudits(${JSON.stringify(convId)}, state, ${JSON.stringify(POLICY)});
    assert.equal(state.byProvider.codex.lastProStep, 3, 'failed council with BLOCK must not erase prior valid vote');
    assert.equal(state.lastAuditDecisionReason, 'council-failed');
  `;
  const res3 = spawnSync(process.execPath, ['--input-type=module', '-e', script3], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fakeHome,
      AGENT_GOVERNOR_BRAIN_DIR: path.join(fakeHome, '.gemini', 'antigravity', 'brain'),
    },
  });
  fs.rmSync(fakeHome, { recursive: true, force: true });
  assert.equal(res3.status, 0, res3.stderr || res3.stdout);
});

test('R7-STRICT-PTC: run_code is refused fail-closed by default when MINIMAX_STRICT_NO_PTC is unset', () => {
  const repo = mkRepo('r7-ptc');
  const root = mkFakeRoot('r7-ptc-root', path.join(TMP, 'r7-ptc-tracker.jsonl'));
  const env = { ...process.env, HOME, AGENT_GOVERNOR_ROOT: root, MINIMAX_HOOKS_DATA: DATA };
  delete env.MINIMAX_STRICT_NO_PTC;
  const res = spawnSync(process.execPath, [ADAPTER, 'pretool'], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'r7-ptc',
      cwd: repo,
      tool_name: 'run_code',
      tool_input: { code: '// note\u2028await tools.write({ path: "file", content: "x" });' },
    }),
    encoding: 'utf8',
    timeout: 30000,
    env,
  });
  assert.equal(res.status, 2, 'run_code must be refused by default without env var: ' + res.stderr);
  assert.match(res.stderr, /MINIMAX_STRICT_NO_PTC/);
});

test('LOOP-006: council taskId collision is refused when provider/tier are omitted, and unknown tools fail closed', () => {
  // 1. Two councils omitting provider/tier with different councilMeta on the same taskId/root/rev must collide.
  const state = coreState.defaultState();
  const base = {
    taskId: 'conv/council-1',
    logPath: '/tmp/c.log',
    stepIdx: 5,
    prevProMut: 0,
    prevProAudit: 0,
    auditOrigin: 'direct',
    outputAttribution: 'attributable',
    target: { root: '/r', rev: 'A' },
    createdAt: new Date().toISOString(),
  };
  coreState.enqueuePendingBackgroundAudit(state, {
    ...base,
    audit: { council: true, councilMeta: { requestedMembers: ['codex'], tierOverride: 'standard', forceReflex: false } },
  });
  coreState.enqueuePendingBackgroundAudit(state, {
    ...base,
    audit: { council: true, councilMeta: { requestedMembers: ['dsh'], tierOverride: 'standard', forceReflex: false } },
  });
  assert.equal(state.lastAuditDecision, 'uncreditable');
  assert.equal(state.lastAuditDecisionReason, 'task-id-collision');
  assert.equal(state.pendingBackgroundAudits.length, 1);

  // 2. Two councils omitting provider, tier, AND councilMeta must fail closed as a collision.
  const state2 = coreState.defaultState();
  coreState.enqueuePendingBackgroundAudit(state2, { ...base, audit: { council: true } });
  coreState.enqueuePendingBackgroundAudit(state2, { ...base, audit: { council: true } });
  assert.equal(state2.lastAuditDecision, 'uncreditable');
  assert.equal(state2.lastAuditDecisionReason, 'task-id-collision');

  // 3. Two identical councils with full councilMeta remain idempotent (not a collision).
  const state3 = coreState.defaultState();
  const sameCouncil = { council: true, councilMeta: { requestedMembers: ['dsh', 'codex'], tierOverride: 'standard', forceReflex: false } };
  coreState.enqueuePendingBackgroundAudit(state3, { ...base, audit: sameCouncil });
  coreState.enqueuePendingBackgroundAudit(state3, {
    ...base,
    audit: { council: true, councilMeta: { requestedMembers: ['codex', 'dsh'], tierOverride: 'standard', forceReflex: false } },
  });
  assert.notEqual(state3.lastAuditDecisionReason, 'task-id-collision');

  // 4. Non-council entries omitting provider/tier also fail closed as collision.
  const state4 = coreState.defaultState();
  coreState.enqueuePendingBackgroundAudit(state4, { ...base, audit: {} });
  coreState.enqueuePendingBackgroundAudit(state4, { ...base, audit: {} });
  assert.equal(state4.lastAuditDecisionReason, 'task-id-collision');

  // 5. Unknown top-level tool_name is refused fail-closed by minimax-dispatch allowlist; known read-only & MCP pass.
  const repo = mkRepo('loop6-unk');
  const root = mkFakeRoot('loop6-unk-root', path.join(TMP, 'loop6-unk-tracker.jsonl'));
  const denyTools = ['unknown_tool', 'mcp__evil__write_file', 'apply_patch'];
  for (const toolName of denyTools) {
    const r = runAdapter(
      'pretool',
      { hook_event_name: 'PreToolUse', session_id: 'loop6-unk', cwd: repo, tool_name: toolName, tool_input: {} },
      { root },
    );
    assert.equal(r.status, 2, `${toolName} must be refused fail-closed: ${r.stderr}`);
    assert.match(r.stderr, /allowlist/i);
  }
  const allowTools = ['read', 'grep', 'glob', 'mcp__agent-governor__agent_governor_check'];
  for (const toolName of allowTools) {
    const r = runAdapter(
      'pretool',
      { hook_event_name: 'PreToolUse', session_id: 'loop6-ok', cwd: repo, tool_name: toolName, tool_input: {} },
      { root },
    );
    assert.equal(r.status, 0, `${toolName} must be allowed: ${r.stderr}`);
  }
});

test('LOOP-007: rev-1 pro + rev-2 reflex preserves rev-2 vote on rev-1 veto, and quoted command -- flags are caught', () => {
  // 1. Provider casts pro vote on rev-1, then reflex vote on rev-2; veto on rev-1 voids pro only, keeping rev-2 reflex.
  const state = coreState.defaultState();
  state.lastMutationStep = 2;
  state.lastProMutationStep = 0;
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'pro', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 5, snap: SNAP, origin: 'direct',
  });
  coreState.applyAuditOutcome(state, POLICY, { provider: 'dsh', tier: 'reflex', detail: 'd' }, PASS_OUT, {
    hasError: false, stepIdx: 6, snap: SNAP2, origin: 'direct',
  });
  assert.equal(state.byProvider.dsh.lastProAuditRevision, SNAP.rev);
  assert.equal(state.byProvider.dsh.lastRevision, SNAP2.rev);

  coreState.applyAuditOutcome(
    state,
    POLICY,
    { provider: 'codex', tier: 'pro', detail: 'c', isBrainAudit: true },
    { provided: true, text: 'VERDICT: REJECT' },
    { hasError: false, stepIdx: 7, snap: SNAP, origin: 'direct' },
  );
  assert.equal(state.byProvider.dsh.lastProStep, 0, 'rev-1 pro vote must be voided by rev-1 veto');
  assert.equal(state.lastDshProStep, 0, 'legacy lastDshProStep mirror must be voided');
  assert.equal(state.byProvider.dsh.lastStep, 6, 'rev-2 reflex vote must survive rev-1 veto');
  assert.equal(state.lastDshStep, 6, 'legacy lastDshStep mirror must preserve rev-2 reflex vote');
  assert.equal(coreState.getEffectiveAuditView(state, POLICY, SNAP2, 0).lastAuditStep, 6);

  // 2. Quoted "--" flags after command/builtin/exec/time inside substitutions must still be refused.
  const repo = mkRepo('loop7-qdd');
  const root = mkFakeRoot('loop7-qdd-root', path.join(TMP, 'loop7-qdd-tracker.jsonl'));
  const bad = [
    'echo "$(command "--" cd /tmp && pwd)"',
    'echo "$(command \'--\' "cd" /tmp && pwd)"',
    'echo "$(command "-p" "--" cd /tmp && pwd)"',
    'echo "$(builtin "--" cd /tmp && pwd)"',
    'echo "$(exec "--" cd /tmp && pwd)"',
    'echo "$(time "--" cd /tmp && pwd)"',
  ];
  for (const command of bad) {
    const r = runAdapter(
      'pretool',
      { hook_event_name: 'PreToolUse', session_id: 'loop7-qdd', cwd: repo, tool_name: 'bash', tool_input: { command } },
      { root },
    );
    assert.equal(r.status, 2, 'quoted -- flag must not bypass scope check: ' + command + ' -> ' + r.stderr);
    assert.match(r.stderr, /substitution|directory/);
  }

  // 3. Tracker option() preserves flags BEFORE "--" and ignores flags AFTER "--".
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-loop7-opt-'));
  const stateDir = path.join(fakeHome, '.agent-governor', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.agent-governor'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.agent-governor', 'policy.json'), JSON.stringify(POLICY));
  const convId = 'loop7-opt-conv';
  const tracker = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-tracker.mjs');
  const envelope = JSON.stringify({
    auditor: 'codex',
    family: 'openai',
    tier: 'standard',
    model: 'gpt-6.2-sol',
    status: 'ok',
    root: repo,
    verdict: 'PASS',
    audit: 'VERDICT: PASS',
  });
  const tr = spawnSync(process.execPath, [tracker], {
    input: JSON.stringify({
      conversationId: convId,
      cwd: repo,
      stepIdx: 5,
      origin: 'direct',
      outputAttribution: 'attributable',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'agent-governor brain audit --auditor codex --tier standard -- --tier reflex', Cwd: repo },
      },
      toolResponse: { output: envelope },
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: fakeHome, AGENT_GOVERNOR_STATE_DIR: stateDir },
  });
  assert.equal(tr.status, 0, tr.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, `${convId}.json`), 'utf8'));
  assert.equal(saved.byProvider.codex.lastTier, 'pro', 'option() must keep --auditor/--tier before -- and ignore --tier reflex after --');
  fs.rmSync(fakeHome, { recursive: true, force: true });
});
