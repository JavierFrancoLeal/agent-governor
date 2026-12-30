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

function initRepo(dir) {
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test\n');
  fs.mkdirSync(path.join(dir, 'src', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'hooks', 'guard.mjs'), 'export const x = 1;\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return dir;
}

test('TR1: dynamic MiniMax & Mistral Vibe catalogs discover future models without hardcoded slugs and exclude foreign families', async () => {
  const tmp = mkTmp('ag-tr1-');
  const minimaxCfg = path.join(tmp, 'minimax-config.yaml');
  fs.writeFileSync(minimaxCfg, [
    'provider:',
    '  minimax:',
    '    models:',
    '      MiniMax-M5:',
    '        name: M5',
    '        thinking:',
    '          effortOptions:',
    '            - low',
    '            - medium',
    '            - high',
    '      MiniMax-M4:',
    '        name: M4',
    '      MiniMax-M4.1-Flash:',
    '        name: M4.1-Flash',
    '      DeepSeek-Flash:',
    '        name: DeepSeek-Flash-1214',
  ].join('\n'));

  const vibeCache = path.join(tmp, 'vibe-catalog.json');
  fs.writeFileSync(vibeCache, JSON.stringify({
    'oidc:v1:abc': {
      stored_at_timestamp: 2000,
      payload: {
        models: [
          { id: 'mistral-6-0-nano', publisher: 'mistral', requires: null, parameters: { reasoning: ['low', 'high'] } },
          { id: 'mistral-medium-latest', publisher: 'mistral', requires: null, parameters: { reasoning: ['none', 'high'] } },
          { id: 'mistral-large-5-0', publisher: 'mistral', requires: { kind: 'higher_plan' }, parameters: { reasoning: ['low', 'medium', 'high'] } },
          { id: 'deepseek-v4-1-flash', publisher: 'deepseek', requires: null, parameters: { reasoning: ['low', 'high'] } },
        ],
      },
    },
  }));

  try {
    const models = await import('../src/brain/models.mjs');
    const mmCat = models.readMinimaxCatalog(minimaxCfg);
    assert.ok(mmCat.some((m) => m.id === 'minimax/MiniMax-M5'), 'must discover future MiniMax-M5');
    assert.ok(!mmCat.some((m) => /deepseek/i.test(m.id)), 'must exclude DeepSeek-Flash from minimax family');

    const mmSpec = { app: 'mcode', family: 'minimax', model: 'auto:frontier', standardModel: 'auto:standard', reflexModel: 'auto:reflex' };
    const mmReflex = models.resolveModelForAdapter(mmSpec, 'reflex', { minimaxCatalog: mmCat });
    const mmStandard = models.resolveModelForAdapter(mmSpec, 'standard', { minimaxCatalog: mmCat });
    const mmFrontier = models.resolveModelForAdapter(mmSpec, 'frontier', { minimaxCatalog: mmCat });
    assert.equal(mmReflex.model, 'minimax/MiniMax-M4.1-Flash');
    assert.equal(mmReflex.effort, 'low');
    assert.equal(mmStandard.model, 'minimax/MiniMax-M5');
    assert.equal(mmStandard.effort, 'medium');
    assert.equal(mmFrontier.model, 'minimax/MiniMax-M5');
    assert.equal(mmFrontier.effort, 'high');

    const vibeCat = models.readVibeCatalog(vibeCache);
    assert.ok(!vibeCat.some((m) => /deepseek/i.test(m.id)), 'must exclude non-mistral publishers');
    const vibeSpec = { app: 'vibe', family: 'mistral', model: 'auto:frontier', standardModel: 'auto:standard', reflexModel: 'auto:reflex' };
    const vReflex = models.resolveModelForAdapter(vibeSpec, 'reflex', { vibeCatalog: vibeCat });
    const vStandard = models.resolveModelForAdapter(vibeSpec, 'standard', { vibeCatalog: vibeCat });
    assert.equal(vReflex.model, 'mistral-6-0-nano');
    assert.equal(vReflex.effort, 'low');
    assert.equal(vStandard.model, 'mistral-6-0-nano');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('TR2: deterministic 0-token task classifier never downgrades renamed hook or security diff to reflex', async () => {
  const { classifyTaskTier, inspectRepoDiffForRouting } = await import('../src/brain/task-router.mjs');

  // Pure docs edit + docs prompt -> reflex / low
  const docsRes = classifyTaskTier({
    prompt: 'Actualiza el README con un ejemplo',
    diffFiles: ['README.md'],
    addedLines: 10,
    deletedLines: 2,
  });
  assert.equal(docsRes.tier, 'reflex');
  assert.equal(docsRes.effort, 'low');

  // Codex adversarial case: "actualiza el README" WITH a renamed hook -> MUST be frontier / high!
  const repo = initRepo(mkTmp('ag-tr2-repo-'));
  try {
    execFileSync('git', ['-C', repo, 'mv', 'src/hooks/guard.mjs', 'src/hooks/guard-v2.mjs'], { stdio: 'ignore' });
    const diffInfo = inspectRepoDiffForRouting(repo);
    assert.ok(diffInfo.files.includes('src/hooks/guard.mjs') || diffInfo.files.includes('src/hooks/guard-v2.mjs'));
    const trapRes = classifyTaskTier({
      prompt: 'actualiza el README',
      diffFiles: diffInfo.files,
      addedLines: diffInfo.addedLines,
      deletedLines: diffInfo.deletedLines,
    });
    assert.equal(trapRes.tier, 'frontier', 'renamed hook must force frontier even with docs prompt');
    assert.equal(trapRes.effort, 'high');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }

  // Normal code + test edit -> standard / medium
  const codeRes = classifyTaskTier({
    prompt: 'Implementa helper de formato y agrega test',
    diffFiles: ['src/utils/format.mjs', 'test/format.test.mjs'],
    addedLines: 45,
    deletedLines: 5,
  });
  assert.equal(codeRes.tier, 'standard');
  assert.equal(codeRes.effort, 'medium');

  // Large diff (>250 lines) -> escalates to frontier / high
  const bigRes = classifyTaskTier({
    prompt: 'refactor',
    diffFiles: ['src/utils/format.mjs'],
    addedLines: 300,
    deletedLines: 20,
  });
  assert.equal(bigRes.tier, 'frontier');
  assert.equal(bigRes.effort, 'high');
});

test('TR3: agent-governor brain join registers a new harness (kimi) in policy.json fail-closed and exposes models', () => {
  const home = mkTmp('ag-tr3-home-');
  const govHome = path.join(home, '.agent-governor');
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(govHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
    version: 2,
    activeAdapters: ['antigravity', 'codex'],
    roles: { executor: 'antigravity', auditor: 'codex', arbiter: 'codex' },
  }));

  const systemPath = [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter);
  const env = {
    ...process.env,
    HOME: home,
    AGENT_GOVERNOR_HOME: govHome,
    PATH: [binDir, systemPath].join(path.delimiter),
  };
  try {
    // Missing binary MUST fail closed
    const missing = spawnSync(process.execPath, [CLI, 'brain', 'join', 'kimi'], { encoding: 'utf8', env });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr + missing.stdout, /HARNESS_BINARY_NOT_FOUND|not found/i);

    // Install fake kimi binary + local catalog -> join succeeds and adds kimi to pool
    fs.writeFileSync(path.join(binDir, 'kimi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.kimi'), { recursive: true });
    fs.writeFileSync(path.join(home, '.kimi', 'config.json'), JSON.stringify({
      models: ['kimi-k2.5-flash', 'kimi-k2.5-thinking'],
    }));

    const ok = spawnSync(process.execPath, [CLI, 'brain', 'join', 'kimi'], { encoding: 'utf8', env });
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.joined, 'kimi');
    assert.equal(parsed.family, 'moonshot');
    assert.ok(parsed.activeAdapters.includes('kimi'));
    assert.equal(parsed.resolvedModels.reflex.model, 'kimi-k2.5-flash');
    assert.equal(parsed.resolvedModels.frontier.model, 'kimi-k2.5-thinking');

    const saved = JSON.parse(fs.readFileSync(path.join(govHome, 'policy.json'), 'utf8'));
    assert.ok(saved.activeAdapters.includes('kimi'));
    assert.equal(saved.adapters.kimi.family, 'moonshot');

    // F-03/F-04 regressions: reject spoofing built-in apps or external APIs under custom names
    const spoof = spawnSync(process.execPath, [CLI, 'brain', 'join', 'second', '--app', 'dsh', '--family', 'other', '--read-only'], { encoding: 'utf8', env });
    assert.notEqual(spoof.status, 0);
    assert.match(spoof.stderr + spoof.stdout, /UNSUPPORTED_JOIN_APP/);

    const extApi = spawnSync(process.execPath, [CLI, 'brain', 'join', 'testember', '--app', 'ember', '--family', 'meta', '--read-only'], { encoding: 'utf8', env });
    assert.notEqual(extApi.status, 0);
    assert.match(extApi.stderr + extApi.stdout, /UNSUPPORTED_JOIN_APP/);

    // F-06 regression: brain classify --prompt security works as string flag (not boolean)
    const cls = spawnSync(process.execPath, [CLI, 'brain', 'classify', '--prompt', 'audit security crypto'], { encoding: 'utf8', env });
    assert.equal(cls.status, 0, cls.stderr);
    assert.equal(JSON.parse(cls.stdout).tier, 'frontier');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
