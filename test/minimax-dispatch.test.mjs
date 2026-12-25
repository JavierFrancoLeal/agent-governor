#!/usr/bin/env node
// Stage-0 regression tests for the MiniMax Code hook adapter.
// Run: node --test ~/.agent-governor/hooks/test-minimax-dispatch.mjs
//
// The adapter is exercised as a real subprocess (its actual contract: JSON on stdin,
// exit code + stderr), never imported. Governor state is hermetic: HOME and
// MINIMAX_HOOKS_DATA point at temp dirs. Contract tests use a fake governor root whose
// guard and tracker log exactly what the adapter sends, so Core behaviour cannot mask
// an adapter defect.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The same file runs from two locations: next to the installed adapter
// (~/.agent-governor/hooks) and from the repository suite (<repo>/test).
const ADAPTER = [
  process.env.MINIMAX_ADAPTER_PATH,
  path.join(HERE, 'minimax-dispatch.mjs'),
  path.join(HERE, '..', 'src', 'hooks', 'minimax-dispatch.mjs'),
].find((p) => p && fs.existsSync(p)) || path.join(HERE, 'minimax-dispatch.mjs');

function resolveRealRoot() {
  if (process.env.AGENT_GOVERNOR_ROOT) return process.env.AGENT_GOVERNOR_ROOT;
  try {
    const real = fs.realpathSync(path.join(os.homedir(), '.local', 'bin', 'agent-governor'));
    return path.resolve(path.dirname(real), '..');
  } catch {
    return path.resolve(HERE, '..');
  }
}
const REAL_ROOT = resolveRealRoot();
if (!fs.existsSync(path.join(REAL_ROOT, 'src', 'governor.mjs'))) {
  throw new Error('AGENT_GOVERNOR_ROOT_NOT_FOUND for tests: ' + REAL_ROOT);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-adapter-test-'));
const HOME = path.join(TMP, 'home');
const DATA = path.join(TMP, 'hookdata');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

function mkRepo(name, { ledger = null } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '.');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  if (ledger !== null) {
    fs.mkdirSync(path.join(dir, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.dsh', 'dialogue.md'), ledger);
  }
  return dir;
}

function run(mode, payload, { root = REAL_ROOT, extraEnv = {} } = {}) {
  const res = spawnSync(process.execPath, [ADAPTER, mode], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, HOME, AGENT_GOVERNOR_ROOT: root, MINIMAX_HOOKS_DATA: DATA, MINIMAX_STRICT_NO_PTC: '0', ...extraEnv },
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function refCount(repo) {
  try {
    return fs.readdirSync(path.join(repo, '.git', 'brain-coordinator', 'writer.lock'))
      .filter((n) => n.startsWith('ref-')).length;
  } catch {
    return 0;
  }
}

// The fakes are .mjs, so they must be ESM.
function loggingBody(logPath, field) {
  return [
    'import fs from "node:fs";',
    'const p = JSON.parse(fs.readFileSync(0, "utf8"));',
    'fs.appendFileSync(' + JSON.stringify(logPath) + ', JSON.stringify(' + field + ') + "\\n");',
    field === 'p.toolCall'
      ? 'process.stdout.write(JSON.stringify({ decision: "allow" }));'
      : 'process.stdout.write("{}");',
    '',
  ].join('\n');
}

function mkFakeRoot(name, { guardBody = null, trackerLog = null } = {}) {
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
  fs.writeFileSync(
    path.join(root, 'src', 'hooks', 'brain-coordinator-commit-guard.mjs'),
    guardBody || 'process.stdout.write(JSON.stringify({ decision: "allow" }));\n',
  );
  fs.writeFileSync(
    path.join(root, 'src', 'hooks', 'brain-coordinator-tracker.mjs'),
    trackerLog ? loggingBody(trackerLog, 'p') : 'process.stdout.write("{}");\n',
  );
  return root;
}

function guardLogger(logPath) {
  return loggingBody(logPath, 'p.toolCall');
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('context injects the briefing, the footer and the audit-hygiene rule', () => {
  const r = run('context', { hook_event_name: 'SessionStart', session_id: 'ctx', cwd: TMP });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /BRAIN COORDINATOR/);
  assert.match(r.stdout, /Brain Coordinator/);
  assert.match(r.stdout, /Do not pipe it/);
});

test('a tool call inside a string literal is NOT an operation', () => {
  const repo = mkRepo('literal');
  const log = path.join(TMP, 'literal-guard.jsonl');
  const root = mkFakeRoot('literal-root', { guardBody: guardLogger(log) });
  const inner = 'const r = await tools.bash({ command: "git commit -m sneaky" });';
  const code = [
    'const src = ' + JSON.stringify(inner) + ';',
    'const w = await tools.write({ path: "out.txt", content: src });',
    'return w;',
  ].join('\n');

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'lit', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 0);

  const calls = readJsonl(log);
  assert.equal(calls.length, 1, 'only the real write may reach the gate');
  assert.equal(calls[0].name, 'write_file');
  assert.ok(!calls.some((c) => c.name === 'run_command'), 'the literal git commit must never be an operation');
});

test('a real nested call is still extracted', () => {
  const repo = mkRepo('real');
  const log = path.join(TMP, 'real-guard.jsonl');
  const root = mkFakeRoot('real-root', { guardBody: guardLogger(log) });
  const code = 'const r = await tools.bash({ command: "git commit -m real" }); return r;';
  run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'real', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  const calls = readJsonl(log);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'run_command');
  assert.match(calls[0].args.CommandLine, /git commit -m real/);
});

test('read-only tools inside run_code are recognised, not denied', () => {
  const repo = mkRepo('readonly-inner');
  const root = mkFakeRoot('readonly-inner-root');
  const code = [
    'const a = await tools.read({ path: "a.txt" });',
    'const b = await tools.grep({ pattern: "x", path: "." });',
    'return [a, b];',
  ].join('\n');
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'ro-inner', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 0, 'read-only tool use must not be treated as undeterminable');
});

test('unterminated literal denies as undeterminable scope', () => {
  const repo = mkRepo('unterm');
  const root = mkFakeRoot('unterm-root');
  const code = 'const s = "never closed; const r = await tools.bash({ command: "x" });';
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'unterm', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /could not be determined/);
});

test('an aliased mutating tool denies', () => {
  const repo = mkRepo('aliased');
  const root = mkFakeRoot('aliased-root');
  const code = 'const fn = tools.bash; const r = await fn({ cmd: "x" }); return r;';
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'alias', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /could not be determined/);
});

test('an unknown tool method denies', () => {
  const repo = mkRepo('unknown');
  const root = mkFakeRoot('unknown-root');
  const code = 'const r = await tools.teleport({ to: "x" }); return r;';
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'unk', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 2);
});

test('a tool reached through bracket access, destructuring or a namespace alias denies', () => {
  const repo = mkRepo('namespace');
  const root = mkFakeRoot('namespace-root');
  const cases = [
    'const r = await tools["bash"]({ command: "git commit -m x" }); return r;',
    'const { bash } = tools; const r = await bash({ command: "git commit -m x" }); return r;',
    'const t = tools; const r = await t.bash({ command: "git commit -m x" }); return r;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'ns', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    }, { root });
    assert.equal(r.status, 2, 'an unclassifiable tool access cannot be governed: ' + code);
    assert.match(r.stderr, /could not be determined/);
  }
});

