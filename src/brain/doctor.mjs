// Stratum-0 live environment & harness readiness doctor (0 LLM tokens, Node >= 18).
// Designed to be consumed directly by humans, any LLM harness, and the Trasunto App / Metaharness UI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { adapterQuarantineState, isAdapterEligible, loadPolicy, resolveRoles } from './policy.mjs';
import { detectMinimaxPtcConflict, getAdapterContract, isAdapterAvailable, probeAdapterQuota } from './adapters.mjs';
import { councilProviderReadiness } from './council-preflight.mjs';
import { inferFamilyFromModel, resolveModelForAdapter } from './models.mjs';
import { isCircuitOpen, loadHealth } from './health.mjs';
import { lockStatus } from './coordinator.mjs';
import { getCommitmentsSummary } from './commitments.mjs';
import { probeAllDrivers } from './drivers/index.mjs';

export const DOCTOR_SCHEMA_VERSION = '1.0.0';

function probePidAlive(rawPid) {
  const pid = Number(rawPid);
  if (!Number.isInteger(pid) || pid <= 0) return null; // invalid/missing PID
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true; // alive, owned by another user
    return false; // ESRCH or dead
  }
}

function inspectRepo(repoRoot) {
  const dir = path.resolve(repoRoot || process.cwd());
  if (!fs.existsSync(dir)) {
    return { isGit: false, missing: true, root: dir, branch: '', headShort: '', dirtyCount: 0, lock: null };
  }
  const run = (args) => {
    const res = spawnSync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, ...args],
      { encoding: 'utf8', timeout: 3000 },
    );
    return { status: res.status, stdout: String(res.stdout || '').trim(), stderr: String(res.stderr || '').trim(), error: res.error };
  };
  const topRes = run(['rev-parse', '--show-toplevel']);
  if (topRes.status !== 0 || !topRes.stdout) {
    const notRepo = topRes.status === 128 && /not a git repository/i.test(topRes.stderr);
    return {
      isGit: false,
      missing: false,
      gitError: notRepo ? '' : (topRes.error?.message || topRes.stderr || `git exited ${topRes.status}`),
      root: dir,
      branch: '',
      headShort: '',
      dirtyCount: 0,
      lock: null,
    };
  }
  const top = topRes.stdout;
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']).stdout;
  const headShort = run(['rev-parse', '--short', 'HEAD']).stdout;
  const statusOut = run(['status', '--porcelain']).stdout;
  const statusLines = statusOut ? statusOut.split(/\r?\n/).filter(Boolean) : [];
  let lock = null;
  try {
    const info = lockStatus(top);
    if (info) {
      const pidAlive = probePidAlive(info.pid);
      lock = { ...info, pidAlive };
    }
  } catch (err) {
    lock = { unreadable: true, error: String(err?.message || err) };
  }
  return {
    isGit: true,
    missing: false,
    gitError: '',
    root: top,
    branch,
    headShort,
    dirtyCount: statusLines.length,
    lock,
  };
}

function isInsideDir(target, base) {
  let t = path.resolve(target || '');
  let b = path.resolve(base || '');
  try { t = fs.realpathSync(t); } catch {}
  try { b = fs.realpathSync(b); } catch {}
  return t === b || t.startsWith(b + path.sep);
}

function inspectMinimaxHook(homeDir) {
  const hooksFile = path.join(homeDir, '.minimax', 'hooks.json');
  if (!fs.existsSync(hooksFile)) return { exists: false, enabled: false, path: hooksFile };
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    return { exists: true, enabled: parsed?.enabled === true, path: hooksFile };
  } catch {
    return { exists: true, enabled: false, corrupt: true, path: hooksFile };
  }
}

