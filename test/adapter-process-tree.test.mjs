import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('PT1: adapter timeout kills the whole process tree and no descendant survives', async () => {
  if (process.platform === 'win32') return; // POSIX process-group semantics
  const { runSubprocess } = await import('../src/brain/adapters.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-process-tree-'));
  const marker = path.join(dir, 'descendant-survived');
  const ready = path.join(dir, 'descendant-started');
  const grandchild = path.join(dir, 'grandchild.mjs');
  const parent = path.join(dir, 'parent.mjs');
  try {
    fs.writeFileSync(grandchild, [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(ready)}, '1');`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, 'alive'), 1800);`,
      'setTimeout(() => {}, 4000);',
      '',
    ].join('\n'));
    fs.writeFileSync(parent, [
      "import { spawn } from 'node:child_process';",
      `spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: 'ignore' });`,
      'setTimeout(() => {}, 5000);',
      '',
    ].join('\n'));
    await assert.rejects(
      runSubprocess(process.execPath, [parent], { timeoutMs: 1200 }),
      /timed out/i,
    );
    await new Promise((resolve) => setTimeout(resolve, 2400));
    assert.equal(fs.existsSync(ready), true, 'the grandchild must have initialized before the timeout');
    assert.equal(
      fs.existsSync(marker),
      false,
      'a descendant of a timed-out adapter must not survive and perform side effects',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PT2: executor subprocesses reset auditor depth while read-only auditors increment it', async () => {
  const { runSubprocess } = await import('../src/brain/adapters.mjs');
  const probe = "process.stdout.write(String(process.env.BRAIN_AUDITOR_DEPTH))";
  const executorDepth = await runSubprocess(process.execPath, ['-e', probe], {
    env: { BRAIN_AUDITOR_READONLY: '0', BRAIN_AUDITOR_DEPTH: '2' },
  });
  assert.equal(executorDepth, '0', 'an executor must be able to request an audit without recursive-auditor blocking');
  const auditorDepth = await runSubprocess(process.execPath, ['-e', probe], {
    env: { BRAIN_AUDITOR_READONLY: '1', BRAIN_AUDITOR_DEPTH: '0' },
  });
  assert.equal(auditorDepth, '1', 'a read-only auditor child must increment recursion depth');
});