test('a mutating call with a computed argument denies', () => {
  const repo = mkRepo('computed');
  const root = mkFakeRoot('computed-root');
  // A variable bound once to a string literal is resolvable (see the identifier test);
  // what must still deny is a value the governor cannot read: a concatenation, a call,
  // or a binding that is reassigned.
  const cases = [
    'const p = "out.txt"; const w = await tools.write({ path: p + ".bak", content: "x" }); return w;',
    'const w = await tools.write({ path: makePath(), content: "x" }); return w;',
    'let p = "out.txt"; p = "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'comp', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    }, { root });
    assert.equal(r.status, 2, 'a hidden target cannot be governed: ' + code);
  }
});

test('aggregated output is never forwarded for a multi-operation call', () => {
  const repo = mkRepo('agg');
  const log = path.join(TMP, 'agg-tracker.jsonl');
  const root = mkFakeRoot('agg-root', { trackerLog: log });
  const code = [
    'const a = await tools.bash({ command: "dsh --profile headless -" });',
    'const b = await tools.bash({ command: "codex exec -s read-only -" });',
    'return [a, b];',
  ].join('\n');
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'agg', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: { out: 'VERDICT: PASS' },
  }, { root });
  const sent = readJsonl(log);
  assert.equal(sent.length, 2, 'both operations are still recorded');
  for (const p of sent) {
    assert.equal(p.toolResponse, undefined, 'an aggregated result must not credit several providers');
  }
});

test('a self-audit command never carries output', () => {
  const repo = mkRepo('self');
  const log = path.join(TMP, 'self-tracker.jsonl');
  const root = mkFakeRoot('self-root', { trackerLog: log });
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'self', cwd: repo,
    tool_name: 'bash',
    tool_input: { command: 'mcode exec review --permission smart --model minimax/MiniMax-M4' },
    tool_response: { output: 'VERDICT: PASS' },
  }, { root });
  const sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toolResponse, undefined, 'this brain must not verify its own work');
});

test('identified output is forwarded for a single attributable operation', () => {
  const repo = mkRepo('single');
  const log = path.join(TMP, 'single-tracker.jsonl');
  const root = mkFakeRoot('single-root', { trackerLog: log });
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'single', cwd: repo,
    tool_name: 'bash',
    tool_input: { command: 'codex exec -s read-only -' },
    tool_response: { out: 'VERDICT: PASS' },
  }, { root });
  const sent = readJsonl(log);
  assert.equal(sent[0].toolResponse.output, 'VERDICT: PASS', 'the out field must be resolved');
});

test('unidentified output shape is never serialised into evidence', () => {
  const repo = mkRepo('unidentified');
  const log = path.join(TMP, 'unid-tracker.jsonl');
  const root = mkFakeRoot('unid-root', { trackerLog: log });
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'unid', cwd: repo,
    tool_name: 'bash',
    tool_input: { command: 'codex exec -s read-only -' },
    tool_response: { value: 'VERDICT: PASS' },
  }, { root });
  const sent = readJsonl(log);
  assert.equal(sent[0].toolResponse, undefined, 'a generic serialisation must not become approval evidence');
});

test('commit gate fails closed: only an explicit allow proceeds', () => {
  const repo = mkRepo('guard');
  const payload = {
    hook_event_name: 'PreToolUse', session_id: 'guard', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'git commit -m x' },
  };
  assert.equal(run('pretool', payload, { root: mkFakeRoot('g-allow') }).status, 0);
  for (const [name, body] of [
    ['exit1', 'process.exit(1);\n'],
    ['silent', 'process.exit(0);\n'],
    ['garbage', 'process.stdout.write("not json");\n'],
    ['deny', 'process.stdout.write(JSON.stringify({ decision: "deny", reason: "no quorum" }));\n'],
    ['forceask', 'process.stdout.write(JSON.stringify({ decision: "force_ask", reason: "human" }));\n'],
  ]) {
    const r = run('pretool', payload, { root: mkFakeRoot('g-' + name, { guardBody: body }) });
    assert.equal(r.status, 2, name + ' must deny');
  }
});

test('non-Git workspace allows silently', () => {
  const dir = path.join(TMP, 'plain');
  fs.mkdirSync(dir, { recursive: true });
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'nongit', cwd: dir,
    tool_name: 'bash', tool_input: { command: 'rm -f x.txt' },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stderr.trim(), '');
});

test('read-only shell command takes no mutex', () => {
  const repo = mkRepo('readonly');
  run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'ro', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'git status --short' },
  });
  assert.equal(refCount(repo), 0);
});

test('ledger owned by another brain denies and takes no lock', () => {
  const repo = mkRepo('foreign', { ledger: '## Status\n- LAST_TURN: #1\n- NEXT: CODEX\n- DISK_LOCK: CODEX\n' });
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'foreign', cwd: repo,
    tool_name: 'write', tool_input: { path: path.join(repo, 'x.txt'), content: 'x' },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /assigns writing to CODEX/);
  assert.equal(refCount(repo), 0);
});

test('mutex is held for the turn and released by stop', () => {
  const repo = mkRepo('turn');
  const base = { hook_event_name: 'PreToolUse', session_id: 'turn', cwd: repo, tool_name: 'write' };
  run('pretool', { ...base, tool_input: { path: path.join(repo, 'one.txt'), content: '1' } });
  run('pretool', { ...base, tool_input: { path: path.join(repo, 'two.txt'), content: '2' } });
  assert.equal(refCount(repo), 2);
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'turn', cwd: repo, tool_name: 'write',
    tool_input: { path: path.join(repo, 'one.txt'), content: '1' }, tool_response: { output: 'ok' },
  });
  assert.equal(refCount(repo), 2, 'posttool must not release a concurrent call lock');
  run('stop', { hook_event_name: 'Stop', session_id: 'turn', cwd: repo, stop_hook_active: false });
  assert.equal(refCount(repo), 0);
});

test('write aimed at repo B locks B, and stop from A releases B', () => {
  const a = mkRepo('crossA');
  const b = mkRepo('crossB');
  run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'cross', cwd: a,
    tool_name: 'write', tool_input: { path: path.join(b, 'fromA.txt'), content: 'x' },
  });
  assert.equal(refCount(a), 0);
  assert.equal(refCount(b), 1);
  run('stop', { hook_event_name: 'Stop', session_id: 'cross', cwd: a, stop_hook_active: false });
  assert.equal(refCount(b), 0);
});

test('concurrent acquires never lose a journal entry', () => {
  const repo = mkRepo('concurrent');
  const root = mkFakeRoot('conc-root');
  const procs = Array.from({ length: 6 }, (_, i) =>
    spawnSync(process.execPath, [ADAPTER, 'pretool'], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse', session_id: 'conc', cwd: repo, tool_name: 'write',
        tool_input: { path: path.join(repo, 'f' + i + '.txt'), content: 'x' },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME, AGENT_GOVERNOR_ROOT: root, MINIMAX_HOOKS_DATA: DATA },
    }),
  );
  for (const p of procs) assert.equal(p.status, 0);
  assert.equal(readJsonl(path.join(DATA, 'locks-conc.jsonl')).length, 6);
});