export function runBrainDoctor({ cwd = process.cwd(), repoRoot = '' } = {}) {
  const homeDir = os.homedir();
  const effectiveCwd = path.resolve(cwd || process.cwd());
  const effectiveRepoRoot = path.resolve(repoRoot || effectiveCwd);
  const checks = [];
  const addCheck = (id, severity, message, fix = '') => {
    checks.push({ id, severity, message, fix });
  };

  let policy;
  try {
    policy = loadPolicy(effectiveRepoRoot);
  } catch (err) {
    addCheck(
      'policy-invalid',
      'block',
      `Failed to load policy: ${err?.message || String(err)}`,
      'Fix or reset ~/.agent-governor/policy.json and re-run `agent-governor brain doctor`.',
    );
    const report = {
      schemaVersion: DOCTOR_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      status: 'BLOCKED',
      cwd: effectiveCwd,
      roles: { executor: null, auditor: null, arbiter: null, minIndependentVerifiers: 2 },
      availableVerifierFamilies: [],
      adapters: {},
      repo: inspectRepo(effectiveRepoRoot),
      openLoops: { openCount: 0, ids: [], top: [] },
      checks,
    };
    report.prompt = formatDoctorPrompt(report);
    return report;
  }

  const health = loadHealth();
  const resolved = resolveRoles(policy, { health, isAvailable: isAdapterAvailable });
  const repo = inspectRepo(effectiveRepoRoot);

  if (repo.missing) {
    addCheck(
      'repo-missing',
      'block',
      `Target repository path does not exist: ${repo.root}`,
      'Pass an existing directory to `--repo <path>`.',
    );
  } else if (repo.gitError) {
    addCheck(
      'repo-git-error',
      'warn',
      `Git inspection failed for ${repo.root}: ${repo.gitError}`,
      'Verify git installation and directory permissions / safe.directory.',
    );
  }

  // Adapter matrix aligned with policy.mjs isAdapterEligible + inferFamilyFromModel
  const adapters = {};
  const availableVerifierFamilies = new Set();
  const activeIds = Array.isArray(policy.activeAdapters) ? policy.activeAdapters : Object.keys(policy.adapters || {});
  const execId = policy.roles?.executor || 'antigravity';
  const execSpec = policy.adapters?.[execId];
  const execModel = execSpec ? resolveModelForAdapter(execSpec, 'frontier') : { model: '' };
  const execFamily = execSpec
    ? String(inferFamilyFromModel(execModel.model, execSpec.family) || '').trim().toLowerCase()
    : '';

  for (const id of Object.keys(policy.adapters || {})) {
    const spec = policy.adapters[id];
    const enabled = activeIds.includes(id) && spec?.enabled !== false;
    const available = isAdapterAvailable(id, spec);
    const circuitOpen = Boolean(health && isCircuitOpen(health, id));
    const contract = getAdapterContract(spec);
    const resolvedModel = resolveModelForAdapter(spec, 'frontier');
    const effectiveFamily = String(inferFamilyFromModel(resolvedModel.model, spec?.family) || '').trim().toLowerCase();
    const eligibleVerifier = isAdapterEligible(policy, id, { requireWrite: false, isAvailable: isAdapterAvailable }).ok;
    const entry = health?.adapters?.[id] || {};
    const quarantine = adapterQuarantineState(health, id);
    const quota = probeAdapterQuota(id, spec);
    const readiness = councilProviderReadiness({
      enabled,
      available,
      circuitOpen,
      quarantined: Boolean(quarantine.quarantined),
      entry,
      quota,
    });
    adapters[id] = {
      enabled,
      available,
      circuitOpen,
      family: effectiveFamily || spec?.family || 'unknown',
      costTier: spec?.costTier || 'unknown',
      contract,
      quota,
      lastErrorClass: entry.lastErrorClass || null,
      ready: readiness.ready,
      readinessReason: readiness.reason,
    };
    if (eligibleVerifier && !circuitOpen && readiness.ready && effectiveFamily && effectiveFamily !== execFamily && id !== execId) {
      availableVerifierFamilies.add(effectiveFamily);
    }
  }

  // Executor eligibility check (matches requireWrite in resolveRoles)
  const execCheck = isAdapterEligible(policy, execId, { requireWrite: true, isAvailable: isAdapterAvailable });
  if (!execCheck.ok) {
    addCheck(
      'executor-unavailable',
      'block',
      `Active executor "${execId}" is not eligible: ${execCheck.reason}.`,
      'Switch to an available write-capable executor with `agent-governor brain use-executor <adapter>`.',
    );
  } else if (adapters[execId]?.circuitOpen) {
    addCheck(
      'executor-circuit-open',
      'warn',
      `Active executor "${execId}" has an open health circuit.`,
      'Run `agent-governor brain health` or switch executor with `agent-governor brain use-executor <adapter>`.',
    );
  } else {
    addCheck('executor-available', 'ok', `Active executor "${execId}" (${execFamily || 'unknown'}) is available.`);
  }

  // Quorum check
  const minVerifiers = Number(policy.quorum?.minIndependentVerifiers || 2);
  if (availableVerifierFamilies.size < minVerifiers) {
    addCheck(
      'quorum-insufficient',
      'warn',
      `Only ${availableVerifierFamilies.size}/${minVerifiers} independent verifier families are available with closed circuits.`,
      'Check adapter logins/quotas (`agent-governor brain health`) or enable another family.',
    );
  } else {
    addCheck(
      'quorum-ok',
      'ok',
      `${availableVerifierFamilies.size} independent verifier families ready (minimum ${minVerifiers}).`,
    );
  }

  // MiniMax Desktop / CLI checks
  const ptc = detectMinimaxPtcConflict({
    configPath: process.env.MINIMAX_CONFIG_PATH || path.join(homeDir, '.minimax', 'config.yaml'),
    env: process.env,
  });
  if (ptc.conflict) {
    addCheck(
      'minimax-ptc-conflict',
      'block',
      ptc.message,
      `Set beta.ptc: false in ${ptc.configPath} or launch CLI with mcode --no-ptc.`,
    );
  } else {
    addCheck('minimax-ptc-ok', 'ok', 'No MiniMax PTC vs MINIMAX_STRICT_NO_PTC conflict detected.');
  }

  const minimaxDir = path.join(homeDir, '.minimax');
  if (isInsideDir(effectiveCwd, minimaxDir)) {
    addCheck(
      'minimax-internal-cwd',
      'warn',
      `Current working directory (${effectiveCwd}) is inside ${minimaxDir}. MiniMax Desktop blocks relative paths resolved against its internal session directory.`,
      'Open the target repository directly as the project folder (or use absolute paths).',
    );
  }

  const mmHook = inspectMinimaxHook(homeDir);
  if (!mmHook.exists || !mmHook.enabled) {
    addCheck(
      'minimax-hook-missing',
      'warn',
      mmHook.exists
        ? `MiniMax hook file exists (${mmHook.path}) but is disabled or corrupt.`
        : `MiniMax hook file not found (${mmHook.path}).`,
      'Wire MiniMax hooks with `enabled: true` before using MiniMax as Primary Orchestrator.',
    );
  }

  // Writer lock check using coordinator.mjs lockStatus() shape (token = filename)
  if (repo.lock) {
    if (repo.lock.unreadable || repo.lock.pidAlive === null) {
      addCheck(
        'writer-lock-unreadable',
        'warn',
        `writer.lock exists but owner/PID metadata is invalid or unreadable${repo.lock.error ? ` (${repo.lock.error})` : ''}.`,
        'Inspect with `agent-governor brain lock-status`.',
      );
    } else if (repo.lock.pidAlive === false) {
      addCheck(
        'writer-lock-orphaned',
        'warn',
        `Orphaned writer.lock held by ${repo.lock.owner || 'unknown'} (dead PID ${repo.lock.pid}).`,
        `After confirming no active writers, run: agent-governor brain recover ${repo.lock.token} --writers-stopped`,
      );
    } else {
      addCheck('writer-lock-active', 'ok', `Active writer.lock held by ${repo.lock.owner || 'unknown'} (PID ${repo.lock.pid}).`);
    }
  }

  // Open loops
  let openLoops = { openCount: 0, ids: [], top: [] };
  try {
    const summary = getCommitmentsSummary();
    const open = Array.isArray(summary.open) ? summary.open : [];
    openLoops = {
      openCount: Number(summary.openCount || open.length),
      ids: open.slice(0, 5).map((e) => e.id),
      top: open.slice(0, 5).map((e) => ({ id: e.id, title: e.title })),
    };
  } catch {
    // non-fatal
  }

  // Harness 3RI drivers + 4RI version/invariant drift probe (0 tokens)
  let drivers = {};
  try {
    const probed = probeAllDrivers({ homeDir, persistBaseline: true });
    drivers = probed.drivers;
    for (const alert of probed.driftAlerts) {
      addCheck(alert.id, alert.severity || 'warn', alert.message, alert.fix || '');
    }
  } catch {
    // non-fatal
  }

  const hasBlock = checks.some((c) => c.severity === 'block');
  const hasWarn = checks.some((c) => c.severity === 'warn');
  const status = hasBlock ? 'BLOCKED' : hasWarn ? 'WARN' : 'READY';

  const report = {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    status,
    cwd: effectiveCwd,
    roles: {
      executor: execId,
      auditor: resolved.auditor?.id || policy.roles?.auditor || null,
      arbiter: resolved.arbiter?.id || policy.roles?.arbiter || null,
      minIndependentVerifiers: minVerifiers,
    },
    availableVerifierFamilies: [...availableVerifierFamilies].sort(),
    adapters,
    drivers,
    repo,
    openLoops,
    checks,
  };
  report.prompt = formatDoctorPrompt(report);
  return report;
}

