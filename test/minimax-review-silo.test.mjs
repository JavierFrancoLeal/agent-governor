import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('MS1: native MiniMax review runs in a disposable repo copy, not the live worktree', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ms1-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ms1-repo-'));
  const binDir = path.join(home, '.local', 'bin');
  const callsLog = path.join(home, 'mcode-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'mcode'), [
    '#!' + process.execPath,
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const argv = process.argv.slice(2);',
    'fs.readFileSync(0, "utf8");',
    'if (argv[0] === "exec" && argv[1] === "review") {',
    '  const cwd = process.cwd();',
    '  fs.writeFileSync(path.join(cwd, "reviewer-touched"), "yes");',
    '  fs.mkdirSync(path.join(cwd, ".git", "brain-coordinator"), { recursive: true });',
    '  fs.writeFileSync(path.join(cwd, ".git", "brain-coordinator", "writer.lock"), "simulated-lock");',
    `  fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ argv, cwd }) + "\\n");`,
    '  process.stdout.write(JSON.stringify({ output: { type: "review.result", verdict: "pass", summary: "Inspected the copied diff and found no issue.", findings: [] } }));',
    '} else if (argv.includes("--output-schema")) {',
    '  fs.readFileSync(0, "utf8");',
    `  fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");`,
    '  process.stdout.write(JSON.stringify({ output: { type: "review.result", verdict: "pass", summary: "Reviewed the isolated diff and found no issue.", findings: [] } }));',
    '} else {',
    '  process.stdout.write("UNEXPECTED\\n");',
    '}',
  ].join('\n'), { mode: 0o755 });

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello world\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello world changed\n');

  const saved = {
    HOME: process.env.HOME,
    MINIMAX_REVIEW_DIFF_FALLBACK: process.env.MINIMAX_REVIEW_DIFF_FALLBACK,
    MINIMAX_STRICT_NO_PTC: process.env.MINIMAX_STRICT_NO_PTC,
    BRAIN_AUDITOR_DEPTH: process.env.BRAIN_AUDITOR_DEPTH,
    DUAL_BRAIN_ORIGIN: process.env.DUAL_BRAIN_ORIGIN,
  };
  process.env.HOME = home;
  delete process.env.MINIMAX_REVIEW_DIFF_FALLBACK;
  delete process.env.MINIMAX_STRICT_NO_PTC;
  delete process.env.BRAIN_AUDITOR_DEPTH;
  delete process.env.DUAL_BRAIN_ORIGIN;
  try {
    const adapters = await import('../src/brain/adapters.mjs');
    const { defaultPolicy } = await import('../src/brain/policy.mjs');
    const spec = defaultPolicy().adapters.minimax;
    const out = await adapters.invokeAdapter('minimax', spec, {
      mode: 'audit',
      root: repo,
      prompt: 'Independent cross-family read-only audit (CLEAN-ROOM SILO). Inspect the diff.',
      tier: 'standard',
    });
    assert.match(out, /VERDICT: PASS\s*$/);
    assert.equal(fs.existsSync(path.join(repo, 'reviewer-touched')), false, 'the live worktree must not be touched by the reviewer');
    const calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.notEqual(path.resolve(calls[0].cwd), fs.realpathSync(repo), 'review must run in a copied repo');
    const cwdFlag = calls[0].argv.indexOf('--cwd');
    assert.ok(cwdFlag >= 0);
    const normalizeDarwin = (p) => {
      const r = path.resolve(p);
      return r.startsWith('/private/var/') ? r.slice('/private'.length) : r;
    };
    assert.equal(
      normalizeDarwin(calls[0].argv[cwdFlag + 1]),
      normalizeDarwin(calls[0].cwd),
      '--cwd must point at the disposable copy',
    );
    assert.equal(fs.existsSync(path.join(repo, '.git', 'brain-coordinator', 'writer.lock')), false, 'the reviewer writer.lock must not land in the live repo');
    assert.equal(fs.existsSync(calls[0].cwd), false, 'the disposable review copy must be removed after the audit');

    // Linked git worktree: .git is a FILE pointing at the live gitDir. The adapter must not
    // copy that pointer; it must use the diff-file fallback in an empty silo instead.
    const linked = path.join(home, 'linked-worktree');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', linked, 'HEAD'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(linked, 'linked-change.txt'), 'linked change\n');
    const linkedOut = await adapters.invokeAdapter('minimax', spec, {
      mode: 'audit',
      root: linked,
      prompt: 'Independent cross-family read-only audit (CLEAN-ROOM SILO). Inspect the diff.',
      tier: 'standard',
    });
    assert.match(linkedOut, /VERDICT: PASS\s*$/);
    const callsAfterLinked = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(callsAfterLinked.length, 2);
    assert.equal(callsAfterLinked[1].argv.includes('review'), false, 'linked worktree must avoid native review on a copied .git pointer');
    assert.notEqual(path.resolve(callsAfterLinked[1].cwd), path.resolve(linked), 'fallback must run in an isolated directory');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'brain-coordinator', 'writer.lock')), false);
    assert.equal(fs.existsSync(path.join(fs.realpathSync(repo), '.git', 'brain-coordinator', 'writer.lock')), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