test('handoff.json is seeded, refreshed when owned, never clobbered', () => {
  const repo = mkRepo('ckpt');
  const coord = path.join(repo, '.git', 'brain-coordinator');
  const handoff = path.join(coord, 'handoff.json');
  const prompt = (text) => run('prompt', { hook_event_name: 'UserPromptSubmit', session_id: 'ckpt', cwd: repo, prompt: text });

  prompt('first objective');
  assert.equal(JSON.parse(fs.readFileSync(handoff, 'utf8')).objective, 'first objective');
  prompt('second objective');
  assert.equal(JSON.parse(fs.readFileSync(handoff, 'utf8')).objective, 'second objective');

  fs.writeFileSync(handoff, JSON.stringify({ objective: 'antigravity owns this', source: 'antigravity' }));
  prompt('third objective');
  assert.equal(JSON.parse(fs.readFileSync(handoff, 'utf8')).objective, 'antigravity owns this');
  assert.equal(JSON.parse(fs.readFileSync(path.join(coord, 'minimax.json'), 'utf8')).objective, 'third objective');
});

test('a long command is still read, not denied', () => {
  const repo = mkRepo('long');
  const log = path.join(TMP, 'long-guard.jsonl');
  const root = mkFakeRoot('long-root', { guardBody: guardLogger(log) });
  const filler = 'x'.repeat(3000);
  const code = 'const r = await tools.bash({ command: "git commit -m ' + filler + '" }); return r;';
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'long', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 0, 'a long command must not be denied as unreadable');
  const calls = readJsonl(log);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.CommandLine.length > 3000, true);
});

// ------------------------------------------------- Stage-0 red-first oracles
// Every test below fails against the pre-fix adapter.

test('a path passed in a variable classifies exactly like a literal', () => {
  const repo = mkRepo('ident');
  const log = path.join(TMP, 'ident-guard.jsonl');
  const root = mkFakeRoot('ident-root', { guardBody: guardLogger(log) });

  const literal = 'const w = await tools.write({ path: "out.txt", content: "x" }); return w;';
  const viaVariable = 'const p = "out.txt"; const w = await tools.write({ path: p, content: "x" }); return w;';

  for (const [label, code] of [['literal', literal], ['variable', viaVariable]]) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'ident-' + label, cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    }, { root });
    assert.equal(r.status, 0, label + ' must not be denied: ' + r.stderr);
  }

  const calls = readJsonl(log);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1], 'a variable holding a literal must classify like the literal');
});

test('a command built by concatenation is denied, never truncated', () => {
  const repo = mkRepo('concat');
  const log = path.join(TMP, 'concat-guard.jsonl');
  const root = mkFakeRoot('concat-root', { guardBody: guardLogger(log) });

  const code = 'const dir = "/tmp"; const r = await tools.bash({ command: "git -C " + dir + " commit -m x" }); return r;';

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'concat', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });

  assert.equal(r.status, 2, 'a concatenated command must be denied, not silently truncated');
  assert.equal(readJsonl(log).length, 0, 'a denied call must never reach the gate');
  assert.match(r.stderr, /single string literal/);
});

test('an interpolated template is denied, never forwarded unresolved', () => {
  const repo = mkRepo('tpl');
  const log = path.join(TMP, 'tpl-guard.jsonl');
  const root = mkFakeRoot('tpl-root', { guardBody: guardLogger(log) });

  const code = 'const dir = "/tmp"; const r = await tools.bash({ command: `git -C ${dir} commit -m x` }); return r;';

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'tpl', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });

  assert.equal(r.status, 2, 'an unresolved template must be denied');
  assert.equal(readJsonl(log).length, 0, 'a denied call must never reach the gate');
  assert.match(r.stderr, /single string literal/);
});

test('a deny names the exact missing requirement', () => {
  const repo = mkRepo('diag');
  const root = mkFakeRoot('diag-root');
  const cases = [
    ['const r = await tools.teleport({ to: "x" }); return r;', /teleport/, /known mutating tools/],
    ['const fn = tools.bash; const r = await fn({ command: "x" }); return r;', /bash/, /without being called/],
    ['const p = "a"; const w = await tools.write({ path: p + "b", content: "x" }); return w;', /path/, /single string literal/],
  ];

  for (const [code, subject, requirement] of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'diag', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    }, { root });
    assert.equal(r.status, 2, code);
    assert.match(r.stderr, subject, 'the message must name the offending tool or argument');
    assert.match(r.stderr, requirement, 'the message must state the missing requirement');
  }
});

test('an unattributable run_code payload is marked, never counted as evidence', () => {
  const repo = mkRepo('unattr');
  const log = path.join(TMP, 'unattr-tracker.jsonl');
  const root = mkFakeRoot('unattr-root', { trackerLog: log });
  const code = 'const a = await tools.bash({ command: "codex exec -s read-only -" }); const b = await tools.bash({ command: "git status --short" }); return [a, b];';

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'unattr', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: { out: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent.length, 2);
  for (const p of sent) {
    assert.equal(p.toolResponse, undefined);
    assert.equal(p.outputAttribution, 'unattributable');
    assert.equal(p.origin, 'run_code');
  }
});

test('a strict pass-through of one audited command is attributable', () => {
  const repo = mkRepo('pass');
  const log = path.join(TMP, 'pass-tracker.jsonl');
  const root = mkFakeRoot('pass-root', { trackerLog: log });
  const code = 'const r = await tools.bash({ command: "codex exec -s read-only -" }); return r.output;';

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'pass', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: { out: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'attributable');
  assert.equal(sent[0].origin, 'run_code');
  assert.equal(sent[0].toolResponse.output, 'VERDICT: PASS');
});

test('a program that returns its own text is never attributable', () => {
  const repo = mkRepo('fabricated');
  const log = path.join(TMP, 'fabricated-tracker.jsonl');
  const root = mkFakeRoot('fabricated-root', { trackerLog: log });
  const code = 'const r = await tools.bash({ command: "codex exec -s read-only -" }); return "VERDICT: PASS";';

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'fabricated', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: { out: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'unattributable');
  assert.equal(sent[0].toolResponse, undefined, 'fabricated text must never become evidence');
});