export function formatDoctorPrompt(report) {
  const r = report || {};
  const issues = (r.checks || []).filter((c) => c.severity === 'block' || c.severity === 'warn');
  const lines = [
    `# Live Harness Briefing (status: ${r.status || 'UNKNOWN'})`,
    `Read \`docs/HARNESS_CONTRACT.md\` before substantive edits. Do NOT rely on old transcripts.`,
    '',
    `- **Active Roles:** executor=\`${r.roles?.executor || 'none'}\`, auditor=\`${r.roles?.auditor || 'none'}\`, arbiter=\`${r.roles?.arbiter || 'none'}\` (quorum >= ${r.roles?.minIndependentVerifiers || 2} independent families; ready: ${(r.availableVerifierFamilies || []).join(', ') || 'none'})`,
    `- **Repo:** ${r.repo?.isGit ? `\`${r.repo.root}\` (branch \`${r.repo.branch}\`, HEAD \`${r.repo.headShort}\`, dirty=${r.repo.dirtyCount})` : `non-git (\`${r.cwd}\`)`}`,
    `- **Open Loops:** ${r.openLoops?.openCount ?? 0}${(r.openLoops?.ids || []).length ? ` (${r.openLoops.ids.join(', ')})` : ''}`,
    '- **Hard Rules:** Stratum-0 first (`agent-governor check --repo .`, 0 tokens) · one writer per worktree · **Round Cap <= 2** (freeze & escalate 3 options to human on 2nd reject) · end substantive replies with `> **Brain Coordinator:** ...`.',
  ];
  if (issues.length > 0) {
    lines.push('', '## Active Preflight Findings');
    for (const c of issues) {
      lines.push(`- **[${c.severity.toUpperCase()}] \`${c.id}\`:** ${c.message}${c.fix ? ` Fix: ${c.fix}` : ''}`);
    }
  }
  return lines.join('\n');
}
