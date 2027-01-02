import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPolicy, resolveRoles } from '../src/brain/policy.mjs';
import { inferFamilyFromModel, readVibeCatalog, resolveModelForAdapter, resolveVibeFromCatalog } from '../src/brain/models.mjs';
import { getDriver, listDrivers } from '../src/brain/drivers/index.mjs';
import { vibeThinkingFor } from '../src/brain/adapters.mjs';

test('GLM1: default policy registers glm-vibe as read-only zai family with Vibe driver and pinned models', () => {
  const policy = defaultPolicy();
  const spec = policy.adapters['glm-vibe'];
  assert.equal(spec.app, 'vibe');
  assert.equal(spec.family, 'zai');
  assert.equal(spec.model, 'zai-glm-5-3');
  assert.equal(spec.standardModel, 'zai-glm-5-3');
  assert.equal(spec.reflexModel, 'zai-glm-5-3-flash');
  assert.equal(spec.ledgerOwner, 'ZAI');
  assert.equal(spec.capabilities.auditOnly, true);
  assert.equal(spec.capabilities.write, false);
  assert.ok(policy.activeAdapters.includes('glm-vibe'));
  assert.ok(policy.roles.fallbacks.auditor.includes('glm-vibe'));
  assert.ok(policy.roles.fallbacks.arbiter.includes('glm-vibe'));
  assert.equal(inferFamilyFromModel('zai-glm-5-3'), 'zai');
  assert.equal(inferFamilyFromModel('glm-5-3'), 'zai');
  const driver = getDriver('glm-vibe');
  assert.equal(driver.family, 'zai');
  assert.equal(driver.bin, 'vibe');
  assert.ok(listDrivers().some((d) => d.id === 'glm-vibe'));
});

test('GLM2: Vibe model resolution keeps Mistral and Z.ai catalogs separate', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-glm-catalog-'));
  try {
    const cache = path.join(tmp, 'vibe.json');
    fs.writeFileSync(cache, JSON.stringify({
      'oidc:v1:glm': {
        stored_at_timestamp: 3000,
        payload: { models: [
          { id: 'zai-glm-5-3', publisher: 'zai', requires: null, parameters: { reasoning: ['low', 'high', 'max'] } },
          { id: 'zai-glm-5-3-flash', publisher: 'zai', requires: null, parameters: { reasoning: ['low', 'high'] } },
          { id: 'mistral-large-4-0', publisher: 'mistral', requires: null, parameters: { reasoning: ['low', 'high'] } },
        ] },
      },
    }));
    const zaiDefaults = readVibeCatalog(cache, { publisher: 'zai' });
    assert.deepEqual(zaiDefaults.map((m) => m.id).sort(), ['zai-glm-5-3', 'zai-glm-5-3-flash']);
    const mistralDefaults = readVibeCatalog(cache);
    assert.deepEqual(mistralDefaults.map((m) => m.id), ['mistral-large-4-0']);
    const glmSpec = defaultPolicy().adapters['glm-vibe'];
    assert.equal(resolveModelForAdapter(glmSpec, 'frontier').model, 'zai-glm-5-3');
    assert.equal(resolveModelForAdapter(glmSpec, 'standard').model, 'zai-glm-5-3');
    assert.equal(resolveModelForAdapter(glmSpec, 'reflex').model, 'zai-glm-5-3-flash');
    const autoSpec = { app: 'vibe', family: 'zai', model: 'auto:frontier', standardModel: 'auto:standard', reflexModel: 'auto:reflex' };
    assert.equal(resolveModelForAdapter(autoSpec, 'standard', { vibeCatalog: zaiDefaults }).model, 'zai-glm-5-3');
    assert.equal(resolveModelForAdapter(autoSpec, 'frontier', { vibeCatalog: zaiDefaults }).model, 'zai-glm-5-3');
    assert.equal(resolveModelForAdapter(autoSpec, 'reflex', { vibeCatalog: zaiDefaults }).model, 'zai-glm-5-3-flash');
    assert.equal(resolveVibeFromCatalog(zaiDefaults, 'standard', { family: 'zai' }), 'zai-glm-5-3');
    assert.equal(resolveVibeFromCatalog(zaiDefaults, 'reflex', { family: 'zai' }), 'zai-glm-5-3-flash');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GLM3: glm-vibe is an independent zai-family auditor that can satisfy role fallback', () => {
  const policy = defaultPolicy();
  assert.notEqual(policy.adapters['glm-vibe'].family, policy.adapters['mistral-vibe'].family);
  const roles = resolveRoles(policy, {
    exclude: ['codex', 'dsh', 'mistral-vibe'],
    isAvailable: (id) => ['antigravity', 'glm-vibe'].includes(id),
  });
  assert.equal(roles.auditor.id, 'glm-vibe');
});

test('GLM4: GLM uses low thinking at standard/reflex and high at frontier to stay inside the Vibe time budget', () => {
  const glm = defaultPolicy().adapters['glm-vibe'];
  const mistral = defaultPolicy().adapters['mistral-vibe'];
  assert.equal(vibeThinkingFor(glm, 'reflex'), 'low');
  assert.equal(vibeThinkingFor(glm, 'standard'), 'low');
  assert.equal(vibeThinkingFor(glm, 'frontier'), 'high');
  assert.equal(vibeThinkingFor(mistral, 'reflex'), 'low');
  assert.equal(vibeThinkingFor(mistral, 'standard'), '');
  assert.equal(vibeThinkingFor(mistral, 'frontier'), '');
});