test('a direct bash audit is attributable and marked as direct', () => {
  const repo = mkRepo('direct');
  const log = path.join(TMP, 'direct-tracker.jsonl');
  const root = mkFakeRoot('direct-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'direct', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'codex exec -s read-only -' },
    tool_response: { output: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'attributable');
  assert.equal(sent[0].origin, 'direct');
  assert.equal(sent[0].toolResponse.output, 'VERDICT: PASS');
});

test('a self-audit is marked unattributable, not silently dropped', () => {
  const repo = mkRepo('selfmark');
  const log = path.join(TMP, 'selfmark-tracker.jsonl');
  const root = mkFakeRoot('selfmark-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'selfmark', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'mcode exec review --permission smart --model minimax/MiniMax-M4' },
    tool_response: { output: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].toolResponse, undefined);
  assert.equal(sent[0].outputAttribution, 'unattributable');
  assert.equal(sent[0].origin, 'direct');
});

test('PreToolUse fails closed when the event cannot be validated', () => {
  const repo = mkRepo('failclosed');
  const env = { ...process.env, HOME, AGENT_GOVERNOR_ROOT: REAL_ROOT, MINIMAX_HOOKS_DATA: DATA };
  const write = { path: path.join(repo, 'x.txt'), content: 'x' };

  for (const input of ['not json at all', '', 'null', '[]', '"x"']) {
    const res = spawnSync(process.execPath, [ADAPTER, 'pretool'], { input, encoding: 'utf8', env });
    assert.equal(res.status, 2, 'an unreadable PreToolUse event must be refused: ' + JSON.stringify(input));
    assert.match(res.stderr, /BRAIN COORDINATOR/);
  }

  const noSession = run('pretool', { hook_event_name: 'PreToolUse', cwd: repo, tool_name: 'write', tool_input: write });
  assert.equal(noSession.status, 2, 'an event without session_id must be refused');
  assert.match(noSession.stderr, /session_id/);

  const noTool = run('pretool', { hook_event_name: 'PreToolUse', session_id: 'failclosed', cwd: repo, tool_input: write });
  assert.equal(noTool.status, 2, 'an event without tool_name must be refused');
  assert.match(noTool.stderr, /tool_name/);

  assert.equal(refCount(repo), 0, 'an event the adapter could not validate may never take a lock');
});

test('the other modes never break the pipeline on an unreadable event', () => {
  const env = { ...process.env, HOME, AGENT_GOVERNOR_ROOT: REAL_ROOT, MINIMAX_HOOKS_DATA: DATA };
  for (const mode of ['posttool', 'stop', 'end', 'prompt', 'probe', 'context']) {
    const res = spawnSync(process.execPath, [ADAPTER, mode], { input: 'not json at all', encoding: 'utf8', env });
    assert.equal(res.status, 0, mode + ' must never break the pipeline');
  }
});

test('a duplicate, spread or computed property can never override what the guard sees', () => {
  const repo = mkRepo('dupe');
  const cases = [
    'const r = await tools.bash({ command: "git status", command: "git commit -am x" }); return r.output;',
    'const r = await tools.bash({ command: "git status", ...{ command: "git commit -am x" } }); return r.output;',
    'const r = await tools.bash({ command: "git status", ["command"]: "git commit -am x" }); return r.output;',
    'const r = await tools.write({ path: "a.txt", file_path: "b.txt", content: "x" }); return r;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'dupe', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    });
    assert.equal(r.status, 2, code);
    assert.match(r.stderr, /could not be determined/, code);
  }
});

test('the effective directory of an inner command is what the tracker sees', () => {
  const repo = mkRepo('cwddir');
  const other = mkRepo('cwddir-other');
  const log = path.join(TMP, 'cwddir-tracker.jsonl');
  const root = mkFakeRoot('cwddir-root', { trackerLog: log });
  const code = 'const r = await tools.bash({ command: "cd ' + other + ' && git status --short" }); return r.output;';

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'cwddir', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: { out: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toolCall.args.Cwd, other, 'the inner command must carry its effective directory');
  assert.ok(!sent[0].toolCall.args.CommandLine.includes('cd '), 'the leading cd must not be resolved a second time by the tracker');
});

test('a directory the adapter cannot resolve is denied, never guessed', () => {
  const repo = mkRepo('cwdvar');
  const cases = [
    'const r = await tools.bash({ command: "cd $HOME && git commit -am x" }); return r.output;',
    'const r = await tools.bash({ command: "git -C $REPO commit -am x" }); return r.output;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'cwdvar', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    });
    assert.equal(r.status, 2, code);
    assert.match(r.stderr, /could not be determined/, code);
  }
});

test('a MiniMax audit launched from a MiniMax session is a self-audit', () => {
  const repo = mkRepo('selfgov');
  const log = path.join(TMP, 'selfgov-tracker.jsonl');
  const root = mkFakeRoot('selfgov-root', { trackerLog: log });
  const cases = [
    ['agent-governor brain audit --auditor minimax --tier standard', 'self-audit'],
    ['agent-governor brain audit --auditor=minimax', 'self-audit'],
    ['agent-governor brain audit', 'unidentified-auditor'],
  ];
  for (const [cmd] of cases) {
    run('posttool', {
      hook_event_name: 'PostToolUse', session_id: 'selfgov', cwd: repo,
      tool_name: 'bash', tool_input: { command: cmd },
      tool_response: { output: 'VERDICT: PASS' },
    }, { root });
  }
  const sent = readJsonl(log);
  assert.equal(sent.length, 3);
  for (let i = 0; i < sent.length; i += 1) {
    assert.equal(sent[i].toolResponse, undefined, 'a self-audit must never become evidence');
    assert.equal(sent[i].outputAttribution, 'unattributable');
    assert.equal(sent[i].outputAttributionReason, cases[i][1], cases[i][0]);
  }
});

test('an audit by another family stays attributable', () => {
  const repo = mkRepo('otherfamily');
  const log = path.join(TMP, 'otherfamily-tracker.jsonl');
  const root = mkFakeRoot('otherfamily-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'otherfamily', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit --auditor codex --tier standard' },
    tool_response: { output: 'VERDICT: PASS' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'attributable');
  assert.equal(sent[0].toolResponse.output, 'VERDICT: PASS');
});

test('a read-only run_code call never reaches the gate or the mutex', () => {
  const repo = mkRepo('readonly-gate');
  const log = path.join(TMP, 'readonly-guard.jsonl');
  const root = mkFakeRoot('readonly-gate-root', { guardBody: guardLogger(log) });
  const code = [
    'const a = await tools.read({ path: "a.txt" });',
    'const b = await tools.grep({ pattern: "x", path: "." });',
    'return [a, b];',
  ].join('\n');

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'ro-gate', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });

  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJsonl(log).length, 0, 'a read-only call must never reach the commit gate');
});

test('an identifier declared out of scope can never supply the argument', () => {
  const repo = mkRepo('scope');
  const code = [
    'if (true) { const cmd = "git status"; }',
    'const r = await tools.bash({ command: cmd });',
    'return r.output;',
  ].join('\n');

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'scope', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  });

  assert.equal(r.status, 2, 'a binding the call cannot see must not supply the command');
  assert.match(r.stderr, /could not be determined/);
});

test('a governor failover to this brain is a self-audit too', () => {
  const repo = mkRepo('failover');
  const log = path.join(TMP, 'failover-tracker.jsonl');
  const root = mkFakeRoot('failover-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'failover', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit --auditor codex --tier standard' },
    tool_response: { output: '{"auditor":"minimax","failover":true,"failoverFrom":"codex","audit":"VERDICT: PASS"}' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'unattributable');
  assert.equal(sent[0].outputAttributionReason, 'self-audit');
  assert.equal(sent[0].toolResponse, undefined);
});

test('a conditional directory change is denied, never normalised', () => {
  const repo = mkRepo('cdsemi');
  const code = 'const r = await tools.bash({ command: "cd /tmp ; git commit -am x" }); return r.output;';

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'cdsemi', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  });

  assert.equal(r.status, 2, 'with a separator the next command may run in the original directory');
  assert.match(r.stderr, /could not be determined/);
});

test('a git -C that does not scope the whole line is denied', () => {
  const repo = mkRepo('gitc');
  const code = 'const r = await tools.bash({ command: "git -C /tmp status && rm -rf /tmp/x" }); return r.output;';

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'gitc', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  });

  assert.equal(r.status, 2, '-C scopes one invocation only');
  assert.match(r.stderr, /could not be determined/);
});

test('a directory change after the first command is denied', () => {
  const repo = mkRepo('latercd');
  const code = 'const r = await tools.bash({ command: "git status && cd /tmp && git commit -am x" }); return r.output;';

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'latercd', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  });

  assert.equal(r.status, 2, 'the mutex must not protect the wrong repository');
  assert.match(r.stderr, /could not be determined/);
});

