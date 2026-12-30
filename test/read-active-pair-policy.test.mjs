import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const STATE_MODULE = path.join(REPO_ROOT, 'src', 'hooks', 'brain-coordinator-state.mjs');

test('RAP1: readActivePairConfig prioritizes roles.executor over legacy primaryBrain and exposes roles/families', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-rap-'));
  try {
    const govDir = path.join(home, '.agent-governor');
    fs.mkdirSync(govDir, { recursive: true });
    fs.writeFileSync(path.join(govDir, 'policy.json'), JSON.stringify({
      version: 2,
      primaryBrain: 'antigravity',
      activeAdapters: ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'minimax'],
      roles: { executor: 'minimax', auditor: 'codex', arbiter: 'dsh' },
      adapters: {
        antigravity: { family: 'google' },
        codex: { family: 'openai' },
        dsh: { family: 'deepseek' },
        'mistral-vibe': { family: 'mistral' },
        minimax: { family: 'minimax' },
      },
      quorum: { minIndependentVerifiers: 2 },
    }));
    const script = [
      `import { readActivePairConfig } from ${JSON.stringify(STATE_MODULE)};`,
      'const c = readActivePairConfig();',
      'console.log(JSON.stringify({ primaryBrain: c.primaryBrain, families: c.families, roles: c.roles, verifiers: c.verifiers }));',
    ].join('\n');
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
    });
    const cfg = JSON.parse(raw);
    assert.equal(cfg.primaryBrain, 'minimax', 'roles.executor must win over a legacy primaryBrain');
    assert.equal(cfg.roles.executor, 'minimax');
    assert.equal(cfg.families.minimax, 'minimax');
    assert.ok(cfg.verifiers.includes('antigravity'));
    assert.ok(!cfg.verifiers.includes('minimax'), 'the active executor must not be its own verifier');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
