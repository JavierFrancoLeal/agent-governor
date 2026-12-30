import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBins(dir, names) {
  const binDir = path.join(dir, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const n of names) {
    fs.writeFileSync(path.join(binDir, n), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return binDir;
}

function initRepo(dir) {
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return dir;
}

function baseEnv(home, govHome) {
  const systemPath = [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter);
  const env = {
    ...process.env,
    HOME: home,
    AGENT_GOVERNOR_HOME: govHome,
    PATH: [path.join(home, '.local', 'bin'), systemPath].join(path.delimiter),
  };
  delete env.MINIMAX_STRICT_NO_PTC;
  delete env.MINIMAX_CONFIG_PATH;
  delete env.OPENROUTER_API_KEY;
  delete env.EMBER_API_KEY;
  return env;
}

test('D1: brain doctor reports READY and builds compact live prompt', () => {
  const home = mkTmp('ag-d1-home-');
  const govHome = path.join(home, '.agent-governor');
  const mmDir = path.join(home, '.minimax');
  const repo = initRepo(mkTmp('ag-d1-repo-'));
  try {
    fs.mkdirSync(govHome, { recursive: true });
    fs.mkdirSync(mmDir, { recursive: true });
    makeFakeBins(home, ['agy', 'codex', 'dsh', 'vibe', 'mcode']);
    fs.writeFileSync(path.join(mmDir, 'config.yaml'), 'beta:\n  ptc: false\n');
    fs.writeFileSync(path.join(mmDir, 'hooks.json'), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
      version: 2,
      activeAdapters: ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'minimax'],
      quorum: { minIndependentVerifiers: 2 },
      roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' },
    }));
    const env = baseEnv(home, govHome);
    const res = spawnSync(process.execPath, [CLI, 'brain', 'doctor', '--repo', repo], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, 'READY');
    assert.equal(report.roles.executor, 'antigravity');
    assert.equal(report.repo.isGit, true);
    assert.equal(report.repo.branch, 'main');
    assert.ok(report.repo.headShort.length >= 7);
    assert.ok(report.availableVerifierFamilies.length >= 2);
    assert.equal(report.adapters.minimax.contract.supportsNoPtc, true);
    assert.match(report.prompt, /HARNESS_CONTRACT\.md/);
    assert.doesNotMatch(report.prompt, /PTC CONFLICT/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('D2: brain doctor exits 2 (BLOCKED) on MiniMax PTC conflict and flags ~/.minimax/ cwd & missing hook', () => {
  const home = mkTmp('ag-d2-home-');
  const govHome = path.join(home, '.agent-governor');
  const mmDir = path.join(home, '.minimax');
  const fakeWs = path.join(mmDir, 'sessions', 'mvs_test', 'workspace');
  try {
    fs.mkdirSync(govHome, { recursive: true });
    fs.mkdirSync(fakeWs, { recursive: true });
    makeFakeBins(home, ['mcode', 'codex', 'dsh']);
    fs.writeFileSync(path.join(mmDir, 'config.yaml'), 'beta: { ptc: true }\n');
    fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
      version: 2,
      activeAdapters: ['minimax', 'codex', 'dsh'],
      quorum: { minIndependentVerifiers: 2 },
      roles: { executor: 'minimax', auditor: 'codex', arbiter: 'dsh' },
    }));
    const res = spawnSync(process.execPath, [CLI, 'brain', 'doctor', '--cwd', fakeWs], {
      encoding: 'utf8',
      env: baseEnv(home, govHome),
    });
    assert.equal(res.status, 2, 'BLOCKED status must exit with code 2');
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, 'BLOCKED');
    const ids = report.checks.map((c) => c.id);
    assert.ok(ids.includes('minimax-ptc-conflict'));
    assert.ok(ids.includes('minimax-internal-cwd'));
    assert.ok(ids.includes('minimax-hook-missing'));
    assert.ok(!ids.includes('executor-unavailable'), 'isolated policy must use minimax executor with mcode binary present');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('D3: brain doctor --prompt and missing --repo fail-closed check', () => {
  const home = mkTmp('ag-d3-home-');
  const govHome = path.join(home, '.agent-governor');
  const mmDir = path.join(home, '.minimax');
  const repo = initRepo(mkTmp('ag-d3-repo-'));
  try {
    fs.mkdirSync(govHome, { recursive: true });
    fs.mkdirSync(mmDir, { recursive: true });
    makeFakeBins(home, ['agy', 'codex', 'dsh', 'mcode']);
    fs.writeFileSync(path.join(mmDir, 'config.yaml'), 'beta:\n  ptc: false\n');
    fs.writeFileSync(path.join(mmDir, 'hooks.json'), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
      version: 2,
      activeAdapters: ['antigravity', 'codex', 'dsh', 'minimax'],
      quorum: { minIndependentVerifiers: 2 },
      roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' },
    }));
    const env = baseEnv(home, govHome);

    const promptRes = spawnSync(process.execPath, [CLI, 'brain', 'doctor', '--repo', repo, '--prompt'], { encoding: 'utf8', env });
    assert.equal(promptRes.status, 0, promptRes.stderr);
    assert.match(promptRes.stdout, /Active Roles/i);
    assert.match(promptRes.stdout, /HARNESS_CONTRACT\.md/);

    const missingRes = spawnSync(process.execPath, [CLI, 'brain', 'doctor', '--repo', path.join(home, 'does-not-exist')], { encoding: 'utf8', env });
    assert.equal(missingRes.status, 2);
    const missingReport = JSON.parse(missingRes.stdout);
    assert.ok(missingReport.checks.some((c) => c.id === 'repo-missing'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('D4: docs/HARNESS_CONTRACT.md, AGENT_INSTALL.md, and SKILL.md stay concise and cross-linked', () => {
  const contract = fs.readFileSync(path.join(ROOT, 'docs', 'HARNESS_CONTRACT.md'), 'utf8');
  const install = fs.readFileSync(path.join(ROOT, 'AGENT_INSTALL.md'), 'utf8');
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'agent-governor', 'SKILL.md'), 'utf8');

  assert.ok(contract.length / 4 <= 900, 'HARNESS_CONTRACT.md must stay <= ~900 tokens');
  assert.match(contract, /MiniMax/);
  assert.match(contract, /Antigravity/);
  assert.match(contract, /Codex/);
  assert.match(contract, /DSH/);
  assert.match(contract, /Mistral/);
  assert.match(contract, /Kimi/);
  assert.match(contract, /Trasunto/);
  assert.match(install, /brain doctor/);
  assert.match(install, /brain use-executor/);
  assert.match(install, /HARNESS_CONTRACT\.md/);
  assert.match(skill, /brain doctor/);
  assert.match(skill, /HARNESS_CONTRACT\.md/);
});

test('D5: brain doctor detects real coordinator writer.lock/<token> orphaned and live locks', () => {
  const home = mkTmp('ag-d5-home-');
  const govHome = path.join(home, '.agent-governor');
  const mmDir = path.join(home, '.minimax');
  const repo = initRepo(mkTmp('ag-d5-repo-'));
  try {
    fs.mkdirSync(govHome, { recursive: true });
    fs.mkdirSync(mmDir, { recursive: true });
    makeFakeBins(home, ['agy', 'codex', 'dsh']);
    fs.writeFileSync(path.join(mmDir, 'config.yaml'), 'beta:\n  ptc: false\n');
    fs.writeFileSync(path.join(mmDir, 'hooks.json'), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
      version: 2,
      activeAdapters: ['antigravity', 'codex', 'dsh'],
      quorum: { minIndependentVerifiers: 2 },
      roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'dsh' },
    }));

    const lockDir = path.join(repo, '.git', 'brain-coordinator', 'writer.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    const fakeToken = 'deadbeef-1111-2222-3333-444455556666';
    fs.writeFileSync(path.join(lockDir, fakeToken), JSON.stringify({ owner: 'MINIMAX', pid: 999999, writerEpoch: 1, createdAt: '2026-12-25T00:00:00Z' }));

    const res = spawnSync(process.execPath, [CLI, 'brain', 'doctor', '--repo', repo], { encoding: 'utf8', env: baseEnv(home, govHome) });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, 'WARN');
    const orphan = report.checks.find((c) => c.id === 'writer-lock-orphaned');
    assert.ok(orphan, 'must detect orphaned writer.lock/<token>');
    assert.match(orphan.fix, new RegExp(`recover ${fakeToken} --writers-stopped`));

    // Missing PID must report unreadable, never active
    fs.writeFileSync(path.join(lockDir, fakeToken), JSON.stringify({ owner: 'MINIMAX', writerEpoch: 2 }));
    const resNoPid = spawnSync(process.execPath, [CLI, 'brain', 'doctor', '--repo', repo], { encoding: 'utf8', env: baseEnv(home, govHome) });
    const reportNoPid = JSON.parse(resNoPid.stdout);
    assert.ok(reportNoPid.checks.some((c) => c.id === 'writer-lock-unreadable'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
