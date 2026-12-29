import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const STOP_GUARD_PATH = path.resolve(
  import.meta.dirname,
  '../src/hooks/brain-coordinator-stop-guard.mjs',
);

test('Stop Guard includes UI_ANTI_COLLAPSE_NOTE on all 4 decision: continue branches', () => {
  const src = fs.readFileSync(STOP_GUARD_PATH, 'utf8');
  assert.match(src, /const UI_ANTI_COLLAPSE_NOTE\s*=/);
  const continueMatches = src.match(/decision:\s*'continue'/g) || [];
  const noteUses = src.match(/UI_ANTI_COLLAPSE_NOTE/g) || [];
  assert.equal(continueMatches.length, 4, 'Expected 4 decision: continue branches');
  // 1 declaration + 4 usages = 5 occurrences
  assert.equal(noteUses.length, 5, 'Every decision: continue branch must append UI_ANTI_COLLAPSE_NOTE');
});

test('Stop Guard derives writerFamily from fullPolicy.roles.executor before pairConfig.primaryBrain', () => {
  const src = fs.readFileSync(STOP_GUARD_PATH, 'utf8');
  assert.match(src, /const effectiveExecutorId = fullPolicy\?\.roles\?\.executor \|\| pairConfig\.primaryBrain/);
  assert.match(src, /fullPolicy\?\.adapters\?.\[effectiveExecutorId\]\?\.family/);
});