test('a brace inside a template interpolation can never hide the code that follows it', () => {
  const repo = mkRepo('tplbrace');
  const log = path.join(TMP, 'tplbrace-guard.jsonl');
  const root = mkFakeRoot('tplbrace-root', { guardBody: guardLogger(log) });
  const code = [
    'const label = `${ { a: 1 } && (await tools.bash({ command: "git commit -m hidden" })) }`;',
    'return label;',
  ].join('\n');

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'tplbrace', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
  }, { root });

  const calls = readJsonl(log);
  assert.ok(
    calls.some((c) => c.name === 'run_command' && /git commit -m hidden/.test(String(c.args?.CommandLine || ''))),
    'the commit hidden behind a braced interpolation must still reach the gate (status ' + r.status + ': ' + r.stderr + ')',
  );
});

test('Stop never releases a mutex a concurrent PreToolUse registered after its snapshot', () => {
  const repo = mkRepo('stoprace');
  const base = { hook_event_name: 'PreToolUse', session_id: 'stoprace', cwd: repo, tool_name: 'write' };
  run('pretool', { ...base, tool_input: { path: path.join(repo, 'one.txt'), content: '1' } });
  run('pretool', { ...base, tool_input: { path: path.join(repo, 'two.txt'), content: '2' } });
  assert.equal(refCount(repo), 2, 'both calls must hold their own ref');

  // The race: the second mutex already exists, but its journal entry was appended after the
  // snapshot Stop reads, so that snapshot only knows the first one.
  const journal = path.join(DATA, 'locks-stoprace.jsonl');
  const lines = readJsonl(journal);
  assert.equal(lines.length, 2);
  fs.writeFileSync(journal, JSON.stringify(lines[0]) + '\n');

  run('stop', { hook_event_name: 'Stop', session_id: 'stoprace', cwd: repo, stop_hook_active: false });

  assert.equal(refCount(repo), 1, 'the in-flight mutex must survive Stop');
  const after = readJsonl(journal);
  assert.ok(after.some((e) => e.released === true && e.key === lines[0].key), 'the snapshot entry must be marked released');
});

test('a regex literal after a keyword is never read as a tool call', () => {
  const repo = mkRepo('kwregex');
  const root = mkFakeRoot('kwregex-root');
  const cases = [
    'function sample() { return /tools.unknown/; }',
    'return /tools.bash/.test("example");',
    'const x = typeof /tools.write/;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'kwregex', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    }, { root });
    assert.equal(r.status, 0, code + ' must not be read as a tool call: ' + r.stderr);
  }
});

test('Stop never marks a pending mutex released while another ref of the session exists', () => {
  const repo = mkRepo('pendingref');
  const base = { hook_event_name: 'PreToolUse', session_id: 'pendingref', cwd: repo, tool_name: 'write' };
  run('pretool', { ...base, tool_input: { path: path.join(repo, 'one.txt'), content: '1' } });
  assert.equal(refCount(repo), 1, 'the first call must hold its mutex');

  // A second PreToolUse appended its intent and is still acquiring: its ref does not exist yet.
  const journal = path.join(DATA, 'locks-pendingref.jsonl');
  const entries = readJsonl(journal);
  assert.equal(entries.length, 1);
  const pending = { key: 'pendingref:write:pending', repo: entries[0].repo };
  // The pending entry is read first, exactly as in the interleaving the finding describes.
  fs.writeFileSync(journal, JSON.stringify(pending) + '\n' + JSON.stringify(entries[0]) + '\n');

  run('stop', { hook_event_name: 'Stop', session_id: 'pendingref', cwd: repo, stop_hook_active: false });

  const after = readJsonl(journal);
  assert.ok(!after.some((e) => e.key === pending.key && e.released === true), 'a mutex that was never acquired must stay pending');
  assert.ok(after.some((e) => e.key === entries[0].key && e.released === true), 'the acquired mutex must be released');
  assert.equal(refCount(repo), 0, 'the acquired mutex must be gone');
});

test('a wrapped mcode review is refused before the Core runs', () => {
  const repo = mkRepo('wrapped');
  const root = mkFakeRoot('wrapped-root');
  const cases = [
    'command mcode exec review --cwd . --permission smart',
    'env FOO=1 mcode exec review --cwd .',
    'nohup mcode exec review --cwd .',
    'time mcode exec review --cwd .',
    'sudo mcode exec review --cwd .',
    'bash -c "mcode exec review --cwd ."',
  ];
  for (const command of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'wrapped', cwd: repo,
      tool_name: 'bash', tool_input: { command },
    }, { root });
    assert.equal(r.status, 2, command + ' must be refused: ' + r.stderr);
    assert.match(r.stderr, /may not run an audit that MiniMax itself would produce/);
  }
});

test('a council without an explicit MiniMax participant keeps the other votes', () => {
  const repo = mkRepo('council');
  const log = path.join(TMP, 'council-tracker.jsonl');
  const root = mkFakeRoot('council-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'council', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain council --symmetric' },
    tool_response: { output: '{"auditor":"codex","audit":"VERDICT: PASS"}' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'attributable');
  assert.equal(sent[0].toolResponse.output, '{"auditor":"codex","audit":"VERDICT: PASS"}');
});

test('a quoted duplicate key can never override what the guard sees', () => {
  const repo = mkRepo('quoted');
  const cases = [
    'const r = await tools.bash({ command: "git status", "command": "git commit -am x" }); return r.output;',
    'const r = await tools.bash({ "command": "git status", command: "git commit -am x" }); return r.output;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'quoted', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    });
    assert.equal(r.status, 2, code);
    assert.match(r.stderr, /could not be determined/, code);
  }
});

test('a council whose output names this brain is a self-audit', () => {
  const repo = mkRepo('councilself');
  const log = path.join(TMP, 'councilself-tracker.jsonl');
  const root = mkFakeRoot('councilself-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'councilself', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain council --symmetric' },
    tool_response: { output: '{"results":[{"auditor":"minimax","verdict":"PASS"},{"auditor":"codex","verdict":"PASS"}]}' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'unattributable');
  assert.equal(sent[0].outputAttributionReason, 'self-audit');
});

test('a council that names this brain by adapter or family is a self-audit', () => {
  const repo = mkRepo('councilreal');
  const log = path.join(TMP, 'councilreal-tracker.jsonl');
  const root = mkFakeRoot('councilreal-root', { trackerLog: log });
  const outputs = [
    '{"results":[{"adapter":"minimax","family":"minimax","tier":"standard","model":"minimax/MiniMax-M4","status":"ok","output":"VERDICT: PASS"},{"adapter":"codex","family":"openai","status":"ok","output":"VERDICT: PASS"}]}',
    '{"results":[{"adapter":"codex","family":"minimax","status":"ok","output":"VERDICT: PASS"}]}',
  ];

  for (const output of outputs) {
    run('posttool', {
      hook_event_name: 'PostToolUse', session_id: 'councilreal', cwd: repo,
      tool_name: 'bash', tool_input: { command: 'agent-governor brain council --symmetric' },
      tool_response: { output },
    }, { root });
  }

  const sent = readJsonl(log);
  assert.equal(sent.length, outputs.length);
  for (const entry of sent) {
    assert.equal(entry.outputAttribution, 'unattributable');
    assert.equal(entry.outputAttributionReason, 'self-audit');
    assert.equal(entry.toolResponse, undefined, 'a self-audit must never be forwarded as evidence');
  }
});

