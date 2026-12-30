import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI = path.join(REPO_ROOT, 'src', 'cli.mjs');

test('AL1: brain audit holds writer.lock during the LLM call and releases it afterwards', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-al1-home-'));
  const gov = path.join(home, '.agent-governor');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-al1-state-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-al1-repo-'));
  const marker = path.join(home, 'lock-during-audit.txt');
  try {
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.mkdirSync(gov, { recursive: true });
    const { defaultPolicy } = await import('../src/brain/policy.mjs');
    const policy = defaultPolicy();
    policy.roles = { ...(policy.roles || {}), executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' };
    fs.writeFileSync(path.join(gov, 'policy.json'), JSON.stringify(policy, null, 2));
    fs.writeFileSync(
      path.join(home, '.local', 'bin', 'codex'),
      [
        '#!' + process.execPath,
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const repo = process.env.TEST_AUDIT_REPO;',
        'const lock = path.join(repo, ".git", "brain-coordinator", "writer.lock");',
        'fs.writeFileSync(process.env.TEST_AUDIT_MARKER, fs.existsSync(lock) ? "locked" : "unlocked");',
        'process.stdout.write("VERDICT: PASS\\n");',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello changed\n');
    const env = {
      ...process.env,
      HOME: home,
      AGENT_GOVERNOR_HOME: gov,
      AGENT_GOVERNOR_STATE_DIR: stateDir,
      TEST_AUDIT_REPO: repo,
      TEST_AUDIT_MARKER: marker,
    };
    for (const key of ['BRAIN_WRITER_TOKEN', 'TRASUNTO_WRITER_TOKEN', 'BRAIN_AUDITOR_DEPTH', 'DUAL_BRAIN_ORIGIN', 'MCODE_APP_SCHEME', '__CFBundleIdentifier', 'BRAIN_CALLER_FAMILY']) {
      delete env[key];
    }
    const res = spawnSync(
      process.execPath,
      [CLI, 'brain', 'audit', '--repo', repo, '--auditor', 'codex', '--tier', 'standard'],
      { env, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /"verdict": "PASS"/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'locked', 'the audit must hold writer.lock while the auditor runs');
    assert.equal(
      fs.existsSync(path.join(repo, '.git', 'brain-coordinator', 'writer.lock')),
      false,
      'the audit execution lock must be released after the audit',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AL2: SIGTERM during an audit releases the AUDIT execution lock', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-al2-home-'));
  const gov = path.join(home, '.agent-governor');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-al2-state-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-al2-repo-'));
  const marker = path.join(home, 'lock-during-audit.txt');
  const pidFile = path.join(home, 'auditor-pid.txt');
  try {
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.mkdirSync(gov, { recursive: true });
    const { defaultPolicy } = await import('../src/brain/policy.mjs');
    const policy = defaultPolicy();
    policy.roles = { ...(policy.roles || {}), executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' };
    fs.writeFileSync(path.join(gov, 'policy.json'), JSON.stringify(policy, null, 2));
    fs.writeFileSync(
      path.join(home, '.local', 'bin', 'codex'),
      [
        '#!' + process.execPath,
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const lock = path.join(process.env.TEST_AUDIT_REPO, ".git", "brain-coordinator", "writer.lock");',
        'fs.writeFileSync(process.env.TEST_AUDIT_PID_FILE, String(process.pid));',
        'fs.writeFileSync(process.env.TEST_AUDIT_MARKER, fs.existsSync(lock) ? "locked" : "unlocked");',
        'setTimeout(() => {}, 10000);',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello changed\n');
    const env = {
      ...process.env,
      HOME: home,
      AGENT_GOVERNOR_HOME: gov,
      AGENT_GOVERNOR_STATE_DIR: stateDir,
      TEST_AUDIT_REPO: repo,
      TEST_AUDIT_MARKER: marker,
      TEST_AUDIT_PID_FILE: pidFile,
    };
    for (const key of ['BRAIN_WRITER_TOKEN', 'TRASUNTO_WRITER_TOKEN', 'BRAIN_AUDITOR_DEPTH', 'DUAL_BRAIN_ORIGIN', 'MCODE_APP_SCHEME', '__CFBundleIdentifier', 'BRAIN_CALLER_FAMILY']) {
      delete env[key];
    }
    const child = spawn(
      process.execPath,
      [CLI, 'brain', 'audit', '--repo', repo, '--auditor', 'codex', '--tier', 'standard'],
      { env, stdio: 'ignore' },
    );
    const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    const deadline = Date.now() + 10_000;
    while ((!fs.existsSync(marker) || !fs.existsSync(pidFile)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(marker), true, 'the fake auditor must start');
    assert.equal(fs.existsSync(pidFile), true, 'the fake auditor must report its pid');
    const auditorPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isSafeInteger(auditorPid) && auditorPid > 1);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'locked', 'the audit must hold writer.lock while running');
    child.kill('SIGTERM');
    const exited = await exitPromise;
    assert.equal(exited.code, 143, 'SIGTERM should release the lock and exit with 143');
    await new Promise((resolve) => setTimeout(resolve, 100));
    let alive = true;
    try { process.kill(auditorPid, 0); } catch (err) { alive = err?.code !== 'ESRCH'; }
    assert.equal(alive, false, 'the child auditor process tree must be killed before the lock is released');
    assert.equal(
      fs.existsSync(path.join(repo, '.git', 'brain-coordinator', 'writer.lock')),
      false,
      'the AUDIT lock must not be left orphaned when the audit process receives SIGTERM',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
