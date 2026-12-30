import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { auditSnapshot } from '../src/hooks/audit-snapshot.mjs';
import { project, revision } from '../src/brain/coordinator.mjs';

const STOP_GUARD_PATH = path.resolve(
  import.meta.dirname,
  '../src/hooks/brain-coordinator-stop-guard.mjs',
);
const AYUDANTE_PATH = path.resolve(
  import.meta.dirname,
  '../src/hooks/ayudante-albanil.mjs',
);
const DISPATCH_PATH = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'hooks',
  'antigravity-dispatch.mjs',
);

test('Stop Guard includes UI_ANTI_COLLAPSE_NOTE on all 5 decision: continue branches', () => {
  const src = fs.readFileSync(STOP_GUARD_PATH, 'utf8');
  assert.match(src, /const UI_ANTI_COLLAPSE_NOTE\s*=/);
  const continueMatches = src.match(/decision:\s*'continue'/g) || [];
  const noteUses = src.match(/UI_ANTI_COLLAPSE_NOTE/g) || [];
  assert.equal(continueMatches.length, 5, 'Expected 5 decision: continue branches');
  // 1 declaration + 5 usages = 6 occurrences
  assert.equal(noteUses.length, 6, 'Every decision: continue branch must append UI_ANTI_COLLAPSE_NOTE');
});

test('Stop Guard derives writerFamily from fullPolicy.roles.executor before pairConfig.primaryBrain', () => {
  const src = fs.readFileSync(STOP_GUARD_PATH, 'utf8');
  assert.match(src, /const effectiveExecutorId = fullPolicy\?\.roles\?\.executor \|\| pairConfig\.primaryBrain/);
  assert.match(src, /fullPolicy\?\.adapters\?.\[effectiveExecutorId\]\?\.family/);
});

test('Antigravity dispatcher preserves UI_ANTI_COLLAPSE_NOTE instead of suppressing full final reply', (t) => {
  if (!fs.existsSync(DISPATCH_PATH)) {
    t.skip('antigravity-dispatch.mjs not installed in this environment');
    return;
  }
  const src = fs.readFileSync(DISPATCH_PATH, 'utf8');
  assert.doesNotMatch(
    src,
    /do not repeat your full previous answer/i,
    'Dispatcher must never strip UI_ANTI_COLLAPSE_NOTE or instruct model to hide full reply under Worked for',
  );
  assert.doesNotMatch(src, /ANTI_COLLAPSE_RE/);
});

test('Ayudante PreInvocation suppresses prompt-only obligations only on explicit standby/no-audit prompts', () => {
  const src = fs.readFileSync(AYUDANTE_PATH, 'utf8');
  assert.match(src, /const STANDBY_NO_AUDIT_RE\s*=/);
  const m = /const STANDBY_NO_AUDIT_RE\s*=\s*(\/[^;]+\/[a-z]*);/.exec(src);
  assert.ok(m, 'STANDBY_NO_AUDIT_RE regex literal should be present');
  const re = eval(m[1]);
  assert.equal(re.test('Por ahora NO modifiques archivos ni lances auditorías pesadas; solo confirma'), true);
  assert.equal(re.test('Do not modify files. Perform a security audit of authentication and authorization.'), false);
  assert.equal(re.test('Refactor the router and commit to main'), false);
});

test('auditSnapshot resolves deterministic, change-sensitive revision on freshly git-init repo with unborn HEAD', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-unborn-head-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    const specFile = path.join(tmp, 'SPEC.md');
    fs.writeFileSync(specFile, '# Unborn HEAD test\n', 'utf8');
    const snap1 = auditSnapshot(tmp);
    const snap2 = auditSnapshot(tmp);
    assert.ok(snap1, 'auditSnapshot must not return null on unborn HEAD');
    assert.equal(snap1.isGit, false);
    assert.equal(snap1.unbornHead, true);
    assert.ok(snap1.rev && snap1.rev.length >= 16, `Expected non-empty deterministic rev, got ${snap1.rev}`);
    assert.equal(snap1.rev, snap2.rev, 'Unborn HEAD snapshot must be deterministic');
    // Parity check with CLI project() + revision() under allowNonGit: true
    const cliProj = project(tmp, { allowNonGit: true });
    assert.equal(cliProj.isGit, false);
    assert.equal(cliProj.unbornHead, true);
    assert.equal(revision(cliProj.root, { allowNonGit: !cliProj.isGit }), snap1.rev, 'CLI revision must match auditSnapshot on unborn HEAD');
    fs.writeFileSync(specFile, '# Unborn HEAD test v2\n', 'utf8');
    const snap3 = auditSnapshot(tmp);
    assert.notEqual(snap3.rev, snap1.rev, 'Unborn HEAD snapshot must change when tracked content changes');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