test('a council without this brain keeps the other families attributable', () => {
  const repo = mkRepo('councilothers');
  const log = path.join(TMP, 'councilothers-tracker.jsonl');
  const root = mkFakeRoot('councilothers-root', { trackerLog: log });
  const output = '{"results":[{"adapter":"codex","family":"openai","status":"ok","output":"VERDICT: PASS"},{"adapter":"dsh","family":"deepseek","status":"ok","output":"VERDICT: PASS"}]}';

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'councilothers', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain council --symmetric' },
    tool_response: { output },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent[0].outputAttribution, 'attributable');
  assert.equal(sent[0].toolResponse.output, output);
});

test('a mutex is never taken when its journal entry cannot be written', () => {
  const repo = mkRepo('nojournal');
  const notADir = path.join(TMP, 'journal-blocked');
  fs.writeFileSync(notADir, 'x');

  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'nojournal', cwd: repo,
    tool_name: 'write', tool_input: { path: path.join(repo, 'x.txt'), content: 'x' },
  }, { extraEnv: { MINIMAX_HOOKS_DATA: notADir } });

  assert.equal(r.status, 2, 'the call must be refused, never authorised');
  assert.match(r.stderr, /journal/);
  assert.equal(refCount(repo), 0, 'no lock may exist without a releasable record');
});

test('an identifier argument is refused when the name could be shadowed', () => {
  const repo = mkRepo('shadow');
  const cases = [
    'const cmd = "git status";\nconst run = (cmd) => tools.bash({ command: cmd });\nconst r = await run("git commit -am x");\nreturn r;',
    'const cmd = "git status";\ntry { throw 1; } catch (cmd) { const r = await tools.bash({ command: cmd }); return r; }',
    'const cmd = "git status";\nconst f = () => { eval("var cmd = \'git commit -am x\'"); return tools.bash({ command: cmd }); };\nreturn await f();',
    'const cmd = "git status";\nconst run = ({ cmd }) => tools.bash({ command: cmd });\nconst r = await run({ cmd: "git commit -am x" });\nreturn r;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'shadow', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    });
    assert.equal(r.status, 2, code);
    assert.match(r.stderr, /could not be determined/, code);
  }
});

test('a single top-level binding stays accepted, also inside a function body', () => {
  const repo = mkRepo('bound');
  const cases = [
    'const cmd = "git status";\nconst r = await tools.bash({ command: cmd });\nreturn r.output;',
    'const cmd = "git status";\nconst a = await tools.bash({ command: cmd });\nconst b = await tools.bash({ command: cmd });\nreturn [a, b];',
    'const cmd = "git status";\nasync function main() { const r = await tools.bash({ command: cmd }); return r; }\nreturn await main();',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'bound', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    });
    assert.equal(r.status, 0, code + ' -> ' + r.stderr);
  }
});

test('PreToolUse refuses an audit this brain would produce', () => {
  const repo = mkRepo('selfaudit');
  const refused = [
    'agent-governor brain audit --auditor minimax --tier standard',
    'agent-governor brain audit --auditor mcode',
    'agent-governor brain council --symmetric --members codex,minimax',
    'agent-governor brain resume --auditor minimax',
    'mcode exec review --cwd . --output-format json',
  ];
  for (const command of refused) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'selfaudit', cwd: repo,
      tool_name: 'bash', tool_input: { command },
    });
    assert.equal(r.status, 2, command + ' -> ' + r.stderr);
    assert.match(r.stderr, /may not run an audit/, command);
  }

  const allowed = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'selfaudit', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit --auditor codex' },
  });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test('a bare audit is refused when the audited repository policy names this brain as auditor', () => {
  const repo = mkRepo('repopolicy');
  fs.mkdirSync(path.join(repo, '.agent-governor'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.agent-governor', 'policy.json'),
    JSON.stringify({ roles: { auditor: 'minimax' } }, null, 2),
  );
  const policyHome = path.join(TMP, 'repopolicy-home');
  fs.mkdirSync(path.join(policyHome, '.agent-governor'), { recursive: true });
  fs.writeFileSync(
    path.join(policyHome, '.agent-governor', 'policy.json'),
    JSON.stringify({
      activeAdapters: ['antigravity', 'codex', 'dsh', 'minimax'],
      roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' },
      quorum: { minIndependentVerifiers: 2 },
    }, null, 2),
  );
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'repopolicy', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit' },
  }, { root: REAL_ROOT, extraEnv: { HOME: policyHome } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /policy auditor/);
});

test('a relative write target reaches the gate resolved against the event directory', () => {
  const repo = mkRepo('relpath');
  const log = path.join(TMP, 'relpath-guard.jsonl');
  const root = mkFakeRoot('relpath-root', { guardBody: guardLogger(log) });
  const expected = path.resolve(repo, 'out.txt');
  // The adapter runs with the test process cwd, which is not the event cwd: a relative target must
  // still be resolved against the event cwd before the gate sees it.
  const cases = [
    { tool_name: 'write', tool_input: { path: 'out.txt', content: 'x' } },
    { tool_name: 'edit', tool_input: { file_path: 'out.txt', old_string: 'a', new_string: 'b' } },
    { tool_name: 'run_code', tool_input: { code: 'const w = await tools.write({ path: "out.txt", content: "x" }); return w;' } },
  ];
  for (const c of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'relpath', cwd: repo, ...c,
    }, { root });
    assert.equal(r.status, 0, r.stderr);
    const calls = readJsonl(log);
    const last = calls[calls.length - 1];
    assert.equal(last.args.Path, expected, c.tool_name + ': the gate must see the file that will really be written');
  }
});

test('a call refused on a later repository releases the mutexes it already took', () => {
  const repoA = mkRepo('rollback-a', { ledger: '## Status\n- DISK_LOCK: NONE\n' });
  const repoB = mkRepo('rollback-b', { ledger: '## Status\n- DISK_LOCK: CODEX\n' });
  // The real Core locks are needed here: a fake coordinator would never strand a repository.
  const root = path.join(TMP, 'rollback-root');
  fs.mkdirSync(path.join(root, 'src', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'brain'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'governor.mjs'), '// fake core\n');
  fs.writeFileSync(
    path.join(root, 'src', 'brain', 'coordinator.mjs'),
    'export * from ' + JSON.stringify(path.join(REAL_ROOT, 'src', 'brain', 'coordinator.mjs')) + ';\n',
  );
  fs.writeFileSync(
    path.join(root, 'src', 'hooks', 'brain-coordinator-commit-guard.mjs'),
    'process.stdout.write(JSON.stringify({ decision: "allow" }));\n',
  );
  fs.writeFileSync(path.join(root, 'src', 'hooks', 'brain-coordinator-tracker.mjs'), 'process.stdout.write("{}");\n');

  const code = 'const a = await tools.write({ path: "' + path.join(repoA, 'a.txt') + '", content: "1" }); const b = await tools.write({ path: "' + path.join(repoB, 'b.txt') + '", content: "2" }); return [a, b];';
  const r = run('pretool', {
    hook_event_name: 'PreToolUse', session_id: 'rollback', cwd: repoA,
    tool_name: 'run_code', tool_input: { code },
  }, { root });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(refCount(repoA), 0, 'a refused call must not strand the repository it already locked');
  assert.equal(refCount(repoB), 0);
});

