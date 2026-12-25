#!/usr/bin/env node
// Class-level regression tests for the MiniMax Code hook adapter scanner (round 3).
// Run: node --test test/minimax-dispatch-class.test.mjs
//
// The adapter is exercised as a real subprocess. The fake governor root logs exactly what the
// adapter sends to the commit guard, so a swallowed call is observable as an empty log.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER = [
  process.env.MINIMAX_ADAPTER_PATH,
  path.join(HERE, '..', 'src', 'hooks', 'minimax-dispatch.mjs'),
].find((p) => p && fs.existsSync(p));
if (!ADAPTER) throw new Error('adapter not found');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-class-'));
const HOME = path.join(TMP, 'home');
const DATA = path.join(TMP, 'hookdata');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

const BT = String.fromCharCode(96);
const DL = String.fromCharCode(36);

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

function mkRepo(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '.');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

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

function mkFakeRoot(name, guardLog) {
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
    loggingBody(guardLog, 'p.toolCall'),
  );
  fs.writeFileSync(path.join(root, 'src', 'hooks', 'brain-coordinator-tracker.mjs'), 'process.stdout.write("{}");\n');
  return root;
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function resetLog(p) {
  if (fs.existsSync(p)) fs.rmSync(p);
}

function run(mode, payload, root) {
  const res = spawnSync(process.execPath, [ADAPTER, mode], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, HOME, AGENT_GOVERNOR_ROOT: root, MINIMAX_HOOKS_DATA: DATA, MINIMAX_STRICT_NO_PTC: '0' },
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function pretool(root, repo, toolName, toolInput, session) {
  return run('pretool', {
    hook_event_name: 'PreToolUse', session_id: session, cwd: repo,
    tool_name: toolName, tool_input: toolInput,
  }, root);
}

test('F01: a regex literal after a statement-head paren is never read as a tool call', () => {
  const repo = mkRepo('f01');
  const log = path.join(TMP, 'f01-guard.jsonl');
  const root = mkFakeRoot('f01-root', log);
  const cases = [
    'if (true) /tools.bash/.test("x");',
    'while (false) /tools.write/.test("x");',
    'for (let i = 0; i < 1; i++) /tools.edit/.test("x");',
  ];
  for (const code of cases) {
    const r = pretool(root, repo, 'run_code', { code }, 'f01');
    assert.equal(r.status, 0, code + ' must be allowed: ' + r.stderr);
    assert.equal(readJsonl(log).length, 0, code + ' must not reach the gate');
    resetLog(log);
  }
});

test('F02: a comment before or after the literal does not break a single-literal binding', () => {
  const repo = mkRepo('f02');
  const log = path.join(TMP, 'f02-guard.jsonl');
  const root = mkFakeRoot('f02-root', log);
  const cases = [
    'const cmd = /* status command */ "git status"; const r = await tools.bash({ command: cmd }); return r;',
    'const cmd = // status\n "git status"; const r = await tools.bash({ command: cmd }); return r;',
    'const cmd = "git status" /* trailing */; const r = await tools.bash({ command: cmd }); return r;',
    'const cmd = /* a */ "git status" /* b */; const r = await tools.bash({ command: cmd }); return r;',
  ];
  for (const code of cases) {
    const r = pretool(root, repo, 'run_code', { code }, 'f02');
    assert.equal(r.status, 0, code + ' must be allowed: ' + r.stderr);
    const calls = readJsonl(log);
    assert.ok(
      calls.some((c) => c.name === 'run_command' && c.args.CommandLine === 'git status'),
      code + ' must reach the gate as git status, got ' + JSON.stringify(calls),
    );
    resetLog(log);
  }
});

test('F03: a separator inside a quoted argument is not a directory change', () => {
  const repo = mkRepo('f03');
  const log = path.join(TMP, 'f03-guard.jsonl');
  const root = mkFakeRoot('f03-root', log);
  const cases = [
    'printf "%s\\n" "example; cd /tmp"',
    "printf '%s\\n' 'example; cd /tmp'",
    'echo "a && cd /tmp"',
    'echo "a | cd /tmp"',
  ];
  for (const command of cases) {
    const r = pretool(root, repo, 'bash', { command }, 'f03');
    assert.equal(r.status, 0, command + ' must be allowed: ' + r.stderr);
    resetLog(log);
  }
});

test('F-1: a mutating call after a literal is never swallowed', () => {
  const repo = mkRepo('f1');
  const log = path.join(TMP, 'f1-guard.jsonl');
  const root = mkFakeRoot('f1-root', log);
  const call = 'tools.bash({ command: "git commit -m x" })';
  const cases = [
    'const x = "a" / ' + call + ' / 2; return x;',
    "const x = 'a' / " + call + ' / 2; return x;',
    'const x = ' + BT + 'a' + BT + ' / ' + call + ' / 2; return x;',
    'const x = { a: 1 } / ' + call + ' / 2; return x;',
    'const t = ' + BT + 'a' + DL + '{1}b' + BT + '; const x = t / ' + call + ' / 2; return x;',
  ];
  for (const code of cases) {
    const r = pretool(root, repo, 'run_code', { code }, 'f1');
    const reached = readJsonl(log).some((c) => c.name === 'run_command' && /git commit -m x/.test(String(c.args.CommandLine)));
    assert.ok(r.status === 2 || reached, 'silently allowed: ' + code + ' status=' + r.status + ' stderr=' + r.stderr);
    resetLog(log);
  }
});

test('F1-mistral: a for-of rebinding and a valueless declaration are never resolved', () => {
  const repo = mkRepo('f1m');
  const log = path.join(TMP, 'f1m-guard.jsonl');
  const root = mkFakeRoot('f1m-root', log);
  const cases = [
    'let cmd; "git status"; for (cmd of ["git commit -am pwned"]) { const r = await tools.bash({ command: cmd }); return r.output; }',
    'let cmd; "git status"; const r = await tools.bash({ command: cmd }); return r;',
    'const cmd = "git status"; for (cmd of ["git commit -am pwned"]) { const r = await tools.bash({ command: cmd }); return r.output; }',
    'for (const cmd of ["git commit -am pwned"]) { const r = await tools.bash({ command: cmd }); return r.output; }',
    'const cmd = "git status"; for (cmd in { a: 1 }) { const r = await tools.bash({ command: cmd }); return r.output; }',
  ];
  for (const code of cases) {
    const r = pretool(root, repo, 'run_code', { code }, 'f1m');
    const smuggled = readJsonl(log).some((c) => c.name === 'run_command' && /git status/.test(String(c.args.CommandLine)));
    assert.equal(r.status, 2, 'must be refused: ' + code + ' status=' + r.status + ' stderr=' + r.stderr);
    assert.ok(!smuggled, 'the gate must never receive the unrelated literal: ' + code);
    resetLog(log);
  }
});

test('a mutating call inside a regex literal is refused', () => {
  const repo = mkRepo('rx');
  const log = path.join(TMP, 'rx-guard.jsonl');
  const root = mkFakeRoot('rx-root', log);
  const cases = [
    'if (true) /tools.bash({ command: "git commit -m x" })/.test("y");',
    'const re = /tools.write({ path: "a.txt" })/; return re;',
  ];
  for (const code of cases) {
    const r = pretool(root, repo, 'run_code', { code }, 'rx');
    assert.equal(r.status, 2, code + ' must be refused: ' + r.stderr);
    assert.equal(readJsonl(log).length, 0, 'nothing may reach the gate');
    resetLog(log);
  }
});

test('control: a call inside a string literal stays invisible', () => {
  const repo = mkRepo('ctl');
  const log = path.join(TMP, 'ctl-guard.jsonl');
  const root = mkFakeRoot('ctl-root', log);
  const inner = 'const r = await tools.bash({ command: "git commit -m sneaky" });';
  const code = 'const src = ' + JSON.stringify(inner) + '; return src;';
  const r = pretool(root, repo, 'run_code', { code }, 'ctl');
  assert.equal(r.status, 0, 'a literal mention must be allowed: ' + r.stderr);
  assert.equal(readJsonl(log).length, 0, 'a literal mention must never reach the gate');
});

test('class oracle: a mutating call in executable text is never silently allowed', () => {
  const repo = mkRepo('oracle');
  const log = path.join(TMP, 'oracle-guard.jsonl');
  const root = mkFakeRoot('oracle-root', log);
  const heads = [
    '',
    'const x = "a" / ',
    "const x = 'a' / ",
    'const x = { a: 1 } / ',
    'const x = (1 + 2) / ',
    'let y; "b"; const z = y / ',
    'if (true) ',
    'while (false) ',
    'const t = ' + BT + 'a' + BT + ' / ',
    'const u = ' + BT + 'a' + DL + '{1}b' + BT + ' / ',
  ];
  const calls = [
    'tools.bash({ command: "git commit -m x" })',
    'tools.write({ path: "a.txt", content: "x" })',
    'tools.edit({ file_path: "a.txt", old_string: "a", new_string: "b" })',
  ];
  const tails = [' / 2; return x;', '; return x;', ' / 2;'];
  let checked = 0;
  for (const head of heads) {
    for (const call of calls) {
      for (const tail of tails) {
        const code = head + call + tail;
        const r = pretool(root, repo, 'run_code', { code }, 'oracle');
        const reached = readJsonl(log).length > 0;
        assert.ok(r.status === 2 || reached, 'silently allowed: ' + code + ' status=' + r.status + ' stderr=' + r.stderr);
        checked += 1;
        resetLog(log);
      }
    }
  }
  assert.ok(checked >= 80, 'the oracle must cover the shape space, covered ' + checked);
});

test('F-comment-paren: a comment between a control keyword and its paren keeps the regex a regex', () => {
  const repo = mkRepo('fcp');
  const log = path.join(TMP, 'fcp-guard.jsonl');
  const root = mkFakeRoot('fcp-root', log);
  const cases = [
    'if /* note */ (true) /tools.bash/.test("x");',
    'while /* note */ (false) /tools.write/.test("x");',
    'for /* note */ (;;) /tools.edit/.test("x");',
    'if // note\n (true) /tools.bash/.test("x");',
  ];
  for (const code of cases) {
    const r = pretool(root, repo, 'run_code', { code }, 'fcp');
    assert.equal(r.status, 0, code + ' must be allowed: ' + r.stderr);
    assert.equal(readJsonl(log).length, 0, code + ' must not reach the gate');
    resetLog(log);
  }
});

test('F-asi: a declarator closed by a line break is still exactly one literal', () => {
  const repo = mkRepo('fasi');
  const log = path.join(TMP, 'fasi-guard.jsonl');
  const root = mkFakeRoot('fasi-root', log);
  const ok = 'const cmd = "git status"\nconst r = await tools.bash({ command: cmd }); return r;';
  const r = pretool(root, repo, 'run_code', { code: ok }, 'fasi');
  assert.equal(r.status, 0, 'a line break closes the declarator: ' + r.stderr);
  const calls = readJsonl(log);
  assert.ok(
    calls.some((c) => c.name === 'run_command' && c.args.CommandLine === 'git status'),
    'the gate must see git status, got ' + JSON.stringify(calls),
  );
  resetLog(log);

  const continued = [
    'const cmd = "git status"\n+ "x"; const r = await tools.bash({ command: cmd }); return r;',
    'const cmd = "git status"\n.in(1); const r = await tools.bash({ command: cmd }); return r;',
    'const cmd = "git status"\nin {}; const r = await tools.bash({ command: cmd }); return r;',
  ];
  for (const code of continued) {
    const res = pretool(root, repo, 'run_code', { code }, 'fasi');
    assert.equal(res.status, 2, 'a continued expression is not one literal: ' + code);
    assert.equal(readJsonl(log).length, 0, code + ' must not reach the gate');
    resetLog(log);
  }
});

test('F-trailing-comment: a program that ends in a line comment is complete', () => {
  const repo = mkRepo('ftc');
  const log = path.join(TMP, 'ftc-guard.jsonl');
  const root = mkFakeRoot('ftc-root', log);
  const code = 'const r = await tools.bash({ command: "git status" }); // done';
  const r = pretool(root, repo, 'run_code', { code }, 'ftc');
  assert.equal(r.status, 0, 'a trailing comment must not be read as unterminated: ' + r.stderr);
  assert.ok(readJsonl(log).some((c) => c.name === 'run_command' && c.args.CommandLine === 'git status'));
  resetLog(log);
});

test('F-namespace-suffix: an identifier that merely ends in tools is not the tools namespace', () => {
  const repo = mkRepo('fns');
  const log = path.join(TMP, 'fns-guard.jsonl');
  const root = mkFakeRoot('fns-root', log);
  const code = 'const mytools = { write(value) { return value; } }; return mytools.write({ path: 42 });';
  const r = pretool(root, repo, 'run_code', { code }, 'fns');
  assert.equal(r.status, 0, 'a local object is not the tools namespace: ' + r.stderr);
  assert.equal(readJsonl(log).length, 0, 'nothing may reach the gate');
  resetLog(log);
});

test('F-background: a backgrounded list cannot hide the directory of what follows', () => {
  const repo = mkRepo('fbg');
  const log = path.join(TMP, 'fbg-guard.jsonl');
  const root = mkFakeRoot('fbg-root', log);
  const cases = [
    'cd /tmp && git status & git commit -m x',
    'git status & git commit -m x',
    'cd /tmp && git status &git commit -m x',
  ];
  for (const command of cases) {
    const r = pretool(root, repo, 'bash', { command }, 'fbg');
    assert.equal(r.status, 2, command + ' must be refused: ' + r.stderr);
    assert.equal(readJsonl(log).length, 0, command + ' must not reach the gate');
    resetLog(log);
  }
  const redirect = pretool(root, repo, 'bash', { command: 'git status 2>&1' }, 'fbg');
  assert.equal(redirect.status, 0, 'a redirection is not a background operator: ' + redirect.stderr);
  resetLog(log);
});
