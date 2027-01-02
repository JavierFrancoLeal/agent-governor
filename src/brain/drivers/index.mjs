// Agnostic Harness Driver Registry (3RI) + Version/Invariant Drift Detector (4RI).
// Separates vendor-specific CLI quirks cleanly from the Brain Coordinator core and detects
// silent binary upgrades (e.g. dsh 0.4.x, vibe 3.2.x) at 0 LLM tokens before audits burn budget.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { antigravityDriver } from './antigravity.mjs';
import { codexDriver } from './codex.mjs';
import { dshDriver } from './dsh.mjs';
import { mistralVibeDriver } from './mistral-vibe.mjs';
import { glmDriver } from './glm-vibe.mjs';
import { minimaxDriver } from './minimax.mjs';
import { kimiDriver } from './kimi.mjs';
import { resolveGovernorHome } from '../health.mjs';

export const DRIVER_REGISTRY = Object.freeze({
  antigravity: antigravityDriver,
  codex: codexDriver,
  dsh: dshDriver,
  'mistral-vibe': mistralVibeDriver,
  'glm-vibe': glmDriver,
  minimax: minimaxDriver,
  kimi: kimiDriver,
});

export function getDriver(id) {
  return DRIVER_REGISTRY[String(id || '').trim()] || null;
}

export function listDrivers() {
  return Object.values(DRIVER_REGISTRY);
}

function driverHomeCandidates(driver, homeDir) {
  const custom = typeof driver?.candidatePaths === 'function'
    ? driver.candidatePaths({ homeDir })
    : [];
  const candidates = [
    ...(Array.isArray(custom) ? custom : []),
    joinPath(homeDir, '.local', 'bin', driver.bin),
  ];
  return [...new Set(candidates.filter(Boolean))];
}

function joinPath(...parts) {
  return path.join(...parts);
}

export function resolveDriverBinary(driverOrId, { homeDir = os.homedir(), env = process.env } = {}) {
  const driver = typeof driverOrId === 'string' ? getDriver(driverOrId) : driverOrId;
  if (!driver?.bin || typeof driver.bin !== 'string') return '';
  for (const candidate of driverHomeCandidates(driver, homeDir)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // try the next candidate
    }
  }
  const seen = new Set();
  for (const dir of String(env?.PATH || '').split(path.delimiter).filter(Boolean)) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = joinPath(dir, driver.bin);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // try the next PATH entry
    }
  }
  return '';
}

export function resolveBinaryByBin(binName, options = {}) {
  const name = String(binName || '').trim();
  if (!name) return '';
  const driver = listDrivers().find((entry) => entry.bin === name);
  if (driver) return resolveDriverBinary(driver, options);
  const homeDir = options.homeDir || os.homedir();
  const local = joinPath(homeDir, '.local', 'bin', name);
  try {
    return fs.existsSync(local) ? local : '';
  } catch {
    return '';
  }
}

function defaultExecVersion(bin, versionArgs = ['--version'], homeDir = os.homedir()) {
  try {
    const resolvedBin = resolveBinaryByBin(bin, { homeDir, env: process.env }) || bin;
    const res = spawnSync(resolvedBin, versionArgs, {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) return { installed: false, version: null };
    const line = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
    return { installed: true, version: line || 'unknown' };
  } catch {
    return { installed: false, version: null };
  }
}

// 4RI Stratum-0 Drift Probe: compares live CLI versions against persisted baseline
// (`$HOME/.agent-governor/state/driver-versions.json`) and runs each driver's 0-token invariant checks.
export function probeAllDrivers({
  homeDir = os.homedir(),
  governorHome = resolveGovernorHome(),
  statePath = '',
  execVersion = defaultExecVersion,
  persistBaseline = false,
} = {}) {
  const effectiveStatePath = statePath || path.join(governorHome, 'state', 'driver-versions.json');
  let baseline = {};
  if (fs.existsSync(effectiveStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(effectiveStatePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.versions && typeof parsed.versions === 'object') {
        baseline = parsed.versions;
      }
    } catch {
      baseline = {};
    }
  }

  const results = {};
  const driftAlerts = [];
  const nextVersions = { ...baseline };

  for (const driver of listDrivers()) {
    const probed = execVersion(driver.bin, driver.versionArgs, homeDir);
    const prevVersion = typeof baseline[driver.id] === 'string' ? baseline[driver.id] : null;
    const versionChanged = Boolean(probed.installed && prevVersion && probed.version && prevVersion !== probed.version);
    let invariantIssues = [];
    if (probed.installed) {
      try {
        invariantIssues = driver.checkInvariants({ homeDir, governorHome, version: probed.version }) || [];
      } catch (err) {
        invariantIssues = [
          {
            code: `driver-invariant-error-${driver.id}`,
            severity: 'warn',
            message: `Driver "${driver.id}" invariant check threw: ${err?.message || String(err)}`,
            fix: `Inspect local config files for ${driver.id}.`,
          },
        ];
      }
    }

    if (probed.installed && probed.version) {
      nextVersions[driver.id] = probed.version;
    }

    if (versionChanged) {
      driftAlerts.push({
        id: `driver-version-drift-${driver.id}`,
        driver: driver.id,
        severity: 'warn',
        message: `Harness "${driver.id}" (${driver.bin}) upgraded from "${prevVersion}" to "${probed.version}". Verify CLI flags/tools before trusting unattended audits.`,
        fix: `Run a 1-word smoke test for ${driver.id} and update src/brain/drivers/${driver.id}.mjs if flags changed.`,
      });
    }
    for (const issue of invariantIssues) {
      driftAlerts.push({
        id: issue.code,
        driver: driver.id,
        severity: issue.severity || 'warn',
        message: issue.message,
        fix: issue.fix || '',
      });
    }

    results[driver.id] = {
      id: driver.id,
      family: driver.family,
      bin: driver.bin,
      installed: Boolean(probed.installed),
      version: probed.version,
      previousVersion: prevVersion,
      versionChanged,
      auditMode: driver.auditMode,
      invariantIssues,
    };
  }

  if (persistBaseline) {
    try {
      fs.mkdirSync(path.dirname(effectiveStatePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        effectiveStatePath,
        JSON.stringify({ updatedAt: new Date().toISOString(), versions: nextVersions }, null, 2) + '\n',
        { mode: 0o600 },
      );
    } catch {
      // non-fatal
    }
  }

  return {
    drivers: results,
    driftAlerts,
    statePath: effectiveStatePath,
  };
}