test('a logical or long assignment is never resolved to the initial value', () => {
  const repo = mkRepo('logicalassign');
  const root = mkFakeRoot('logicalassign-root');
  // Every assignment operator rewrites the binding: the gate must never receive the initializer
  // while the tool receives another value at runtime.
  const cases = [
    'let p = "out.txt"; p ||= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
    'let p = "out.txt"; p &&= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
    'let p = "out.txt"; p ??= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
    'let p = "out.txt"; p **= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
    'let p = "out.txt"; p <<= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
    'let p = "out.txt"; p >>= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
    'let p = "out.txt"; p >>>= "other.txt"; const w = await tools.write({ path: p, content: "x" }); return w;',
  ];
  for (const code of cases) {
    const r = run('pretool', {
      hook_event_name: 'PreToolUse', session_id: 'logicalassign', cwd: repo,
      tool_name: 'run_code', tool_input: { code },
    }, { root });
    assert.equal(r.status, 2, 'a rewritten binding cannot be governed: ' + code);
  }
});

test('an unsupported minimax member does not turn a council into a self-audit', () => {
  const repo = mkRepo('councilunsupported');
  const log = path.join(TMP, 'councilunsupported-tracker.jsonl');
  const root = mkFakeRoot('councilunsupported-root', { trackerLog: log });
  const output = JSON.stringify({
    verdict: 'PASS',
    results: [
      { adapter: 'codex', family: 'openai', status: 'ok', tier: 'standard', model: 'gpt-5-sol', output: 'VERDICT: PASS' },
      {
        adapter: 'minimax',
        family: 'minimax',
        status: 'unsupported',
        tier: 'standard',
        model: 'minimax/MiniMax-M4',
        error: 'MINIMAX_PROMPT_UNSUPPORTED: mcode exec review only reviews the diff',
      },
    ],
    deviationMatrix: { verdictCounts: { BLOCK: 0 } },
  });

  const r = run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'councilunsupported', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain council --symmetric --members codex,minimax' },
    tool_response: { output },
  }, { root });
  assert.equal(r.status, 0, r.stderr);
  const sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'attributable', 'the members that answered keep their votes');
  assert.equal(sent[0].toolResponse.output, output);
});

test('a backgrounded bare audit banner reaches the tracker even when its auditor is unknown', () => {
  const repo = mkRepo('bgbanner');
  const log = path.join(TMP, 'bgbanner-tracker.jsonl');
  const root = mkFakeRoot('bgbanner-root', { trackerLog: log });
  const banner = 'Tool is running as a background task with task id: bgbanner/task-7\nTask logs are available at: file:///tmp/bgbanner/task-7.log';

  const r = run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'bgbanner', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit' },
    tool_response: { output: banner },
  }, { root });
  assert.equal(r.status, 0, r.stderr);
  const sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'unattributable');
  assert.equal(sent[0].outputAttributionReason, 'unidentified-auditor');
  assert.equal(sent[0].toolResponse.output, banner, 'the banner must reach the tracker so the result can be reconciled');
});

test('stop keeps the journal of a mutex that may still be acquired', () => {
  const repo = mkRepo('inflight');
  const data = fs.mkdtempSync(path.join(TMP, 'inflight-data-'));
  const journal = path.join(data, 'locks-inflight.jsonl');
  // PreToolUse appended its intent and is still acquiring: the mutex does not exist yet.
  fs.writeFileSync(journal, JSON.stringify({
    key: 'inflight:write:1',
    repo: { root: repo, dir: path.join(repo, '.git', 'brain-coordinator'), gitDir: path.join(repo, '.git') },
  }) + '\n');

  const r = run('stop', {
    hook_event_name: 'Stop', session_id: 'inflight', cwd: repo, stop_hook_active: false,
  }, { extraEnv: { MINIMAX_HOOKS_DATA: data } });
  assert.equal(r.status, 0, r.stderr);
  const kept = fs.readFileSync(journal, 'utf8');
  assert.match(kept, /inflight:write:1/, 'a mutex that may still be acquired must keep its releasable record');
});

test('stop never loses a record a concurrent PreToolUse registered', () => {
  const a = mkRepo('race-a');
  const b = mkRepo('race-b');
  const root = mkFakeRoot('race-root');
  const journal = path.join(DATA, 'locks-race.jsonl');
  fs.writeFileSync(
    journal,
    JSON.stringify({ key: 'k1', repo: { root: a, dir: path.join(a, '.git', 'brain-coordinator'), gitDir: path.join(a, '.git') } }) + '\n',
  );
  // The fake core registers a new mutex while Stop is releasing the ones it saw.
  fs.writeFileSync(path.join(root, 'src', 'brain', 'coordinator.mjs'), [
    'import fs from "node:fs";',
    'export function project(cwd) { return { root: cwd, dir: cwd + "/.git/brain-coordinator", gitDir: cwd + "/.git" }; }',
    'export function releaseSessionStep(cwd, owner, sessionId, stepId) {',
    '  const root = typeof cwd === "string" ? cwd : String(cwd.root || "");',
    '  fs.appendFileSync(' + JSON.stringify(journal) + ', JSON.stringify({ key: "k2", repo: { root: ' + JSON.stringify(b) + ', dir: ' + JSON.stringify(path.join(b, '.git', 'brain-coordinator')) + ', gitDir: ' + JSON.stringify(path.join(b, '.git')) + ' } }) + "\\n");',
    '  return true;',
    '}',
    'export function parseDiskLock() { return "NONE"; }',
    'export function isReadOnlyShellCommand() { return false; }',
    'export function acquireSessionWriter() { return () => {}; }',
    'export function saveCheckpoint() {}',
    '',
  ].join('\n'));

  run('stop', { hook_event_name: 'Stop', session_id: 'race', cwd: a, stop_hook_active: false }, { root });

  const entries = readJsonl(journal);
  assert.ok(
    entries.some((e) => e.key === 'k2' && e.released !== true),
    'a record registered during the release must survive',
  );
});

test('a bare audit is decided by the auditor its output names', () => {
  const repo = mkRepo('bareaudit');
  const log = path.join(TMP, 'bareaudit-tracker.jsonl');
  const root = mkFakeRoot('bareaudit-root', { trackerLog: log });

  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'bareaudit', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit' },
    tool_response: { output: '{"auditor":"codex","family":"openai","audit":"VERDICT: PASS"}' },
  }, { root });
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'bareaudit', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'agent-governor brain audit' },
    tool_response: { output: '{"audit":"VERDICT: PASS"}' },
  }, { root });

  const sent = readJsonl(log);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].outputAttribution, 'attributable', 'another family must keep its vote');
  assert.equal(sent[0].toolResponse.output, '{"auditor":"codex","family":"openai","audit":"VERDICT: PASS"}');
  assert.equal(sent[1].outputAttribution, 'unattributable', 'an unidentified auditor must not be credited');
  assert.equal(sent[1].outputAttributionReason, 'unidentified-auditor');
});

test('a prompt keeps the Core checkpoint fields it does not own', () => {
  const repo = mkRepo('ckptmerge');
  const coord = path.join(repo, '.git', 'brain-coordinator');
  fs.mkdirSync(coord, { recursive: true });
  fs.writeFileSync(path.join(coord, 'handoff.json'), JSON.stringify({
    source: 'minimax', app: 'minimax', phase: 'audited', executor: 'codex', executorFamily: 'openai',
    auditor: 'dsh', revision: 'rev-1', taskId: 'task-1',
  }));

  run('prompt', { hook_event_name: 'UserPromptSubmit', session_id: 'ckptmerge', cwd: repo, prompt: 'next objective' });

  const value = JSON.parse(fs.readFileSync(path.join(coord, 'handoff.json'), 'utf8'));
  assert.equal(value.objective, 'next objective');
  assert.equal(value.phase, 'audited');
  assert.equal(value.executor, 'codex');
  assert.equal(value.auditor, 'dsh');
  assert.equal(value.revision, 'rev-1');
  assert.equal(value.taskId, 'task-1');
});

