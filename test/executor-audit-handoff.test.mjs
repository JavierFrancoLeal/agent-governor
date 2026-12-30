import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('EAH1: an executor marked READONLY=0 may request an audit even with inherited depth; a read-only auditor remains recursive-blocked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-eah-'));
  const gov = path.join(root, '.agent-governor');
  const fakeBinDir = path.join(root, '.local', 'bin');
  const repo = path.join(root, 'repo');
  try {
    fs.mkdirSync(gov, { recursive: true, mode: 0o700 });
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    const callsLog = path.join(root, 'codex-calls.log');
    fs.writeFileSync(
      path.join(fakeBinDir, 'codex'),
      [
        '#!' + process.execPath,
        'import fs from "node:fs";',
        'fs.readFileSync(0, "utf8");',
        `fs.appendFileSync(${JSON.stringify(callsLog)}, "call\\n");`,
        'process.stdout.write("VERDICT: PASS\\n");',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const scriptPath = path.join(root, 'invoke.mjs');
    const adaptersUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'brain', 'adapters.mjs')).href;
    fs.writeFileSync(
      scriptPath,
      [
        `import { invokeAdapter } from ${JSON.stringify(adaptersUrl)};`,
        'const spec = { id: "codex", app: "codex", family: "openai", model: "gpt-test", capabilities: { write: true, read: true } };',
        'try {',
        '  const output = await invokeAdapter("codex", spec, { mode: process.env.TEST_MODE || "audit", root: process.env.REPO_ROOT, prompt: "review", tier: "reflex" });',
        '  process.stdout.write(JSON.stringify({ ok: true, output }));',
        '} catch (err) {',
        '  process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err), errorClass: err?.errorClass || null }));',
        '}',
      ].join('\n') + '\n',
    );
    const baseEnv = { ...process.env, HOME: root, AGENT_GOVERNOR_HOME: gov, REPO_ROOT: repo };
    const executor = spawnSync(process.execPath, [scriptPath], {
      env: { ...baseEnv, BRAIN_AUDITOR_READONLY: '0', BRAIN_AUDITOR_DEPTH: '1' },
      encoding: 'utf8',
    });
    assert.equal(executor.status, 0, executor.stderr);
    const executorResult = JSON.parse(executor.stdout);
    assert.equal(executorResult.ok, true, 'an executor must be able to obtain an independent audit');
    assert.match(executorResult.output, /VERDICT: PASS/);
    assert.equal(fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).length, 1);

    const auditor = spawnSync(process.execPath, [scriptPath], {
      env: { ...baseEnv, BRAIN_AUDITOR_READONLY: '1', BRAIN_AUDITOR_DEPTH: '1' },
      encoding: 'utf8',
    });
    assert.equal(auditor.status, 0, auditor.stderr);
    const auditorResult = JSON.parse(auditor.stdout);
    assert.equal(auditorResult.ok, false);
    assert.match(auditorResult.error, /RECURSIVE_AUDITOR_BLOCKED/);
    assert.equal(
      fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).length,
      1,
      'a recursive read-only auditor must be rejected before spawning the provider',
    );

    const auditorExecute = spawnSync(process.execPath, [scriptPath], {
      env: { ...baseEnv, BRAIN_AUDITOR_READONLY: '1', BRAIN_AUDITOR_DEPTH: '1', TEST_MODE: 'execute' },
      encoding: 'utf8',
    });
    assert.equal(auditorExecute.status, 0, auditorExecute.stderr);
    const auditorExecuteResult = JSON.parse(auditorExecute.stdout);
    assert.equal(auditorExecuteResult.ok, false);
    assert.match(auditorExecuteResult.error, /AUDITOR_WRITE_FORBIDDEN/);
    assert.equal(
      fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).length,
      1,
      'a read-only auditor must not spawn a provider in execute mode',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
