import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DRIVER_REGISTRY,
  getDriver,
  listDrivers,
  probeAllDrivers,
  resolveBinaryByBin,
  resolveDriverBinary,
} from '../src/brain/drivers/index.mjs';

test('DR1: all 7 isolated 3RI harness drivers are registered with distinct families and checkInvariants()', () => {
  const drivers = listDrivers();
  assert.equal(drivers.length, 7);
  for (const id of ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'glm-vibe', 'minimax', 'kimi']) {
    const d = getDriver(id);
    assert.ok(d, `driver ${id} must be registered`);
    assert.equal(d.id, id);
    assert.equal(typeof d.family, 'string');
    assert.equal(typeof d.bin, 'string');
    assert.equal(typeof d.checkInvariants, 'function');
  }
  assert.ok(DRIVER_REGISTRY['mistral-vibe'].disabledAuditTools.includes('file_system.bash'));
  assert.ok(DRIVER_REGISTRY['mistral-vibe'].disabledAuditTools.includes('agents.spawn'));
  assert.equal(DRIVER_REGISTRY['glm-vibe'].family, 'zai');
  assert.ok(DRIVER_REGISTRY['glm-vibe'].disabledAuditTools.includes('file_system.bash'));
  assert.ok(DRIVER_REGISTRY.dsh.requiredOverlays.includes('audit-pure-diff.yml'));
});

test('DR2: 4RI probeAllDrivers detects CLI version drift and missing DSH audit overlays at 0 tokens', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-drivers-'));
  try {
    const govHome = path.join(tmp, '.agent-governor');
    const overlaysDir = path.join(govHome, 'overlays');
    const statePath = path.join(govHome, 'state', 'driver-versions.json');
    fs.mkdirSync(overlaysDir, { recursive: true });
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    // Seed a prior version baseline where vibe was 3.2.7 and dsh was 0.4.0-rc.1
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        updatedAt: '2026-12-27T00:00:00.000Z',
        versions: { 'mistral-vibe': 'vibe 3.2.7', dsh: '0.4.0-rc.1' },
      }),
    );

    const fakeExec = (bin) => {
      if (bin === 'vibe') return { installed: true, version: 'vibe 3.3.0' }; // drifted!
      if (bin === 'dsh') return { installed: true, version: '0.4.0-rc.1' };
      return { installed: false, version: null };
    };

    const res = probeAllDrivers({
      homeDir: tmp,
      governorHome: govHome,
      statePath,
      execVersion: fakeExec,
      persistBaseline: true,
    });

    assert.equal(res.drivers['mistral-vibe'].versionChanged, true);
    assert.equal(res.drivers['mistral-vibe'].previousVersion, 'vibe 3.2.7');
    assert.equal(res.drivers['mistral-vibe'].version, 'vibe 3.3.0');
    assert.ok(res.driftAlerts.some((a) => a.id === 'driver-version-drift-mistral-vibe'));
    // Missing DSH overlays in overlaysDir must be flagged
    assert.ok(res.driftAlerts.some((a) => a.id === 'dsh-overlay-missing-audit-readonly'));
    assert.ok(res.driftAlerts.some((a) => a.id === 'dsh-overlay-missing-audit-pure-diff'));

    // Second run with persisted baseline should no longer report versionChanged for vibe 3.3.0
    const res2 = probeAllDrivers({
      homeDir: tmp,
      governorHome: govHome,
      statePath,
      execVersion: fakeExec,
      persistBaseline: false,
    });
    assert.equal(res2.drivers['mistral-vibe'].versionChanged, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DR3: adapters.mjs wires audit-pure-diff.yml for untruncated DSH audits and file_system.bash disable for Vibe', () => {
  const src = fs.readFileSync(new URL('../src/brain/adapters.mjs', import.meta.url), 'utf8');
  assert.match(src, /resolveDshOverlay\('audit-pure-diff\.yml'\)/);
  assert.match(src, /resolveDshOverlay\('audit-readonly\.yml'\)/);
  assert.match(src, /'--disabled-tools',\s*'file_system\.bash'/);
  assert.match(src, /'--disabled-tools',\s*'agents\.spawn'/);
});

test('DR4: drivers resolve their home-local binary layout before PATH and never leak another HOME', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-drivers-resolve-'));
  try {
    const home = path.join(tmp, 'home');
    const kimiPath = path.join(home, '.kimi-code', 'bin', 'kimi');
    const pathDir = path.join(tmp, 'external-bin');
    const codexPath = path.join(pathDir, 'codex');
    fs.mkdirSync(path.dirname(kimiPath), { recursive: true });
    fs.mkdirSync(pathDir, { recursive: true });
    fs.writeFileSync(kimiPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(codexPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    assert.equal(resolveDriverBinary('kimi', { homeDir: home, env: { PATH: pathDir } }), kimiPath);
    assert.equal(resolveDriverBinary('codex', { homeDir: home, env: { PATH: pathDir } }), codexPath);
    assert.equal(resolveBinaryByBin('kimi', { homeDir: home, env: { PATH: pathDir } }), kimiPath);
    assert.equal(
      resolveDriverBinary('kimi', { homeDir: home, env: { PATH: '' } }),
      kimiPath,
      'the driver home layout must resolve without any external PATH entry',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