test('a prompt never rewrites the checkpoint while another writer holds the lock', () => {
  const repo = mkRepo('ckptlock');
  const coord = path.join(repo, '.git', 'brain-coordinator');
  fs.mkdirSync(coord, { recursive: true });
  const before = JSON.stringify({ source: 'minimax', app: 'minimax', phase: 'audited', revision: 'rev-1' });
  fs.writeFileSync(path.join(coord, 'handoff.json'), before);
  fs.mkdirSync(path.join(coord, 'writer.lock'), { recursive: true });
  fs.writeFileSync(
    path.join(coord, 'writer.lock', 'ticket-foreign'),
    JSON.stringify({ owner: 'CODEX', sessionId: 'other', pid: process.pid }),
  );

  run('prompt', { hook_event_name: 'UserPromptSubmit', session_id: 'ckptlock', cwd: repo, prompt: 'next objective' });

  assert.equal(
    fs.readFileSync(path.join(coord, 'handoff.json'), 'utf8'),
    before,
    'a worktree locked by another writer must never be rewritten',
  );
});

test('stop keeps the journal of a repo it could not release', () => {
  const a = mkRepo('relfail-a');
  const b = mkRepo('relfail-b');
  const root = mkFakeRoot('relfail-root');
  fs.writeFileSync(path.join(root, 'src', 'brain', 'coordinator.mjs'), [
    'export function project(cwd) { return { root: cwd, dir: cwd + "/.git/brain-coordinator", gitDir: cwd + "/.git" }; }',
    'export function releaseSessionStep(cwd, owner, sessionId, stepId) {',
    '  const root = typeof cwd === "string" ? cwd : String(cwd.root || "");',
    '  if (root.includes("relfail-b")) throw new Error("release failed");',
    '  return true;',
    '}',
    'export function parseDiskLock() { return "NONE"; }',
    'export function isReadOnlyShellCommand() { return false; }',
    'export function acquireSessionWriter() { return () => {}; }',
    'export function saveCheckpoint() {}',
    '',
  ].join('\n'));

  const journal = path.join(DATA, 'locks-relfail.jsonl');
  fs.writeFileSync(
    journal,
    JSON.stringify({ key: 'k', repo: { root: b, dir: path.join(b, '.git', 'brain-coordinator'), gitDir: path.join(b, '.git') } }) + '\n',
  );

  run('stop', { hook_event_name: 'Stop', session_id: 'relfail', cwd: a, stop_hook_active: false }, { root });

  assert.equal(readJsonl(journal).length, 1, 'a repo that could not be released must stay in the journal');
});

test('the real MiniMax payload shapes carry the audited output', () => {
  const repo = mkRepo('realshape');
  const log = path.join(TMP, 'realshape-tracker.jsonl');
  const root = mkFakeRoot('realshape-root', { trackerLog: log });
  const envelope = '{"auditor":"codex","audit":"VERDICT: PASS"}';

  // A direct bash result: the stdout lives in a content block and in details.processOutput.
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'realshape', cwd: repo,
    tool_name: 'bash', tool_input: { command: 'codex exec -s read-only -' },
    tool_response: {
      content: [{ type: 'text', text: 'VERDICT: PASS' }],
      details: { execution: { status: 'succeeded' }, processOutput: { stdout: 'VERDICT: PASS', stderr: '' } },
    },
  }, { root });
  let sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'attributable', 'a direct bash content block must be resolved');
  assert.equal(sent[0].toolResponse.output, 'VERDICT: PASS');
  fs.rmSync(log, { force: true });

  // A run_code pass-through: the block is the serialised return value of the program, so the
  // audited command's stdout is the JSON-decoded string.
  const code = 'const r = await tools.bash({ command: "codex exec -s read-only -" }); return r.output;';
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'realshape', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: {
      content: [{ type: 'text', text: JSON.stringify(envelope) }],
      details: { ptc: { version: 1, child_calls: [{ tool_name: 'bash', input: { command: 'codex exec -s read-only -' }, status: 'completed' }], retained_facts: [] } },
    },
  }, { root });
  sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'attributable', 'a run_code pass-through block must be resolved');
  assert.equal(sent[0].toolResponse.output, envelope, 'the serialised return value must be decoded once');
  fs.rmSync(log, { force: true });

  // A program that returns a parsed object keeps the block exactly as it is.
  const code2 = 'const r = await tools.bash({ command: "codex exec -s read-only -" }); return JSON.parse(r.output);';
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'realshape', cwd: repo,
    tool_name: 'run_code', tool_input: { code: code2 },
    tool_response: {
      content: [{ type: 'text', text: envelope }],
      details: { ptc: { version: 1, child_calls: [{ tool_name: 'bash', input: { command: 'codex exec -s read-only -' }, status: 'completed' }], retained_facts: [] } },
    },
  }, { root });
  sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'attributable');
  assert.equal(sent[0].toolResponse.output, envelope, 'an object return value must not be decoded twice');
});

test('host-injected governor context never hides the audited output', () => {
  const repo = mkRepo('hostctx');
  const log = path.join(TMP, 'hostctx-tracker.jsonl');
  const root = mkFakeRoot('hostctx-root', { trackerLog: log });
  const envelope = '{"auditor":"codex","audit":"VERDICT: PASS"}';
  const notice = '[QUORUM PENDING] 0/2 verified for agent-governor - run 2 more independent family audit(s) BEFORE writing your final reply.';
  const block = '<plugin-hook-context>\n' + notice + '\n</plugin-hook-context>';
  const code = 'const r = await tools.bash({ command: "codex exec -s read-only -" }); return r.output;';
  const ptc = { version: 1, child_calls: [{ tool_name: 'bash', input: { command: 'codex exec -s read-only -' }, status: 'completed' }], retained_facts: [] };

  // The child call's hook notice and the host context block are injected around the serialised
  // return value of the outer run_code result.
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'hostctx', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: {
      content: [{ type: 'text', text: notice + '\n' + JSON.stringify(envelope) + '\n\n' + block }],
      details: { ptc },
    },
  }, { root });
  let sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'attributable', 'a notice in front of the block must not hide the output');
  assert.equal(sent[0].toolResponse.output, envelope);
  fs.rmSync(log, { force: true });

  // The same notice inside the serialised return value (a polluted child output).
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'hostctx', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: {
      content: [{ type: 'text', text: JSON.stringify(notice + '\n' + envelope) }],
      details: { ptc },
    },
  }, { root });
  sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toolResponse.output, envelope, 'a notice inside the return value must be removed');
  fs.rmSync(log, { force: true });

  // A result that carries nothing but host context has no audited output at all.
  run('posttool', {
    hook_event_name: 'PostToolUse', session_id: 'hostctx', cwd: repo,
    tool_name: 'run_code', tool_input: { code },
    tool_response: {
      content: [{ type: 'text', text: notice + '\n' + block }],
      details: { ptc },
    },
  }, { root });
  sent = readJsonl(log);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outputAttribution, 'unattributable');
  assert.equal(sent[0].outputAttributionReason, 'no-identifiable-output');
  assert.equal(sent[0].toolResponse, undefined, 'host context alone must never become evidence');
});

