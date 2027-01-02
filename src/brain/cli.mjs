import {
  acceptHandoff,
  acquireWriter,
  buildPlainWorkspaceManifest,
  finishHandoff,
  handoff,
  initPlainWorkspaceBaseline,
  transferLedgerOwner,
  lockStatus,
  parseDiskLock,
  project,
  recoverControlLock,
  releaseWriter,
  revision,
  saveCheckpoint,
  verifyPlainWorkspaceBaseline,
} from './coordinator.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GLOBAL_POLICY_PATH, adapterQuarantineState, defaultPolicy, getEconomicRoutingAdvice, isAdapterEligible, isAdapterEnabled, loadPolicy, readOperatorPolicy, resolveRoles, savePolicy } from './policy.mjs';
import { addCommitment, closeCommitment, getCommitmentsSummary } from './commitments.mjs';
import { detectMinimaxPtcConflict, getAdapterContract, invokeAdapter, isAdapterAvailable, probeAdapterQuota, terminateActiveSubprocesses } from './adapters.mjs';
import { runBrainDoctor } from './doctor.mjs';
import { inferFamilyFromModel, listResolvedModels, resolveModelForAdapter } from './models.mjs';
import { classifyTaskTier, deriveAuditObligation, isCouncilEligibleAdapter, evaluateGovernanceCouncilGate } from './task-router.mjs';
import { writeAtomicAuditReceipt } from '../hooks/brain-coordinator-state.mjs';
import { extractCouncilClaims, evaluateSynthesisCoverage } from './council-coverage.mjs';
import { evaluateShadowRuleGraduation, isShadowDecisionHistoryWithinBudget } from '../hooks/shadow-router.mjs';
import { buildScorecard, formatScorecardText } from '../hooks/shadow-scorecard.mjs';
import { isCircuitOpen, loadHealth, recordFailure, recordSuccess, resetAdapterHealth, resolveGovernorHome, summarizeHealth } from './health.mjs';
import { buildCapsule } from './capsule.mjs';
import { checkBackpackBudget } from './budget.mjs';
import { runCapabilityRadar } from './radar.mjs';
import { clearQuotaGovernorAdapter, recordQuotaInvalidation } from './quota-governor.mjs';
import {
  buildHostState,
  clearAdapterQuota,
  evaluateHostAlerts,
  loadCachedHostState,
  refreshHostState,
  setAdapterQuota,
} from './host-state.mjs';
import {
  buildConversationIndex,
  getConversationIndexStats,
  queryRouterMemory,
  resetConversationIndex,
  searchConversationIndex,
} from './conversation-index.mjs';
import {
  DEFAULT_DEVIATIONS_LEDGER,
  DEFAULT_MEMBER_TIERS,
  appendDeviationsLedger,
  buildSymmetricEnvelope,
  verifySymmetricEnvelope,
  readDeviationsLedger,
} from './symmetric.mjs';
import { executeRelay } from './relay.mjs';
import { appendTaskEvent } from './task-ledger.mjs';
import { buildEmpiricalLeaderboard, buildFallbackOrder } from './via-negativa.mjs';
import { runCanaryCorpus } from './canary.mjs';
import { probeAllDrivers } from './drivers/index.mjs';

// The family of the session that invoked this CLI. A MiniMax Code session exports its own app
// markers into every tool call it runs, so an audit that fails over to MiniMax from a MiniMax
// session is a self-audit even when the checkpoint belongs to another family.
function callerFamily(env = process.env) {
  const explicit = String(env.BRAIN_CALLER_FAMILY || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (String(env.MCODE_APP_SCHEME || '').trim().toLowerCase() === 'minimax') return 'minimax';
  if (String(env.__CFBundleIdentifier || '').trim().toLowerCase() === 'com.minimax.agent') return 'minimax';
  return '';
}

// True only when the caller proves it owns the active audit lock: exact writer token,
// or an explicit caller family/origin whose ledger owner matches the ticket. Unknown
// callers fail closed; never infer ownership from policy.roles.executor alone.
export function isOwnAuditWriterLock(activeWriter, env = process.env) {
  if (!activeWriter) return false;
  const envToken = String(env.BRAIN_WRITER_TOKEN || env.TRASUNTO_WRITER_TOKEN || '').trim();
  if (envToken && activeWriter.token === envToken) return true;
  // The lock may be held by this very process tree (for example `brain resume` holds the
  // executor's lock and launches the executor that then requests an audit). A lock owner
  // that is self or an ancestor is owned execution context, not a foreign writer.
  if (isSelfProcessOrAncestor(activeWriter.pid) || isSelfProcessOrAncestor(activeWriter.hostPid)) return true;
  const ownerByFamily = {
    minimax: 'MINIMAX',
    mcode: 'MINIMAX',
    dsh: 'DEEPSEEK',
    deepseek: 'DEEPSEEK',
    codex: 'CODEX',
    openai: 'CODEX',
    antigravity: 'GEMINI',
    gemini: 'GEMINI',
    'mistral-vibe': 'MISTRAL',
    mistral: 'MISTRAL',
    'glm-vibe': 'ZAI',
    zai: 'ZAI',
    glm: 'ZAI',
    kimi: 'KIMI',
    moonshot: 'KIMI',
  };
  const rawCaller = callerFamily(env) || String(env.DUAL_BRAIN_ORIGIN || '').trim().toLowerCase();
  const callerFam = rawCaller === 'mcode' ? 'minimax' : rawCaller;
  const expectedOwner = ownerByFamily[callerFam] || '';
  return Boolean(expectedOwner && String(activeWriter.owner || '').toUpperCase() === expectedOwner);
}

export function saveEmpiricalLeaderboardSnapshot(board, { outputPath = '' } = {}) {
  if (!board || typeof board !== 'object' || !Array.isArray(board.overall)) {
    throw new Error('INVALID_LEADERBOARD_SNAPSHOT');
  }
  const outPath = outputPath || join(resolveGovernorHome(), 'leaderboard.json');
  mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
  const tmp = `${outPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(board, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(tmp, outPath);
    return outPath;
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function isSelfProcessOrAncestor(pid) {
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 1) return false;
  if (target === process.pid) return true;
  if (process.platform === 'win32') return false;
  let cur = process.ppid;
  for (let hop = 0; hop < 12; hop += 1) {
    if (cur === target) return true;
    if (!Number.isSafeInteger(cur) || cur <= 1) return false;
    const res = spawnSync('ps', ['-o', 'ppid=', '-p', String(cur)], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (res.status !== 0 || !res.stdout) return false;
    const parent = Number(String(res.stdout).trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(parent) || parent <= 1) return false;
    cur = parent;
  }
  return false;
}

function extractAuditVerdict(output, family = '') {
  const text = String(output || '');
  // The minimax adapter renders exactly one authoritative verdict line and never lets prose become a
  // verdict, so a [P0]/[P1] mentioned in its summary must not turn that line into a block: the ledger
  // would erase the quorum while the tracker credits the vote. Every other family keeps the
  // fail-closed prose heuristic.
  const normalizedFamily = /^(?:minimax|mcode)$/i.test(String(family || '').trim());
  const re = /(?:^|\n)\s*(?:\*{0,2})(?:VERDICT|VEREDICTO)(?:\*{0,2}):\s*(?:\*{0,2})\s*(PASS|APPROVE|APPROVED|APROBADO|OK|REJECT|RECHAZADO|BLOCK|BLOQUEADO|FAIL|FALLO|REQUEST_CHANGES|SOLICITAR\s+CAMBIOS|CAMBIOS\s+REQUERIDOS)(?:\*{0,2})\s*\.?\s*(?=\n|$)/gi;
  const matches = [...text.matchAll(re)];
  if (matches.length > 0) {
    for (const m of matches) {
      const raw = m[1].toUpperCase().replace(/\s+/g, '_');
      if (!['PASS', 'APPROVE', 'APPROVED', 'APROBADO', 'OK'].includes(raw)) {
        return 'REJECT';
      }
    }
    if (!normalizedFamily && /\[P[01]\]/i.test(text)) return 'BLOCK';
    return 'PASS';
  }
  // An explicit non-verdict line is final for the normalized minimax adapter only: the [P0]/[P1]
  // heuristic must never turn its unparsed or inconclusive review into a block (a mention of an
  // already fixed finding is not a veto). Every other family keeps the fail-closed heuristic.
  if (normalizedFamily && /(?:^|\n)\s*(?:#{1,6}\s*|[-*+]\s*)?(?:\*{0,2})(?:VERDICT|VEREDICTO):\s*(?:\*{0,2})\s*(?:UNPARSED|NO\s+EVALUADO|NO\s+EVALUATED|INCOMPLETE|INCOMPLETO|SKIPPED|UNKNOWN|DESCONOCIDO)\b/i.test(text)) {
    return 'UNPARSED';
  }
  if (!normalizedFamily && /\[P[01]\]/i.test(text)) return 'BLOCK';
  return 'UNPARSED';
}

function deriveTaskId({ explicit = '', prior = '', objective = '', task = '', revisionHash = '' } = {}) {
  if (explicit) return String(explicit).trim();
  if (prior) return String(prior).trim();
  const seed = `${objective || ''}\n${task || ''}`.trim();
  if (seed) return `task-${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
  if (revisionHash) return `rev-${String(revisionHash).slice(0, 12)}`;
  return 'task-unknown';
}

function safeAppendTaskEvent(ledgerPath, event) {
  try {
    appendTaskEvent(ledgerPath, event);
  } catch (err) {
    process.stderr.write(`[agent-governor] task-ledger append warning: ${err?.message || String(err)}\n`);
  }
}

const BOOLEAN_FLAGS = new Set(['blind', 'symmetric', 'verify', 'dry-run', 'writers-stopped', 'control-lock', 'save', 'prune', 'cached', 'no-preflight', 'read-only', 'json', 'all-repos', 'allow-non-git', 'init-baseline', 'enforce-coverage', 'ack-parse-errors']);
const MULTI_FLAGS = new Set(['target']);

// P4: no textual verdict contract is injected any more: `mcode exec review` ignores an appended
// instruction and a global --append-system-prompt breaks it, so the verdict is read from the
// structured review.result that --output-format json returns.

function stringFlag(flags, name) {
  const val = flags[name];
  if (val === undefined) return undefined;
  if (val === true || typeof val !== 'string' || !val.trim()) {
    throw new Error(`MISSING_FLAG_VALUE:--${name}`);
  }
  return val;
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const raw = a.slice(2);
      const eqIdx = raw.indexOf('=');
      if (eqIdx !== -1) {
        const key = raw.slice(0, eqIdx);
        const val = raw.slice(eqIdx + 1);
        const parsedVal = BOOLEAN_FLAGS.has(key) ? val !== 'false' && val !== '0' : val;
        if (MULTI_FLAGS.has(key)) {
          if (!String(parsedVal).trim()) throw new Error(`MISSING_FLAG_VALUE:--${key}`);
          flags[key] = [...(Array.isArray(flags[key]) ? flags[key] : []), parsedVal];
        } else {
          flags[key] = parsedVal;
        }
        continue;
      }
      const key = raw;
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
        flags[key] = MULTI_FLAGS.has(key)
          ? [...(Array.isArray(flags[key]) ? flags[key] : []), next]
          : next;
        i += 1;
      } else if (MULTI_FLAGS.has(key)) {
        // F01: reject valueless multi-flags (e.g. `--target --target README.md`) instead of wiping accumulated paths.
        throw new Error(`MISSING_FLAG_VALUE:--${key}`);
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

export function buildAuditHeadCommitFallback(root, { maxDiffBytes = 24 * 1024 } = {}) {
  try {
    const statRes = spawnSync('git', ['-C', root, 'show', '--stat', '--format=commit %H%n%s', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    if (statRes.status !== 0 || !String(statRes.stdout || '').trim()) return null;
    const diffRes = spawnSync('git', ['-C', root, 'show', '--format=', '--no-color', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    let diff = diffRes.status === 0 ? String(diffRes.stdout || '').trimEnd() : '';
    if (Buffer.byteLength(diff, 'utf8') > maxDiffBytes) {
      diff = `${Buffer.from(diff, 'utf8').subarray(0, maxDiffBytes).toString('utf8')}\n...[truncated]`;
    }
    return {
      head_commit_stat: String(statRes.stdout || '').trimEnd(),
      head_commit_diff: diff,
    };
  } catch {
    return null;
  }
}

export function diagnosePreSkippedAdapter(
  requested,
  chosenId,
  { policy = {}, health = {}, forbidFamilies = [], isAvailable = isAdapterAvailable } = {},
) {
  const req = String(requested || '').trim();
  if (!req || req === chosenId) return null;
  const spec = policy?.adapters?.[req];
  if (!spec) {
    return { adapter: req, errorClass: 'UNKNOWN_ADAPTER', skippedBeforeRun: true };
  }
  if (spec.enabled === false) {
    return { adapter: req, errorClass: 'ADAPTER_DISABLED', skippedBeforeRun: true };
  }
  const fam = String(spec.effectiveFamily || spec.family || '').trim().toLowerCase();
  if (fam && Array.isArray(forbidFamilies) && forbidFamilies.map((f) => String(f || '').toLowerCase()).includes(fam)) {
    return { adapter: req, errorClass: 'FORBIDDEN_SAME_FAMILY', skippedBeforeRun: true };
  }
  if (!isAvailable(spec)) {
    return { adapter: req, errorClass: 'ADAPTER_UNAVAILABLE', skippedBeforeRun: true };
  }
  const h = health?.adapters?.[req];
  if (h?.circuitOpenUntil && Date.parse(h.circuitOpenUntil) > Date.now()) {
    return {
      adapter: req,
      errorClass: `CIRCUIT_OPEN:${h.lastErrorClass || 'UNKNOWN'}`,
      circuitOpenUntil: h.circuitOpenUntil,
      skippedBeforeRun: true,
    };
  }
  return { adapter: req, errorClass: 'ROUTER_PREEMPTED', skippedBeforeRun: true };
}

async function runWithFallback(
  policy,
  roleName,
  {
    exclude = [],
    executorOverride = '',
    auditorOverride = '',
    arbiterOverride = '',
    forbidAuditorFamilies = [],
    forbidArbiterFamilies = [],
    tier = 'frontier',
    rev = '',
  },
  runner,
) {
  const tried = [...exclude];
  const failures = [];
  while (true) {
    const health = loadHealth();
    const roles = resolveRoles(policy, {
      executorOverride,
      auditorOverride,
      arbiterOverride,
      forbidAuditorFamilies,
      forbidArbiterFamilies,
      tier,
      health,
      exclude: tried,
      isAvailable: isAdapterAvailable,
    });
    const chosen = roles[roleName];
    if (!chosen?.id || !chosen.spec) {
      const err = new Error(`No eligible ${roleName} available (tried: ${tried.join(', ') || 'none'})`);
      err.all4RUnavailable = true;
      err.failures = failures;
      throw err;
    }
    if (tried.length === exclude.length) {
      const requestedOverride =
        roleName === 'auditor' ? auditorOverride : roleName === 'executor' ? executorOverride : arbiterOverride;
      const preSkip = diagnosePreSkippedAdapter(requestedOverride, chosen.id, {
        policy,
        health,
        forbidFamilies: roleName === 'auditor' ? forbidAuditorFamilies : roleName === 'arbiter' ? forbidArbiterFamilies : [],
        isAvailable: isAdapterAvailable,
      });
      if (preSkip) failures.push(preSkip);
    }
    try {
      const output = await runner(chosen.id, chosen.spec, roles);
      recordSuccess(chosen.id);
      return { id: chosen.id, spec: chosen.spec, output, roles, failures };
    } catch (error) {
      if (error?.notProviderFailure === true) {
        // The request was incompatible with this adapter, not a provider failure: it must not open
        // the circuit that would exclude the family from the next compatible audit.
        failures.push({ adapter: chosen.id, errorClass: error.errorClass || 'UNSUPPORTED_REQUEST', promoteTo3R: false });
      } else {
        const recorded = recordFailure(chosen.id, error.message, {
          errorClass: error.errorClass,
          revision: rev,
        });
        failures.push({
          adapter: chosen.id,
          errorClass: recorded.errorClass,
          windowHint: recorded.windowHint || null,
          refreshAt: recorded.refreshAt || null,
          promoteTo3R: recorded.promoteTo3R,
        });
      }
      if (error.quotaExhausted || error.failoverEligible) {
        tried.push(chosen.id);
        continue;
      }
      throw error;
    }
  }
}

const NOOP_FLAGS = new Set(['--help', '-h', '--version', '-V']);

function findNoopFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    // A no-op flag is always an option: a value that looks like one is skipped below and never
    // reached here, so a leading --help can never be swallowed as another flag's value.
    if (NOOP_FLAGS.has(a)) return a;
    if (a.startsWith('--') && !a.includes('=')) {
      const key = a.slice(2);
      const next = args[i + 1];
      // Mirror parseFlags: only a non-boolean option consumes the next element, so a boolean
      // flag such as --verify never swallows the argument that follows it.
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
        i += 1;
        continue;
      }
    }
  }
  return undefined;
}

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

function printBrainHelp() {
  console.log(
    [
      'Usage: agent-governor brain <action> [options]',
      '',
      'Actions:',
      '  status | capsule | context | audit | council | arbitrate | resume | lock-status | recover',
      '  models | route | health | policy | use-executor | join | classify | leaderboard | conformance | doctor | commitments | budget | radar | relay | deviations',
      '  host-state | index',
      '',
      'No-op flags (never invoke an adapter, never run an audit):',
      '  --help, -h      print this help and exit',
      '  --version, -V   print the agent-governor version and exit',
    ].join('\n'),
  );
}

export async function runBrainCli(argv = process.argv.slice(2)) {
  // P6: --help/-h/--version must never execute anything, in any subcommand.
  const noopFlag = findNoopFlag(argv);
  if (noopFlag) {
    if (noopFlag === '--version' || noopFlag === '-V') console.log(readVersion());
    else printBrainHelp();
    return;
  }
  const [action, ...rest] = argv;
  const { flags, positional } = parseFlags(rest);

  if (action === 'conformance') {
    const provider = String(stringFlag(flags, 'provider') || positional[0] || '').trim().toLowerCase();
    if (!provider || !/^[a-z][a-z0-9._-]*$/.test(provider) || Object.hasOwn(Object.prototype, provider)) {
      throw new Error('Usage: agent-governor brain conformance --provider <id> [--file <conformance.json>] [--json]');
    }
    const selfcheckCandidates = [
      process.env.TRASUNTO_SELFCHECK_ROOT,
      join(homedir(), 'Trasunto', 'platform', 'trasunto-selfcheck'),
      join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'trasunto-selfcheck'),
    ].filter(Boolean);
    const selfcheck = selfcheckCandidates.find((d) => existsSync(join(d, 'src', 'conformance.mjs'))) || '';
    if (!selfcheck) {
      throw new Error('CONFORMANCE_RUNNER_NOT_FOUND: set TRASUNTO_SELFCHECK_ROOT or install trasunto-selfcheck.');
    }
    const file = stringFlag(flags, 'file') || join(selfcheck, 'conformance', `${provider}.json`);
    if (!existsSync(file)) {
      throw new Error(`CONFORMANCE_SPEC_NOT_FOUND: ${file}`);
    }
    const runner = join(selfcheck, 'src', 'conformance.mjs');
    const res = spawnSync(process.execPath, [runner, file, ...(flags.json ? ['--json'] : [])], {
      encoding: 'utf8',
      timeout: 120_000,
      env: process.env,
    });
    if (res.error || res.signal) {
      throw new Error(`CONFORMANCE_RUNNER_FAILED: ${res.error?.message || `signal ${res.signal}`}`);
    }
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exitCode = res.status ?? 1;
    return;
  }

  if (action === 'classify') {
    const repoFlag = stringFlag(flags, 'repo') || process.cwd();
    const promptFlag = stringFlag(flags, 'prompt') || positional.join(' ');
    const result = classifyTaskTier({ prompt: promptFlag, repoRoot: repoFlag });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (action === 'leaderboard') {
    const repoFlag = stringFlag(flags, 'repo');
    const domainFilter = stringFlag(flags, 'domain') || '';
    const optimizeFor = stringFlag(flags, 'optimize') === 'quality' ? 'quality' : 'efficiency';
    const halfLifeRaw = stringFlag(flags, 'half-life');
    const halfLifeDays = halfLifeRaw ? Number(halfLifeRaw) : undefined;
    if (halfLifeDays !== undefined && (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0)) {
      throw new Error('INVALID_HALF_LIFE: --half-life must be a positive number of days');
    }
    const driverScan = probeAllDrivers();
    const driverProbes = {};
    for (const [id, info] of Object.entries(driverScan?.drivers || {})) {
      driverProbes[id] = {
        installed: Boolean(info.installed),
        cliVersion: info.version || 'unknown',
        versionDrifted: Boolean(info.versionChanged),
        invariantsOk: !Array.isArray(info.invariantIssues) || !info.invariantIssues.some((i) => i.severity === 'error'),
      };
    }
    const board = buildEmpiricalLeaderboard({
      repoRoots: repoFlag ? [repoFlag] : [process.cwd()],
      allRepos: Boolean(flags['all-repos']),
      domainFilter,
      driverProbes,
      ...(halfLifeDays ? { halfLifeDays } : {}),
    });
    const fallbackOrder = buildFallbackOrder(board, domainFilter || 'security_governance', { optimizeFor });
    const output = { ...board, fallbackOrder };
    if (flags.save) {
      if (!flags['all-repos']) {
        // A cwd-scoped or single-repo board must never silently replace the global
        // all-repos empirical snapshot consumed by the pool.
        output.snapshotSaveError = 'SNAPSHOT_SAVE_REQUIRES_ALL_REPOS';
        process.stderr.write('[agent-governor] WARN leaderboard snapshot not saved: --save requires --all-repos\n');
      } else {
        try {
          saveEmpiricalLeaderboardSnapshot(output);
        } catch (err) {
          // --save is a convenience side effect: a write failure must not break the read path.
          process.stderr.write(`[agent-governor] WARN leaderboard snapshot not saved: ${err?.message || String(err)}\n`);
          output.snapshotSaveError = String(err?.message || err);
        }
      }
    }
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  if (action === 'join') {
    const targetId = String(positional[0] || stringFlag(flags, 'adapter') || '').trim().toLowerCase();
    if (!targetId || !/^[a-z][a-z0-9._-]*$/.test(targetId) || Object.hasOwn(Object.prototype, targetId)) {
      throw new Error('Usage: agent-governor brain join <adapter-id> [--family <family>] [--bin <binary>] [--read-only]');
    }
    const KNOWN_HARNESSES = {
      antigravity: { app: 'antigravity', family: 'google', ledgerOwner: 'GEMINI', costTier: 'subscription', write: true },
      codex: { app: 'codex', family: 'openai', ledgerOwner: 'CODEX', costTier: 'subscription', write: true },
      dsh: { app: 'dsh', family: 'deepseek', ledgerOwner: 'DEEPSEEK', costTier: 'api-low', write: true },
      minimax: { app: 'mcode', family: 'minimax', ledgerOwner: 'MINIMAX', costTier: 'subscription', write: true },
      'mistral-vibe': { app: 'vibe', family: 'mistral', ledgerOwner: 'MISTRAL', costTier: 'free-cli', write: false },
      'glm-vibe': { app: 'vibe', family: 'zai', ledgerOwner: 'ZAI', costTier: 'free-cli', write: false },
      claude: { app: 'claude', family: 'anthropic', ledgerOwner: 'CLAUDE', costTier: 'subscription', write: true },
      kimi: { app: 'kimi', family: 'moonshot', ledgerOwner: 'KIMI', costTier: 'subscription', write: true },
      ollama: { app: 'ollama', family: 'local-ollama', ledgerOwner: 'OLLAMA', costTier: 'free', write: false },
      mlx: { app: 'mlx', family: 'local-mlx', ledgerOwner: 'MLX', costTier: 'free', write: false },
    };
    const preset = KNOWN_HARNESSES[targetId] || null;
    const requestedApp = stringFlag(flags, 'app');
    const requestedFamily = stringFlag(flags, 'family');
    if (preset && requestedApp && requestedApp !== preset.app) {
      throw new Error(`PRESET_OVERRIDE_BLOCKED: known harness "${targetId}" uses built-in app "${preset.app}" (cannot override with --app ${requestedApp}).`);
    }
    if (preset && requestedFamily && requestedFamily.trim().toLowerCase() !== preset.family) {
      throw new Error(`PRESET_OVERRIDE_BLOCKED: known harness "${targetId}" belongs to family "${preset.family}" (cannot override with --family ${requestedFamily}).`);
    }
    if (requestedApp && !preset && requestedApp !== 'generic-cli') {
      throw new Error(
        `UNSUPPORTED_JOIN_APP: custom harness "${targetId}" must use --app generic-cli (built-in app "${requestedApp}" cannot be aliased under a different family or privacy boundary).`,
      );
    }
    const app = preset ? preset.app : 'generic-cli';
    const bin = stringFlag(flags, 'bin') || (preset ? undefined : targetId);
    const family = preset
      ? preset.family
      : String(stringFlag(flags, 'family') || '').trim().toLowerCase();
    if (!family || !/^[a-z][a-z0-9_-]*$/.test(family)) {
      throw new Error(`INVALID_FAMILY: provide --family <vendor-family> when joining custom harness "${targetId}".`);
    }
    const readOnly = flags['read-only'] === true || (preset && flags['read-only'] !== false ? !preset.write : false);
    const basePolicy = loadPolicy();
    const rawOp = readOperatorPolicy(GLOBAL_POLICY_PATH) || {};
    const existing = rawOp.adapters?.[targetId] && typeof rawOp.adapters[targetId] === 'object' ? rawOp.adapters[targetId] : null;
    const candidateSpec = {
      ...(existing || {}),
      app,
      ...(bin ? { bin } : {}),
      model: existing?.model || 'auto:frontier',
      standardModel: existing?.standardModel || 'auto:standard',
      reflexModel: existing?.reflexModel || 'auto:reflex',
      family,
      route: existing?.route || 'native-cli',
      ledgerOwner: existing?.ledgerOwner || preset?.ledgerOwner || targetId.toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
      costTier: existing?.costTier || preset?.costTier || 'subscription',
      privacy: existing?.privacy || 'local-cli',
      capabilities: {
        read: true,
        write: !readOnly,
        test: !readOnly,
        resume: !readOnly,
        auditOnly: readOnly,
      },
      enabled: true,
    };
    if (!isAdapterAvailable(targetId, candidateSpec)) {
      throw new Error(`HARNESS_BINARY_NOT_FOUND: executable for "${targetId}" (app=${app}${bin ? `, bin=${bin}` : ''}) was not found in PATH or $HOME/.local/bin.`);
    }
    const nextAdapters = { ...(rawOp.adapters || {}), [targetId]: candidateSpec };
    const activeSet = new Set(Array.isArray(rawOp.activeAdapters) ? rawOp.activeAdapters : basePolicy.activeAdapters);
    activeSet.add(targetId);
    const prevFallbacks = rawOp.roles?.fallbacks || basePolicy.roles?.fallbacks || {};
    const audFallbacks = [...new Set([...(prevFallbacks.auditor || []), targetId])];
    const execFallbacks = !readOnly
      ? [...new Set([...(prevFallbacks.executor || []), targetId])]
      : [...(prevFallbacks.executor || [])];
    const updated = {
      ...rawOp,
      version: rawOp.version || basePolicy.version || 2,
      activeAdapters: [...activeSet],
      roles: {
        ...(basePolicy.roles || {}),
        ...(rawOp.roles || {}),
        fallbacks: {
          ...prevFallbacks,
          executor: execFallbacks,
          auditor: audFallbacks,
        },
      },
      adapters: nextAdapters,
    };
    savePolicy(updated, GLOBAL_POLICY_PATH);
    const resolvedModels = {
      reflex: resolveModelForAdapter(candidateSpec, 'reflex'),
      standard: resolveModelForAdapter(candidateSpec, 'standard'),
      frontier: resolveModelForAdapter(candidateSpec, 'frontier'),
    };
    console.log(
      JSON.stringify(
        {
          joined: targetId,
          family,
          app,
          capabilities: candidateSpec.capabilities,
          resolvedModels,
          activeAdapters: updated.activeAdapters,
          roles: {
            executor: updated.roles.executor,
            auditor: updated.roles.auditor,
            arbiter: updated.roles.arbiter,
          },
          policyPath: GLOBAL_POLICY_PATH,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === 'doctor') {
    const repoFlag = stringFlag(flags, 'repo') || '';
    const cwdFlag = stringFlag(flags, 'cwd') || process.cwd();
    const report = runBrainDoctor({ cwd: cwdFlag, repoRoot: repoFlag || cwdFlag });
    if (flags.prompt) {
      console.log(report.prompt);
    } else {
      console.log(JSON.stringify(report, null, 2));
    }
    if (report.status === 'BLOCKED') process.exitCode = 2;
    return;
  }

  if (action === 'models') {
    console.log(JSON.stringify(listResolvedModels(loadPolicy()), null, 2));
    return;
  }

  if (action === 'canary') {
    const repoFlag = stringFlag(flags, 'repo') || process.cwd();
    const live = Boolean(flags.live);
    const tierFlag = stringFlag(flags, 'tier') || 'reflex';
    const adaptersRaw = stringFlag(flags, 'adapters') || '';
    const adaptersList = adaptersRaw
      ? adaptersRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : null;
    const noPersist = Boolean(flags['no-persist']);
    const report = await runCanaryCorpus({
      repoRoot: repoFlag,
      live,
      adapters: adaptersList,
      tier: tierFlag,
      persist: !noPersist,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'FAIL') process.exitCode = 1;
    return;
  }

  if (action === 'route') {
    const state = buildHostState();
    const driverScan = probeAllDrivers();
    const driverProbes = {};
    for (const [id, info] of Object.entries(driverScan?.drivers || {})) {
      driverProbes[id] = {
        installed: Boolean(info.installed),
        cliVersion: info.version || 'unknown',
        versionDrifted: Boolean(info.versionChanged),
        invariantsOk: !Array.isArray(info.invariantIssues) || !info.invariantIssues.some((i) => i.severity === 'error'),
      };
    }
    const board = buildEmpiricalLeaderboard({ repoRoots: [process.cwd()], driverProbes });
    const empiricalFallback = buildFallbackOrder(board, 'security_governance', { optimizeFor: 'efficiency' });
    // `route` is a read-only view. The all-repos `leaderboard --save` command is the
    // single authoritative writer of the empirical snapshot; saving a cwd-scoped board
    // here would silently overwrite the global empirical evidence.
    console.log(
      JSON.stringify(
        {
          ...state.routing,
          empiricalFallback,
          updatedAt: state.updatedAt,
          offPeak: state.offPeak,
          alerts: state.alerts,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === 'host-state') {
    const sub = positional[0] || 'show';
    if (sub === 'refresh') {
      const state = refreshHostState();
      console.log(JSON.stringify(state, null, 2));
      return;
    }
    if (sub === 'set-quota') {
      const adapterId = positional[1] || '';
      if (!adapterId) {
        throw new Error(
          'Usage: agent-governor brain host-state set-quota <adapterId> [--pct N] [--credits N] [--calls N] [--max-concurrent N] [--unit usd|credits|windows] [--window 5h|daily|weekly|monthly|prepaid] [--reset-at ISO] [--expires-at ISO] [--source operator-recorded|cli-probe]',
        );
      }
      if (flags.pct === undefined && flags.credits === undefined && flags.calls === undefined && flags['max-concurrent'] === undefined) {
        throw new Error('MISSING_QUOTA_VALUE: specify --pct <0-100>, --credits <N>, --calls <N> and/or --max-concurrent <N>');
      }
      if (flags.pct === '' || (typeof flags.pct === 'string' && !flags.pct.trim())) {
        throw new Error('MISSING_FLAG_VALUE:--pct');
      }
      if (flags.credits === '' || (typeof flags.credits === 'string' && !flags.credits.trim())) {
        throw new Error('MISSING_FLAG_VALUE:--credits');
      }
      if (flags.calls === '' || (typeof flags.calls === 'string' && !flags.calls.trim())) {
        throw new Error('MISSING_FLAG_VALUE:--calls');
      }
      if (flags['max-concurrent'] === '' || (typeof flags['max-concurrent'] === 'string' && !flags['max-concurrent'].trim())) {
        throw new Error('MISSING_FLAG_VALUE:--max-concurrent');
      }
      const res = setAdapterQuota(adapterId, {
        remainingPct: flags.pct,
        creditsRemaining: flags.credits,
        callsRemaining: flags.calls,
        maxConcurrent: flags['max-concurrent'],
        creditsUnit: typeof flags.unit === 'string' ? flags.unit : undefined,
        windowKind: typeof flags.window === 'string' ? flags.window : undefined,
        resetAt: typeof flags['reset-at'] === 'string' ? flags['reset-at'] : undefined,
        expiresAt: typeof flags['expires-at'] === 'string' ? flags['expires-at'] : undefined,
        source: typeof flags.source === 'string' ? flags.source : 'operator-recorded',
      });
      const refreshed = refreshHostState();
      console.log(JSON.stringify({ updated: res, summary: refreshed.summary, alerts: refreshed.alerts }, null, 2));
      return;
    }
    if (sub === 'clear-quota') {
      const adapterId = positional[1] || '';
      if (!adapterId) throw new Error('Usage: agent-governor brain host-state clear-quota <adapterId>');
      const res = clearAdapterQuota(adapterId);
      const governorCleared = clearQuotaGovernorAdapter(adapterId);
      const refreshed = refreshHostState();
      console.log(JSON.stringify({ cleared: res, governorCleared, summary: refreshed.summary }, null, 2));
      return;
    }
    if (sub === 'alerts') {
      const state = flags.cached ? (loadCachedHostState() || buildHostState()) : buildHostState();
      const severity = typeof flags.severity === 'string' ? flags.severity : '';
      const alerts = evaluateHostAlerts(state, { severity });
      console.log(JSON.stringify({ updatedAt: state.updatedAt, count: alerts.length, alerts }, null, 2));
      return;
    }
    if (flags.save) {
      console.log(JSON.stringify(refreshHostState(), null, 2));
      return;
    }
    const state = flags.cached ? (loadCachedHostState() || buildHostState()) : buildHostState();
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  if (action === 'index') {
    const sub = positional[0] || 'stats';
    const dbPath = stringFlag(flags, 'db');
    if (sub === 'build') {
      const exportsDir = stringFlag(flags, 'exports-dir');
      const res = buildConversationIndex({
        exportsDir,
        dbPath,
        prune: Boolean(flags.prune),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'search') {
      const explicitQuery = stringFlag(flags, 'query');
      const query = explicitQuery !== undefined ? explicitQuery : positional.slice(1).join(' ');
      if (!query) {
        throw new Error('Usage: agent-governor brain index search "<query>" [--harness <name>] [--role user|assistant] [--session <id>] [--cwd <substr>] [--limit N] [--db <path>]');
      }
      const limitRaw = stringFlag(flags, 'limit');
      const res = searchConversationIndex(query, {
        dbPath,
        harness: stringFlag(flags, 'harness') || '',
        role: stringFlag(flags, 'role') || '',
        session: stringFlag(flags, 'session') || '',
        cwd: stringFlag(flags, 'cwd') || '',
        limit: limitRaw !== undefined ? Number(limitRaw) : 10,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'reset') {
      console.log(JSON.stringify(resetConversationIndex({ dbPath }), null, 2));
      return;
    }
    console.log(JSON.stringify(getConversationIndexStats({ dbPath }), null, 2));
    return;
  }

  if (action === 'commitments') {
    const sub = positional[0] || 'list';
    const ledgerPath = typeof flags.ledger === 'string' ? flags.ledger : undefined;
    if (sub === 'add') {
      const id = typeof flags.id === 'string' ? flags.id : positional[1] || '';
      const title = typeof flags.title === 'string' ? flags.title : positional.slice(flags.id ? 1 : 2).join(' ');
      const owner = typeof flags.owner === 'string' ? flags.owner : 'agent';
      const verify = typeof flags.verify === 'string' ? flags.verify : '';
      const res = addCommitment({ id, title, owner, verify }, ledgerPath);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'done' || sub === 'drop') {
      const id = positional[1] || (typeof flags.id === 'string' ? flags.id : '');
      const evidence = typeof flags.evidence === 'string' ? flags.evidence : positional.slice(2).join(' ');
      if (!id) throw new Error(`Usage: agent-governor brain commitments ${sub} <id> [evidence]`);
      const res = closeCommitment(id, sub === 'drop' ? 'DROPPED' : 'DONE', evidence, ledgerPath);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(JSON.stringify(getCommitmentsSummary(ledgerPath), null, 2));
    return;
  }

  if (action === 'budget') {
    const res = checkBackpackBudget({
      transcriptPath: typeof flags.transcript === 'string' ? flags.transcript : '',
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.verdict === 'FAIL') process.exitCode = 2;
    return;
  }

  if (action === 'radar') {
    const policy = loadPolicy();
    const activeEcosystems = policy.activeAdapters.filter((id) => isAdapterEnabled(policy, id));
    const res = runCapabilityRadar({
      activeEcosystems,
      save: Boolean(flags.save),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === 'health') {
    const sub = positional[0] || 'show';
    if (sub === 'reset') {
      const target = positional[1] || 'all';
      console.log(JSON.stringify({ reset: target, health: resetAdapterHealth(target) }, null, 2));
      return;
    }
    console.log(JSON.stringify(summarizeHealth(), null, 2));
    return;
  }

  if (action === 'policy') {
    const sub = positional[0] || 'show';
    if (sub === 'quorum') {
      if (positional.length !== 2 || !['1', '2'].includes(positional[1])) {
        throw new Error('Usage: agent-governor brain policy quorum <1|2>');
      }
      // Preserve sparse operator settings instead of materializing every adapter default.
      const stored = readOperatorPolicy();
      const quorum = { ...defaultPolicy().quorum, ...stored.quorum, minIndependentVerifiers: Number(positional[1]) };
      const saved = savePolicy({ ...stored, quorum });
      console.log(JSON.stringify({ saved, quorum }, null, 2));
      return;
    }
    if (sub === 'enable') {
      const adapterId = positional[1] || '';
      const policy = loadPolicy();
      if (!adapterId || !policy.adapters[adapterId]) {
        throw new Error(`Usage: agent-governor brain policy enable <adapterId> (known: ${Object.keys(policy.adapters).join(', ')})`);
      }
      const active = Array.isArray(policy.activeAdapters) ? [...policy.activeAdapters] : [];
      if (!active.includes(adapterId)) active.push(adapterId);
      policy.activeAdapters = active;
      policy.adapters[adapterId].enabled = true;
      if (policy.adapters[adapterId].capabilities?.write) {
        const execFb = policy.roles.fallbacks?.executor || [];
        if (!execFb.includes(adapterId)) policy.roles.fallbacks.executor = [adapterId, ...execFb];
      }
      const audFb = policy.roles.fallbacks?.auditor || [];
      if (!audFb.includes(adapterId)) policy.roles.fallbacks.auditor = [adapterId, ...audFb];
      const saved = savePolicy(policy, GLOBAL_POLICY_PATH);
      console.log(JSON.stringify({ saved, enabled: adapterId, activeAdapters: policy.activeAdapters }, null, 2));
      return;
    }
    if (sub === 'init') {
      const p = savePolicy(loadPolicy(), GLOBAL_POLICY_PATH);
      console.log(JSON.stringify({ saved: p, policy: loadPolicy() }, null, 2));
      return;
    }
    if (sub === 'set-role') {
      const [role, adapterId] = positional.slice(1);
      if (!['executor', 'auditor', 'arbiter'].includes(role) || !adapterId) {
        throw new Error('Usage: brain-coordinator policy set-role <executor|auditor|arbiter> <adapterId>');
      }
      const policy = loadPolicy();
      if (!policy.adapters[adapterId]) throw new Error(`Unknown adapter: ${adapterId}`);
      policy.roles[role] = adapterId;
      savePolicy(policy, GLOBAL_POLICY_PATH);
      try { refreshHostState(); } catch {}
      console.log(
        JSON.stringify(
          { updated: role, adapterId, roles: resolveRoles(policy, { health: loadHealth(), isAvailable: isAdapterAvailable }) },
          null,
          2,
        ),
      );
      return;
    }
    console.log(JSON.stringify(loadPolicy(), null, 2));
    return;
  }

  if (action === 'use-executor') {
    const targetId = String(positional[0] || '').trim().toLowerCase();
    const policy = loadPolicy();
    const known = Object.keys(policy.adapters || {});
    if (!targetId || !policy.adapters?.[targetId]) {
      throw new Error(`Usage: agent-governor brain use-executor <adapterId> [--auditors a,b] [--no-preflight] (known: ${known.join(', ')})`);
    }
    const spec = policy.adapters[targetId];
    if (!spec.capabilities?.write) {
      throw new Error(`EXECUTOR_READ_ONLY: Adapter ${targetId} does not support write execution`);
    }
    const contract = getAdapterContract(spec);
    const available = isAdapterAvailable(targetId, spec);
    const ptcConflict = spec.app === 'mcode' ? detectMinimaxPtcConflict() : { conflict: false, message: '' };
    const preflight = {
      available,
      ptcConflict: ptcConflict.conflict,
      ptcMessage: ptcConflict.message || '',
    };
    if (!flags['no-preflight'] && !available) {
      throw new Error(`EXECUTOR_UNAVAILABLE: Adapter ${targetId} binary is not available in this environment`);
    }
    if (!flags['no-preflight'] && ptcConflict.conflict) {
      throw new Error(`PTC_CONFLICT_BLOCKED: ${ptcConflict.message}`);
    }
    const previousExecutor = String(policy.roles?.executor || 'antigravity');
    const active = Array.isArray(policy.activeAdapters) ? [...policy.activeAdapters] : [];
    if (!active.includes(targetId)) active.push(targetId);
    policy.activeAdapters = active;
    policy.adapters[targetId] = { ...spec, enabled: true };
    policy.roles = policy.roles || {};
    policy.roles.executor = targetId;

    const targetFamily = String(spec.family || '').trim().toLowerCase();
    const requestedAuditors = typeof flags.auditors === 'string'
      ? flags.auditors.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : [];
    if (requestedAuditors.length > 0) {
      const validAud = requestedAuditors.filter((id) => {
        const aSpec = policy.adapters?.[id];
        return aSpec && String(aSpec.family || '').trim().toLowerCase() !== targetFamily;
      });
      if (validAud.length === 0) {
        throw new Error(`INVALID_AUDITORS: provide at least one known adapter from a family different from ${targetFamily}`);
      }
      policy.roles.auditor = validAud[0];
      const existingFb = Array.isArray(policy.roles.fallbacks?.auditor) ? policy.roles.fallbacks.auditor : [];
      policy.roles.fallbacks = {
        ...policy.roles.fallbacks,
        auditor: [...new Set([...validAud, ...existingFb])],
      };
    } else {
      const currentAud = String(policy.roles.auditor || '').trim().toLowerCase();
      const currentAudFam = String(policy.adapters?.[currentAud]?.family || '').trim().toLowerCase();
      if (!currentAud || currentAud === targetId || (targetFamily && currentAudFam === targetFamily)) {
        const replacement = active.find((id) => {
          if (id === targetId) return false;
          const aSpec = policy.adapters?.[id];
          return aSpec && aSpec.enabled !== false && String(aSpec.family || '').trim().toLowerCase() !== targetFamily &&
            (flags['no-preflight'] || isAdapterAvailable(id, aSpec));
        });
        if (!replacement && !flags['no-preflight']) {
          throw new Error(`NO_INDEPENDENT_AUDITOR: no enabled cross-family auditor available for executor ${targetId} (${targetFamily})`);
        }
        if (replacement) policy.roles.auditor = replacement;
      }
    }

    // Validate resolved roles BEFORE persisting policy.json (P1-4 fail-closed quorum check).
    const resolvedRoles = resolveRoles(policy, { health: loadHealth(), isAvailable: isAdapterAvailable });
    if (!flags['no-preflight']) {
      const resolvedExecutorId = resolvedRoles.executor?.id || '';
      if (resolvedExecutorId !== targetId) {
        throw new Error(
          `EXECUTOR_NOT_RESOLVED: ${targetId} was not resolved as the effective executor (got ${resolvedExecutorId || 'none'}). ` +
            'Refusing to persist a policy whose configured executor and effective fallback would diverge.',
        );
      }
      const audSpec = resolvedRoles.auditor?.spec;
      const audFam = String(audSpec?.effectiveFamily || audSpec?.family || '').trim().toLowerCase();
      if (!resolvedRoles.auditor?.id || !audFam || audFam === targetFamily) {
        throw new Error(`NO_INDEPENDENT_AUDITOR: resolved quorum lacks an independent verifier for executor ${targetId} (${targetFamily})`);
      }
      const arbId = resolvedRoles.arbiter?.id || '';
      const arbSpec = resolvedRoles.arbiter?.spec;
      const arbFam = String(arbSpec?.effectiveFamily || arbSpec?.family || '').trim().toLowerCase();
      if (!arbId || !arbFam || arbFam === targetFamily || arbFam === audFam) {
        throw new Error(
          `NO_INDEPENDENT_ARBITER: no arbiter from a third family available for executor ${targetId} (${targetFamily}) ` +
            `and auditor ${resolvedRoles.auditor.id} (${audFam}).`,
        );
      }
      // Persist the effectively resolved third family instead of leaving a same-family
      // configured arbiter that only works through fallback. This keeps policy.json,
      // host-state.json, and the GUI's view of the active roles aligned.
      policy.roles.arbiter = resolvedRoles.arbiter.id;
    }
    const saved = savePolicy(policy, GLOBAL_POLICY_PATH);
    try { refreshHostState(); } catch {}
    let openLoops = { openCount: 0, ids: [] };
    try {
      const summary = getCommitmentsSummary();
      openLoops = { openCount: summary.openCount, ids: (summary.open || []).slice(0, 5).map((e) => e.id) };
    } catch {
      // non-fatal
    }
    const launchHint = spec.app === 'mcode'
      ? 'MINIMAX_STRICT_NO_PTC=1 mcode --no-ptc'
      : spec.app === 'codex'
        ? 'codex'
        : spec.app === 'dsh'
          ? 'dsh'
          : targetId;
    const briefing = `Primary executor switched: ${previousExecutor} -> ${targetId} (${targetFamily}). Launch: ${launchHint}. Auditor: ${resolvedRoles.auditor?.id || 'none'}. Round Cap: <= 2 rounds. Open loops: ${openLoops.openCount}.`;
    console.log(
      JSON.stringify(
        {
          saved,
          previousExecutor,
          switchedTo: targetId,
          roles: resolvedRoles,
          contract,
          preflight,
          openLoops,
          briefing,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === 'relay') {
    const missingEnv = !process.env.ANTIGRAVITY_LS_ADDRESS && !process.env.ANTIGRAVITY_CSRF_TOKEN;
    const requestedDryRun = Boolean(flags['dry-run']);
    const res = await executeRelay({
      cwd: process.cwd(),
      title: typeof flags.title === 'string' ? flags.title : '',
      model: typeof flags.model === 'string' ? flags.model : 'flash',
      note: typeof flags.note === 'string' ? flags.note : positional.join(' '),
      dryRun: requestedDryRun || missingEnv,
    });
    if (!requestedDryRun && missingEnv) {
      res.degraded = 'missing-antigravity-env';
      res.hint = 'ANTIGRAVITY_LS_ADDRESS/CSRF not set in this shell (e.g. DSH/Codex). Use this capsule prompt or run `brain-coordinator relay` inside an Antigravity session.';
    }
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === 'shadow-report') {
    const dir = typeof flags.dir === 'string' && flags.dir.trim()
      ? flags.dir.trim()
      : (process.env.SHADOW_ROUTER_DIR && process.env.SHADOW_ROUTER_DIR.trim())
        ? process.env.SHADOW_ROUTER_DIR.trim()
        : join(homedir(), '.gemini', 'config', 'telemetry');
    const days = flags.days !== undefined && Number(flags.days) > 0 ? Number(flags.days) : 7;
    const minLabeledTurns = flags['min-turns'] !== undefined && Number(flags['min-turns']) > 0 ? Number(flags['min-turns']) : 30;
    const logPath = join(dir, 'shadow-router.jsonl');
    const decisionsLogPath = join(dir, 'shadow-decisions.jsonl');
    const card = buildScorecard(logPath, { days, minLabeledTurns });
    const ruleGraduation = isShadowDecisionHistoryWithinBudget(decisionsLogPath)
      ? evaluateShadowRuleGraduation(decisionsLogPath)
      : {
          schemaVersion: 'shadow-graduation.v2',
          totalUniqueTurns: 0,
          founderInterruptsTotal: 0,
          founderInterruptsPer100: 0,
          rules: {},
          skippedReason: 'SHADOW_DECISION_HISTORY_EXCEEDS_BUDGET',
        };
    if (flags.json) {
      console.log(JSON.stringify({ ...card, ruleGraduation }, null, 2));
    } else {
      console.log(formatScorecardText(card));
      console.log('');
      console.log('[E] ROUTER CALIBRATION (Shadow Mode v2 — Promotion Gate)');
      console.log(`  - v2LabeledTurns:        ${card.calibration.v2LabeledTurns} (min: ${card.calibration.minLabeledTurns})`);
      console.log(`  - falseEscalations:      ${card.calibration.falseEscalations}`);
      console.log(`  - missedGovernanceGates: ${card.calibration.missedGovernanceGates}`);
      console.log(`  - quotaStalls:           ${card.calibration.quotaStalls}`);
      console.log(`  - unknownEffectTurns:    ${card.calibration.unknownEffectTurns}`);
      console.log(`  - promotionReady:        ${card.calibration.promotionReady} (${card.calibration.promotionRule})`);
      console.log('');
      console.log('[F] RULE GRADUATION ELIGIBILITY (Shadow Mode v2 — Per Rule)');
      if (ruleGraduation.skippedReason) console.log(`  - skipped: ${ruleGraduation.skippedReason}`);
      console.log(`  - founderInterruptsPer100: ${ruleGraduation.founderInterruptsPer100} (${ruleGraduation.totalUniqueTurns} unique turns)`);
      for (const [ruleId, r] of Object.entries(ruleGraduation.rules)) {
        console.log(`  - ${ruleId}: eligible=${r.eligibleForCanary} canary=${r.canaryTrafficPct}% failures=${r.failures.join(',') || 'none'}`);
      }
    }
    return;
  }

  if (action === 'verify-coverage') {
    const envPath = typeof flags.envelope === 'string' && flags.envelope.trim() ? flags.envelope.trim() : '';
    if (!envPath) {
      throw new Error('Usage: agent-governor brain verify-coverage --envelope <envelope.json> [--dispositions <dispositions.json>]');
    }
    const envelope = JSON.parse(readFileSync(envPath, 'utf8'));
    const seal = verifySymmetricEnvelope(envelope);
    if (!seal.ok) {
      console.log(JSON.stringify({
        gate: 'M-SYNTH-01',
        pass: false,
        reason: `INVALID_SYMMETRIC_ENVELOPE: ${seal.reason}`,
        envelopeSha256: '',
      }, null, 2));
      process.exitCode = 2;
      return;
    }
    const dispPath = typeof flags.dispositions === 'string' && flags.dispositions.trim() ? flags.dispositions.trim() : '';
    const dispositions = dispPath ? JSON.parse(readFileSync(dispPath, 'utf8')) : (envelope.dispositions || {});
    const coverage = evaluateSynthesisCoverage(envelope, dispositions);
    // F02: explicit --ack-parse-errors allows resolving a mixed envelope ONLY after 100% of extracted P0/P1 claims are accounted.
    const ackedParseErrors = Boolean(flags['ack-parse-errors']) && coverage.unaccountedCount === 0 && coverage.parseErrors.length > 0;
    const effectivePass = coverage.pass || ackedParseErrors;
    console.log(JSON.stringify({
      gate: 'M-SYNTH-01',
      envelopeSha256: envelope.envelopeSha256,
      ...coverage,
      pass: effectivePass,
      ...(ackedParseErrors ? { acknowledgedParseErrors: coverage.parseErrors.length, reason: 'ALL_REQUIRED_CLAIMS_ACCOUNTED_PARSE_ERRORS_ACKED' } : {}),
    }, null, 2));
    if (!effectivePass) process.exitCode = 2;
    return;
  }

  if (action === 'check-council-gate') {
    const rawTargets = Array.isArray(flags.target)
      ? flags.target
      : (typeof flags.target === 'string' ? [flags.target] : []);
    if (rawTargets.length === 0) {
      throw new Error('Usage: agent-governor brain check-council-gate --target <path1,path2> [--envelope <envelope.json>] [--dispositions <dispositions.json>]');
    }
    // F03: preserve empty targets so evaluateGovernanceCouncilGate fails closed on invalid paths.
    const targetPaths = rawTargets.flatMap((entry) => String(entry ?? '').split(',')).map((s) => s.trim());
    const envPath = typeof flags.envelope === 'string' && flags.envelope.trim() ? flags.envelope.trim() : '';
    const dispPath = typeof flags.dispositions === 'string' && flags.dispositions.trim() ? flags.dispositions.trim() : '';
    const councilEnvelope = envPath ? JSON.parse(readFileSync(envPath, 'utf8')) : null;
    const dispositions = dispPath ? JSON.parse(readFileSync(dispPath, 'utf8')) : null;
    const gateRes = evaluateGovernanceCouncilGate({
      targetPaths,
      repoRoot: typeof flags.repo === 'string' ? flags.repo : process.cwd(),
      councilEnvelope,
      dispositions,
    });
    console.log(JSON.stringify(gateRes, null, 2));
    if (!gateRes.allowed) process.exitCode = 2;
    return;
  }

  if (action === 'deviations') {
    const ledgerPath = typeof flags.ledger === 'string' ? flags.ledger : DEFAULT_DEVIATIONS_LEDGER;
    const verification = readDeviationsLedger(ledgerPath);
    console.log(JSON.stringify({ ledgerPath, ...verification }, null, 2));
    if (!verification.ok) process.exit(2);
    return;
  }

  if (action === 'council') {
    const isSymmetric = Boolean(flags.symmetric);
    const question = typeof flags.question === 'string' ? flags.question : positional.join(' ');
    if (!question) {
      throw new Error(
        'Usage: brain-coordinator council [--blind | --symmetric] "<question>" [--members antigravity,codex,dsh] [--ledger <path>]',
      );
    }
    const policy = loadPolicy(process.env.AGENT_GOVERNOR_WORKSPACE || process.cwd());
    const health = loadHealth();
    const defaultMembers = isSymmetric
      ? (policy.council?.defaultMembers || policy.activeAdapters)
      : ['codex', 'dsh'];
    const memberTiers = {
      ...DEFAULT_MEMBER_TIERS,
      ...(policy.council?.memberTiers || {}),
    };
    const councilObligation = deriveAuditObligation({
      prompt: question,
      hasMutations: false,
      policyVersion: policy.version || 2,
      source: 'council',
    });
    const requested = typeof flags.members === 'string'
      ? flags.members.split(',').map(s => s.trim()).filter(Boolean)
      : [...defaultMembers];
    const cleanRoomRoot = mkdtempSync(join(tmpdir(), isSymmetric ? 'brain-symmetric-council-' : 'brain-blind-council-'));
    try {
      const seenFamilies = new Set();
      const ordered = new Array(requested.length);
      const pending = [];
      for (let idx = 0; idx < requested.length; idx += 1) {
        const id = requested[idx];
        const councilElig = isCouncilEligibleAdapter(id, { hasDiff: false });
        if (!councilElig.eligible) {
          ordered[idx] = { adapter: id, status: 'unsupported', error: councilElig.reason };
          continue;
        }
        const elig = isAdapterEligible(policy, id, { isAvailable: isAdapterAvailable });
        if (!elig.ok) {
          ordered[idx] = { adapter: id, status: 'ineligible', reason: elig.reason };
          continue;
        }
        if (isCircuitOpen(health, id)) {
          ordered[idx] = { adapter: id, status: 'circuit-open', until: health.adapters[id].circuitOpenUntil };
          continue;
        }
        const quarantine = adapterQuarantineState(health, id, Date.now());
        if (quarantine.quarantined) {
          ordered[idx] = { adapter: id, status: 'quarantined', until: quarantine.until };
          continue;
        }
        const spec = elig.spec;
        const derivedSymmetricTier =
          councilObligation.tier === 'frontier'
            ? 'frontier'
            : councilObligation.tier === 'standard'
              ? (memberTiers[id] === 'frontier' ? 'frontier' : 'standard')
              : (memberTiers[id] || 'standard');
        const memberTier = typeof flags.tier === 'string'
          ? flags.tier
          : (isSymmetric ? derivedSymmetricTier : 'frontier');
        const resolved = resolveModelForAdapter(spec, memberTier);
        const effectiveFamily = inferFamilyFromModel(resolved.model, spec.family);
        if (seenFamilies.has(effectiveFamily)) {
          ordered[idx] = { adapter: id, status: 'skipped-same-family', family: effectiveFamily };
          continue;
        }
        seenFamilies.add(effectiveFamily);
        const memberRoom = isSymmetric ? mkdtempSync(join(cleanRoomRoot, `${id}-`)) : cleanRoomRoot;
        const prompt = isSymmetric
          ? 'SYMMETRIC BLIND COUNCIL (CLEAN ROOM — DO NOT READ OTHER MEMBERS OR PRIOR CONVERSATIONS; DO NOT INVOKE OTHER MODELS).\n' +
            'Return ONLY valid JSON with keys: {"verdict":"APPROVE|CONCERN|BLOCK","horizon_risks":["..."],"claims":[{"file":"","line":0,"severity":"P0|P1|P2","falsifiable_check":""}],"assumptions":["..."]}.\n\n' +
            question
          : 'BLIND COUNCIL (CLEAN ROOM — DO NOT READ EXISTING REPO FILES OR PRIOR CONVERSATIONS).\n' +
            'Answer independently from first principles. Be concise, concrete, and structured.\n\n' +
            question;
        pending.push(
          invokeAdapter(id, spec, {
            // `mcode exec review` only accepts a diff audit. For a general
            // symmetric council question, MiniMax uses its read-only general
            // council mode and still receives the required JSON schema.
            mode: isSymmetric && String(spec.app || '') !== 'mcode' ? 'audit' : 'council',
            root: memberRoom,
            prompt,
            tier: memberTier,
          })
            .then(output => {
              recordSuccess(id);
              ordered[idx] = {
                adapter: id,
                family: effectiveFamily,
                tier: memberTier,
                model: resolved.model,
                status: 'ok',
                output,
              };
            })
            .catch(error => {
              // An operation this adapter cannot answer is not a provider failure: recording one
              // would open its circuit and exclude it from the next compatible audit.
              const unsupported = error?.notProviderFailure === true;
              const quotaDenied = error?.quotaGovernorDenied === true;
              if (!unsupported && !quotaDenied) recordFailure(id, error.message, { errorClass: error.errorClass });
              ordered[idx] = {
                adapter: id,
                family: effectiveFamily,
                tier: memberTier,
                model: resolved.model,
                status: quotaDenied ? 'quota-denied' : unsupported ? 'unsupported' : 'failed',
                error: error.message,
              };
            }),
        );
      }
      await Promise.allSettled(pending);
      if (isSymmetric) {
        const participatingFamilies = [...new Set(ordered.filter(r => r?.status === 'ok').map(r => r.family).filter(Boolean))];
        const arbiterCheck = resolveRoles(policy, {
          forbidArbiterFamilies: participatingFamilies,
          health: loadHealth(),
          isAvailable: isAdapterAvailable,
        });
        const extracted = extractCouncilClaims({ results: ordered });
        const dispPath = typeof flags.dispositions === 'string' && flags.dispositions.trim() ? flags.dispositions.trim() : '';
        const dispositions = dispPath ? JSON.parse(readFileSync(dispPath, 'utf8')) : {};
        const coverage = evaluateSynthesisCoverage({ results: ordered }, dispositions);
        const envelope = buildSymmetricEnvelope({
          question,
          requestedMembers: requested,
          results: ordered,
          arbiterResolution: arbiterCheck.arbiter?.id
            ? {
                id: arbiterCheck.arbiter.id,
                family: arbiterCheck.arbiter.spec?.effectiveFamily || arbiterCheck.arbiter.spec?.family || null,
              }
            : null,
          dispositions: dispPath ? dispositions : null,
          synthesisCoverage: {
            gate: 'M-SYNTH-01',
            ...coverage,
            requiredP0P1Claims: extracted.claims.filter((c) => c.severity === 'P0' || c.severity === 'P1'),
          },
        });
        if (typeof flags.ledger === 'string' || flags.save) {
          const ledgerPath = typeof flags.ledger === 'string' ? flags.ledger : DEFAULT_DEVIATIONS_LEDGER;
          appendDeviationsLedger(envelope, ledgerPath);
        }
        console.log(JSON.stringify(envelope, null, 2));
        if ((dispPath || flags['enforce-coverage']) && !coverage.pass) {
          process.exitCode = 2;
        }
      } else {
        console.log(JSON.stringify({ mode: 'blind-council', isolation: 'silo', parallel: true, cleanRoom: cleanRoomRoot, requestedMembers: requested, results: ordered, health: summarizeHealth() }, null, 2));
      }
    } finally {
      try { rmSync(cleanRoomRoot, { recursive: true, force: true }); } catch {}
    }
    return;
  }

  const explicitRepo = typeof flags.repo === 'string' && flags.repo.trim() ? flags.repo.trim() : '';
  const allowNonGitAction = action === 'audit' || action === 'status' || action === 'capsule';
  const targetCwd = explicitRepo || process.cwd();
  const { root, dir, isGit = true } = project(targetCwd, { allowNonGit: allowNonGitAction });
  const policy = loadPolicy(root);

  if (action === 'capsule') {
    const isolation = flags.isolation === 'silo' ? 'silo' : 'shared';
    const capsule = buildCapsule(root, {
      isolation,
      executorOverride: typeof flags.executor === 'string' ? flags.executor : '',
      auditorOverride: typeof flags.auditor === 'string' ? flags.auditor : '',
      tier: typeof flags.tier === 'string' ? flags.tier : 'frontier',
      allowNonGit: !isGit,
    });
    if (isolation === 'shared' && typeof flags['memory-query'] === 'string' && flags['memory-query'].trim()) {
      capsule.continuity.memoryRecall = queryRouterMemory(flags['memory-query'], {
        dbPath: typeof flags.db === 'string' ? flags.db : undefined,
        maxHits: flags.limit !== undefined ? Number(flags.limit) : 3,
      });
    }
    console.log(JSON.stringify(capsule, null, 2));
    return;
  }

  if (action === 'status') {
    const ledgerPath = join(root, '.dsh', 'dialogue.md');
    const ledgerOwner = existsSync(ledgerPath) ? parseDiskLock(readFileSync(ledgerPath, 'utf8')) : null;
    const checkpointPath = join(dir, 'handoff.json');
    const nativePath = join(dir, 'antigravity.json');
    const roles = resolveRoles(policy, {
      executorOverride: typeof flags.executor === 'string' ? flags.executor : '',
      auditorOverride: typeof flags.auditor === 'string' ? flags.auditor : '',
      health: loadHealth(),
      isAvailable: isAdapterAvailable,
    });
    const adapterQuota = {};
    const quotaAdapterIds = Array.isArray(policy.activeAdapters)
      ? policy.activeAdapters
      : Object.keys(policy.adapters || {});
    for (const id of quotaAdapterIds) {
      if (policy.adapters?.[id]) adapterQuota[id] = probeAdapterQuota(id, policy.adapters[id]);
    }
    console.log(
      JSON.stringify(
        {
          root,
          isGit,
          revision: revision(root, { allowNonGit: !isGit }),
          lock: isGit ? lockStatus(root) : null,
          ledgerOwner,
          hasNativeCheckpoint: existsSync(nativePath),
          hasHandoffCheckpoint: existsSync(checkpointPath),
          roles: {
            executor: roles.executor.id,
            auditor: roles.auditor.id,
            arbiter: roles.arbiter.id || 'vacant',
          },
          health: summarizeHealth(),
          quota: adapterQuota,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === 'lock-status') {
    console.log(JSON.stringify(lockStatus(root)));
    return;
  }

  if (action === 'recover') {
    const recoverStartedAt = Date.now();
    if (!flags['writers-stopped']) {
      throw Error('Recovery requires --writers-stopped');
    }
    if (flags['control-lock']) {
      const cleared = recoverControlLock(root, null, { allowNoTicket: true });
      if (!cleared) {
        throw Error('No stale control lock recovered (none present, younger than 10s, or holder PID is alive)');
      }
      console.log(JSON.stringify({ recoveredControlLock: true, root }));
      return;
    }
    if (!positional[0]) {
      throw Error('Recovery requires the current ticket (or --control-lock) and --writers-stopped');
    }
    recoverControlLock(root, positional[0]);
    const held = lockStatus(root);
    if (!held || positional[0] !== held.token || !flags['writers-stopped']) {
      throw Error('Recovery requires the current ticket and --writers-stopped');
    }
    try {
      process.kill(held.pid, 0);
      throw Error('Recorded writer process is still alive');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    const released = releaseWriter(root, held.token, {
      expectedEpoch: Number.isSafeInteger(held.writerEpoch) && held.writerEpoch > 0 ? held.writerEpoch : 0,
      requireDeadTicketPid: true,
      notAfter: recoverStartedAt,
    });
    if (!released) throw Error('Writer lock changed during recovery; aborting recover');
    console.log(JSON.stringify({ recovered: held.token, root }));
    return;
  }

  if (action === 'context') {
    const ctx = handoff(root);
    const roles = resolveRoles(policy, { health: loadHealth(), isAvailable: isAdapterAvailable });
    console.log(
      JSON.stringify(
        {
          ...ctx,
          roles: {
            executor: roles.executor.id,
            auditor: roles.auditor.id,
            arbiter: roles.arbiter.id || 'vacant',
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === 'audit') {
    if (typeof flags.auditor === 'string' && flags.auditor.trim().startsWith('-')) {
      throw new Error(`Invalid --auditor value: ${flags.auditor}`);
    }
    let auditRunRelease = null;
    let auditSignalHandlers = null;
    // Fail closed at 0 tokens when another writer owns this worktree. The LLM call is the
    // expensive part of an audit; discovering a conflicting writer after the audit returns
    // wastes frontier quota and produces an invalid verdict. Audit-capable hosts already
    // exempt the read-only `agent-governor brain` command from acquiring writer.lock.
    if (isGit) {
      let activeWriter = null;
      try {
        activeWriter = lockStatus(root);
      } catch (err) {
        console.log(JSON.stringify({
          status: 'blocked',
          reason: 'WRITER_LOCK_UNREADABLE',
          root,
          error: err?.message || String(err),
          hint: 'Inspect with: agent-governor brain lock-status',
        }));
        process.exitCode = 2;
        return;
      }
      // A live executor may legitimately hold its own session writer.lock while it asks for
      // an audit. Blocking on that lock would deadlock the Stop/Commit Guard. Ownership must
      // be proven by exact token or explicit caller family; unknown callers fail closed.
      const ownWriterLock = isOwnAuditWriterLock(activeWriter, process.env);
      if (activeWriter && !ownWriterLock) {
        console.log(JSON.stringify({
          status: 'blocked',
          reason: 'WRITER_LOCK_ACTIVE',
          root,
          holder: {
            owner: activeWriter.owner || null,
            app: activeWriter.app || null,
            pid: activeWriter.pid ?? null,
            activeRefs: activeWriter.activeRefs ?? 0,
            createdAt: activeWriter.createdAt || null,
          },
          hint: 'Wait for the writer to finish. If its PID is dead, confirm and run: agent-governor brain recover <ticket> --writers-stopped (get the ticket with agent-governor brain lock-status).',
        }));
        process.exitCode = 2;
        return;
      }
      if (!activeWriter) {
        try {
          // Hold the single-writer lock for the whole audit so the executor/orchestrator cannot
          // mutate the worktree between snapshot, model call and checkpoint. Auditors that need
          // to inspect the repo run in their own clean-room silo/copy.
          auditRunRelease = acquireWriter(root, 'AUDIT', undefined, { app: 'agent-governor', phase: 'audit-run' });
        } catch (err) {
          console.log(JSON.stringify({
            status: 'blocked',
            reason: 'WRITER_LOCK_ACQUIRE_FAILED',
            root,
            error: err?.message || String(err),
            hint: 'Another writer took the lock after preflight. Retry when the worktree is idle.',
          }));
          process.exitCode = 2;
          return;
        }
      }
    }
    try {
    {
      const releaseOnSignal = (exitCode) => () => {
        try { terminateActiveSubprocesses('SIGKILL'); } catch {}
        if (auditRunRelease) {
          try { auditRunRelease(); } catch {}
        }
        auditRunRelease = null;
        try {
          process.removeListener('SIGINT', auditSignalHandlers?.SIGINT);
          process.removeListener('SIGTERM', auditSignalHandlers?.SIGTERM);
        } catch {}
        process.exit(exitCode);
      };
      auditSignalHandlers = { SIGINT: releaseOnSignal(130), SIGTERM: releaseOnSignal(143) };
      process.once('SIGINT', auditSignalHandlers.SIGINT);
      process.once('SIGTERM', auditSignalHandlers.SIGTERM);
    }
    const workspaceType = isGit ? 'git' : 'plain';
    let plainCheck = null;
    if (!isGit) {
      if (flags['init-baseline']) {
        try {
          const initRes = initPlainWorkspaceBaseline(root);
          console.log(JSON.stringify({
            workspace_type: 'plain',
            status: 'initialized',
            root: initRes.root,
            workspace_id: initRes.workspace_id,
            baseline_path: initRes.baselinePath,
            manifest_digest: initRes.manifest.digest,
            file_count: initRes.manifest.file_count,
          }, null, 2));
          return;
        } catch (err) {
          console.log(JSON.stringify({
            workspace_type: 'plain',
            status: 'error',
            reason: err?.code || 'PLAIN_BASELINE_INIT_FAILED',
            error: err?.message || String(err),
            root,
          }, null, 2));
          process.exitCode = 2;
          return;
        }
      }
      try {
        plainCheck = verifyPlainWorkspaceBaseline(root);
      } catch (err) {
        console.log(JSON.stringify({
          workspace_type: 'plain',
          status: 'error',
          reason: err?.code || 'PLAIN_WORKSPACE_MANIFEST_FAILED',
          error: err?.message || String(err),
          root,
        }, null, 2));
        process.exitCode = 2;
        return;
      }
      if (!plainCheck.ok) {
        console.log(JSON.stringify({
          workspace_type: 'plain',
          status: 'error',
          reason: plainCheck.reason,
          root: plainCheck.root,
          workspace_id: plainCheck.workspace_id,
          baseline_path: plainCheck.baselinePath,
          manifest_digest: plainCheck.manifest?.digest || '',
          hint: 'Initialize external tamper-evident baseline with: agent-governor brain audit --init-baseline',
        }, null, 2));
        process.exitCode = 2;
        return;
      }
    }
    const rawTier = typeof flags.tier === 'string' ? flags.tier : 'frontier';
    const tier = rawTier.trim().toLowerCase() === 'auto'
      ? classifyTaskTier({ prompt: typeof flags.prompt === 'string' ? flags.prompt : '', repoRoot: root }).tier
      : rawTier;
    // Clean-Room Silo is the DEFAULT for audits so executor narrative never biases the auditor.
    const isolation = flags.isolation === 'shared' ? 'shared' : 'silo';
    const auditedRevision = revision(root, { allowNonGit: !isGit });
    const capsule = buildCapsule(root, {
      isolation,
      executorOverride: typeof flags.executor === 'string' ? flags.executor : '',
      auditorOverride: typeof flags.auditor === 'string' ? flags.auditor : '',
      tier,
      allowNonGit: !isGit,
    });
    const cpPath = join(dir, 'handoff.json');
    const priorCp = existsSync(cpPath) ? JSON.parse(readFileSync(cpPath, 'utf8')) : null;
    const sameRev = priorCp?.revision === auditedRevision;
    const explicitExecutor = typeof flags.executor === 'string' ? flags.executor : '';
    const priorExecutor = sameRev ? (priorCp?.executor || '') : '';
    const effectiveExecutor = explicitExecutor || priorExecutor;
    const inheritPriorExecFamily = sameRev && (!explicitExecutor || explicitExecutor === priorExecutor);
    const priorExecutorFamily = inheritPriorExecFamily ? (priorCp?.executorFamily || '') : '';
    const cleanGitTree = isGit && !String(capsule.changes || '').trim();
    const headCommitFallback = cleanGitTree ? buildAuditHeadCommitFallback(root) : null;
    const requestedPrompt = typeof flags.prompt === 'string' ? flags.prompt.trim() : '';
    if (isolation === 'silo' && requestedPrompt) {
      process.stderr.write(
        '[agent-governor] clean-room silo: operator prompt omitted from the auditor payload to prevent leaking prior audit history; use --isolation=shared to forward it.\n'
      );
    }
    const promptPayload =
      isolation === 'silo'
        ? {
            isolation: 'silo',
            workspace_type: workspaceType,
            revision: auditedRevision,
            objective: 'Independent read-only audit of the current staged revision.',
            changes: capsule.changes,
            ...(headCommitFallback || {}),
            ...(plainCheck ? { plain_diff: plainCheck.diff } : {}),
          }
        : {
            isolation: 'shared',
            workspace_type: workspaceType,
            revision: auditedRevision,
            objective: capsule.objective || requestedPrompt,
            ...(requestedPrompt ? { request: requestedPrompt } : {}),
            changes: capsule.changes,
            ...(headCommitFallback || {}),
            ...(plainCheck ? { plain_diff: plainCheck.diff } : {}),
            dialogue: capsule.continuity?.dialogue || null,
          };

    // A versioned audit contract, when the repository carries one, is the yardstick the auditor must
    // judge against: without the pointer an auditor re-derives the intent and reports advisory
    // preferences as blocking defects.
    const contractFile = join(root, 'docs', 'prompts', 'minimax-wiring-pendientes.md');
    const contractHint = existsSync(contractFile)
      ? 'Before judging, read the section AUDIT CONTRACT in docs/prompts/minimax-wiring-pendientes.md: ' +
        'it defines the audited scope, the admissibility rule for a blocking finding, the severity ladder, ' +
        'the verdict format and the round cap. A finding that does not satisfy its admissibility rule is advisory.\n'
      : '';
    const scopeInstruction = headCommitFallback
      ? 'Working tree is clean at HEAD; inspect the committed HEAD diff (head_commit_stat / head_commit_diff) and relevant tests. Report findings with concrete file:line evidence.\n'
      : 'Inspect the current staged, unstaged and untracked changes and relevant tests. Report findings with concrete file:line evidence.\n';
    const basePrompt =
      `Independent cross-family read-only audit (${isolation === 'silo' ? 'CLEAN-ROOM SILO: judge ONLY from real files/diff/tests' : 'SHARED CONTEXT'}). ` +
      scopeInstruction +
      contractHint +
      JSON.stringify(promptPayload) +
      '\n\nMandatory final answer format: end with one standalone line containing exactly ' +
      '`VERDICT: PASS` when there are no blocking findings, or `VERDICT: REJECT` when there are blocking findings. ' +
      'Do not omit the verdict line and do not invent an approval: findings must cite concrete file:line evidence.';
    // P4: `mcode exec review` builds its own reviewer prompt and never receives this one, so every
    // family gets the same prompt and the minimax verdict comes from the structured review.result.

    const explicitAuditorCheck =
      typeof flags.auditor === 'string' ? flags.auditor.trim().toLowerCase() : '';
    if (explicitAuditorCheck) {
      const requestedSpec = policy.adapters?.[explicitAuditorCheck];
      if (!requestedSpec || !isAdapterAvailable(explicitAuditorCheck, requestedSpec)) {
        throw new Error(
          `AUDITOR_UNAVAILABLE: requested auditor "${explicitAuditorCheck}" is not available; refusing silent failover.`
        );
      }
      const currentHealth = loadHealth();
      if (isCircuitOpen(currentHealth, explicitAuditorCheck)) {
        throw new Error(
          `AUDITOR_QUOTA_EXHAUSTED: requested auditor "${explicitAuditorCheck}" has an open circuit until ` +
            `${currentHealth.adapters?.[explicitAuditorCheck]?.circuitOpenUntil || 'unknown'}; refusing silent failover.`
        );
      }
      const quotaProbe = probeAdapterQuota(explicitAuditorCheck, requestedSpec);
      if (quotaProbe.ok && quotaProbe.exhausted) {
        throw new Error(
          `AUDITOR_QUOTA_EXHAUSTED: requested auditor "${explicitAuditorCheck}" reports exhausted quota via ${quotaProbe.source}; refusing silent failover.`
        );
      }
    }

    try {
      const res = await runWithFallback(
        policy,
        'auditor',
        {
          executorOverride: effectiveExecutor,
          auditorOverride: typeof flags.auditor === 'string' ? flags.auditor : '',
          forbidAuditorFamilies: priorExecutorFamily ? [priorExecutorFamily] : [],
          tier,
          rev: auditedRevision,
        },
        (id, spec) => invokeAdapter(id, spec, { mode: 'audit', root, prompt: basePrompt, tier }),
      );
      if (
        explicitAuditorCheck &&
        String(res.id || '').toLowerCase() !== explicitAuditorCheck
      ) {
        throw new Error(
          `AUDITOR_FAILOVER_BLOCKED: requested auditor "${explicitAuditorCheck}" but "${res.id}" answered; failover is not credited for quorum.`
        );
      }
      if (revision(root, { allowNonGit: !isGit }) !== auditedRevision) {
        recordQuotaInvalidation(res.id, {
          reason: 'WORKTREE_CHANGED_DURING_AUDIT',
          revision: auditedRevision,
        });
        throw new Error('Worktree changed during audit; audit is invalid');
      }
      const recordedExecutor = effectiveExecutor || res.roles.executor.id || undefined;
      const recordedExecutorSpec = recordedExecutor ? policy.adapters?.[recordedExecutor] : res.roles.executor.spec;
      const recordedExecutorFamily =
        priorExecutorFamily ||
        (recordedExecutorSpec
          ? inferFamilyFromModel(resolveModelForAdapter(recordedExecutorSpec, 'frontier').model, recordedExecutorSpec.family)
          : undefined);
      // Independence before persistence: a verdict produced by the family that executed the work,
      // or by the family that owns the checkpoint, must never be counted as an independent verifier.
      const auditorFamily = String(res.spec.effectiveFamily || res.spec.family || '');
      // The verdict is computed once, from the output of the auditor that really ran: the ledger
      // and the printed envelope must never disagree about it.
      const auditVerdict = extractAuditVerdict(res.output, auditorFamily);
      const caller = callerFamily();
      const cpAppFamily = (cp) => {
        const app = String(cp?.app || cp?.source || '').trim().toLowerCase();
        return app ? String(policy.adapters?.[app]?.family || '') : '';
      };
      const cpExecutorFamily = (cp) => (cp?.revision === auditedRevision ? String(cp?.executorFamily || '') : '');
      // The checkpoint can be rewritten while the auditor runs, so the decision is taken from the
      // freshest read at record time: a verdict produced by the family that owns the checkpoint then
      // is never counted as an independent verifier.
      const selfAuditWith = (cp) =>
        Boolean(auditorFamily) &&
        [priorExecutorFamily, recordedExecutorFamily, cpAppFamily(cp), cpExecutorFamily(cp), caller].some(
          (f) => f && f === auditorFamily,
        );
      let selfAudit = selfAuditWith(priorCp);
      const freshCpPath = join(dir, 'handoff.json');
      const freshCp = existsSync(freshCpPath) ? JSON.parse(readFileSync(freshCpPath, 'utf8')) : priorCp;
      const auditTaskId = deriveTaskId({
        explicit: typeof flags['task-id'] === 'string' ? flags['task-id'] : '',
        prior: freshCp?.revision === auditedRevision ? (freshCp?.taskId || '') : '',
        revisionHash: auditedRevision,
      });
      const effectiveModel = resolveModelForAdapter(res.spec, tier);
      const reportedModel = Object.hasOwn(res.spec, 'actualModel') ? res.spec.actualModel : (effectiveModel.model || '');
      const rawAuditTier = Object.hasOwn(res.spec, 'actualTier') ? res.spec.actualTier : (effectiveModel.tier || tier);
      const auditTier =
        /reflex|flash/i.test(String(reportedModel || '')) &&
        /^(?:auto:)?(?:standard|frontier)$/i.test(String(rawAuditTier || ''))
          ? 'reflex'
          : rawAuditTier;
      const auditMeta = {
        model: reportedModel,
        tier: auditTier,
        effort: Object.hasOwn(res.spec, 'actualEffort') ? res.spec.actualEffort : (effectiveModel.effort || ''),
      };
      let ledgerRecorded = false;
      let cpRelease = null;
      if (isGit) {
        try {
          if (!auditRunRelease) cpRelease = acquireWriter(root, 'AUDIT-CP', undefined, { app: res.id, phase: 'record-audit' });
          const lockedCp = existsSync(freshCpPath) ? JSON.parse(readFileSync(freshCpPath, 'utf8')) : freshCp;
          selfAudit = selfAuditWith(lockedCp);
          if (lockedCp?.phase !== 'executor-running' && revision(root, { allowNonGit: !isGit }) === auditedRevision) {
          saveCheckpoint(root, {
            ...(lockedCp || {}),
            taskId: auditTaskId,
            phase: 'audited',
            isolation,
            revision: auditedRevision,
            executor: recordedExecutor,
            executorFamily: recordedExecutorFamily,
            auditor: res.id,
            auditorFamily: res.spec.effectiveFamily || res.spec.family,
            audit: res.output,
            updatedAt: new Date().toISOString(),
          });
          if (lockedCp?.revision && lockedCp.revision !== auditedRevision) {
            if (lockedCp.taskId && lockedCp.taskId !== auditTaskId) {
              safeAppendTaskEvent(join(dir, 'task-ledger.jsonl'), {
                taskId: lockedCp.taskId,
                worktree: root,
                baseRevision: lockedCp.revision,
                candidateHash: auditedRevision,
                policyVersion: policy.version || 2,
                actor: 'worktree',
                family: '',
                eventType: 'CANDIDATE_CHANGED',
              });
            }
            safeAppendTaskEvent(join(dir, 'task-ledger.jsonl'), {
              taskId: auditTaskId,
              worktree: root,
              baseRevision: lockedCp.revision,
              candidateHash: auditedRevision,
              policyVersion: policy.version || 2,
              actor: 'worktree',
              family: '',
              eventType: 'CANDIDATE_CHANGED',
            });
          }
          safeAppendTaskEvent(join(dir, 'task-ledger.jsonl'), {
            taskId: auditTaskId,
            worktree: root,
            candidateHash: auditedRevision,
            policyVersion: policy.version || 2,
            actor: res.id,
            family: res.spec.effectiveFamily || res.spec.family || '',
            eventType: selfAudit ? 'AUDIT_VERDICT_SELF' : 'AUDIT_VERDICT',
            verdict: auditVerdict,
            meta: auditMeta,
          });
          ledgerRecorded = true;
        }
      } catch {
        // Another writer or parallel audit holds writer.lock; still persist AUDIT_VERDICT via withLedgerLock if revision unchanged.
      } finally {
        if (cpRelease) cpRelease();
      }
      }
      if (!ledgerRecorded && revision(root, { allowNonGit: !isGit }) === auditedRevision) {
        selfAudit = selfAuditWith(existsSync(freshCpPath) ? JSON.parse(readFileSync(freshCpPath, 'utf8')) : freshCp);
        safeAppendTaskEvent(join(dir, 'task-ledger.jsonl'), {
          taskId: auditTaskId,
          worktree: root,
          candidateHash: auditedRevision,
          policyVersion: policy.version || 2,
          actor: res.id,
          family: res.spec.effectiveFamily || res.spec.family || '',
          eventType: selfAudit ? 'AUDIT_VERDICT_SELF' : 'AUDIT_VERDICT',
          verdict: auditVerdict,
          meta: auditMeta,
        });
      }
      const explicitAuditId = (typeof flags['audit-id'] === 'string' && flags['audit-id'].trim())
        || String(process.env.AGENT_GOVERNOR_AUDIT_ID || '').trim();
      let writtenReceipt = null;
      if (explicitAuditId && !selfAudit) {
        try {
          const written = writeAtomicAuditReceipt({
            audit_id: explicitAuditId,
            workspace_id: root,
            evidence_digest: auditedRevision,
            tier: auditMeta.tier,
            adapter: res.id,
            family: res.spec.effectiveFamily || res.spec.family || '',
            verdict: auditVerdict,
            finished_at: new Date().toISOString(),
          });
          writtenReceipt = written?.receipt || null;
        } catch (err) {
          process.stderr.write(`[agent-governor] atomic receipt write warning: ${err?.message || String(err)}\n`);
        }
      }
      const requestedAuditor = typeof flags.auditor === 'string' && flags.auditor.trim()
        ? flags.auditor.trim()
        : (policy.roles?.auditor || '');
      const didFailover = Boolean(requestedAuditor && res.id !== requestedAuditor);
      // The envelope carries the verdict, the scope and the provenance that really ran as fields:
      // the tracker must not re-derive any of them from the audit text.
      console.log(
        JSON.stringify(
          {
            workspace_type: workspaceType,
            ...(isolation === 'silo' && requestedPrompt ? { promptOmitted: true } : {}),
            ...(plainCheck ? { manifest_digest: plainCheck.manifest.digest, baseline_path: plainCheck.baselinePath, plain_diff: plainCheck.diff } : {}),
            auditor: res.id,
            ...(selfAudit ? { selfAudit: true } : {}),
            ...(didFailover ? { failover: true, failoverFrom: requestedAuditor, failoverReason: res.failures } : {}),
            family: res.spec.effectiveFamily || res.spec.family,
            tier: auditMeta.tier,
            model: reportedModel,
            status: 'ok',
            verdict: auditVerdict,
            finished_at: new Date().toISOString(),
            isolation,
            root,
            revision: auditedRevision,
            receiptWritten: Boolean(writtenReceipt),
            ...(writtenReceipt
              ? {
                  receiptNonce: writtenReceipt.nonce,
                  receiptSignature: writtenReceipt.signature,
                }
              : {}),
            audit: res.output,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      if (error.all4RUnavailable) {
        // Antifragile graceful degradation: never deadlock the founder when all 4R LLMs are down.
        console.log(
          JSON.stringify(
            {
              mode: 'STRATUM_0_ONLY',
              status: 'error',
              reason: 'All 4R cross-family auditors unavailable or circuit-open; proceed with local 3RI CPU gates + human review.',
              revision: auditedRevision,
              failures: error.failures,
              recommendedCommand: 'npm test && agent-governor check --repo .',
            },
            null,
            2,
          ),
        );
        process.exitCode = 2;
        return;
      }
      throw error;
    }
    return;
    } finally {
      if (auditSignalHandlers) {
        try { process.removeListener('SIGINT', auditSignalHandlers.SIGINT); } catch {}
        try { process.removeListener('SIGTERM', auditSignalHandlers.SIGTERM); } catch {}
      }
      if (auditRunRelease) {
        try { auditRunRelease(); } catch {}
      }
    }
  }

  if (action === 'arbitrate') {
    const question = typeof flags.question === 'string' ? flags.question : positional.join(' ');
    if (!question) throw new Error('Usage: brain-coordinator arbitrate --question "<dispute>" [--evidence "<text>"]');
    const cpPath = join(dir, 'handoff.json');
    const priorCp = existsSync(cpPath) ? JSON.parse(readFileSync(cpPath, 'utf8')) : null;
    const currentRev = revision(root);
    const sameRev = priorCp?.revision === currentRev;
    const explicitExec = typeof flags.executor === 'string' ? flags.executor : '';
    const explicitAud = typeof flags.auditor === 'string' ? flags.auditor : '';
    const inheritExecFam = sameRev && (!explicitExec || explicitExec === priorCp?.executor);
    const inheritAudFam = sameRev && (!explicitAud || explicitAud === priorCp?.auditor);
    const roles = resolveRoles(policy, {
      executorOverride: explicitExec || (sameRev ? (priorCp?.executor || '') : ''),
      auditorOverride: explicitAud || (sameRev ? (priorCp?.auditor || '') : ''),
      arbiterOverride: typeof flags.arbiter === 'string' ? flags.arbiter : '',
      forbidAuditorFamilies: inheritExecFam && priorCp?.executorFamily ? [priorCp.executorFamily] : [],
      forbidArbiterFamilies: [
        inheritAudFam ? priorCp?.auditorFamily : '',
      ].filter(Boolean),
      health: loadHealth(),
      isAvailable: isAdapterAvailable,
    });
    if (!roles.arbiter.id || !roles.arbiter.spec) {
      console.log(JSON.stringify({ arbiter: 'vacant', escalateToHuman: true, skipped: roles.arbiter.skipped }, null, 2));
      return;
    }
    const prompt =
      'Independent third-family arbiter (CLEAN-ROOM SILO). Two agents disagree after reviewing the same evidence. ' +
      'Prefer a deterministic local check if one settles the dispute; otherwise state the trade-off cleanly for human decision.\n' +
      JSON.stringify({ question, evidence: flags.evidence || '', revision: revision(root) });
    const verdict = await invokeAdapter(roles.arbiter.id, roles.arbiter.spec, {
      mode: 'audit',
      root,
      prompt,
      tier: 'frontier',
    });
    recordSuccess(roles.arbiter.id);
    console.log(
      JSON.stringify({ arbiter: roles.arbiter.id, family: roles.arbiter.spec.effectiveFamily || roles.arbiter.spec.family, verdict }, null, 2),
    );
    return;
  }

  if (action !== 'resume') {
    throw Error(
      'Usage: brain-coordinator status | capsule | models | health | policy | context | audit | council | resume [task] | arbitrate | lock-status | recover',
    );
  }

  const executorOverride = typeof flags.executor === 'string' ? flags.executor : 'dsh';
  const auditorOverride = typeof flags.auditor === 'string' ? flags.auditor : '';
  const initialRoles = resolveRoles(policy, {
    executorOverride,
    auditorOverride,
    health: loadHealth(),
    isAvailable: isAdapterAvailable,
  });
  if (!initialRoles.executor.id || !initialRoles.executor.spec) {
    throw new Error('No eligible write-capable executor available for resume');
  }
  let currentOwner = initialRoles.executor.spec.ledgerOwner || 'DEEPSEEK';
  let release = acquireWriter(root, currentOwner, undefined, { app: initialRoles.executor.id });
  let lockReleased = false;
  const releaseWriterOnce = () => {
    if (!lockReleased) {
      lockReleased = true;
      release();
    }
  };

  try {
    const context = handoff(root);
    const transferred = acceptHandoff(context, currentOwner) || context.checkpoint?.transferred === true;
    const task = positional.join(' ') || 'Continue the pending task in this worktree.';
    const prior = context.checkpoint;
    const objective = context.native?.objective || prior?.objective || task;
    const packet = { ...context, task };
    const sameTaskIdentity = Boolean(prior?.taskId && prior?.task === task && prior?.objective === objective);
    const taskId = deriveTaskId({
      explicit: typeof flags['task-id'] === 'string' ? flags['task-id'] : '',
      prior: sameTaskIdentity ? prior.taskId : '',
      objective,
      task,
      revisionHash: context.head,
    });
    const checkpoint = {
      taskId,
      objective,
      task,
      transferred,
      source: context.native ? 'antigravity' : (prior?.source || 'cli'),
      executor: initialRoles.executor.id,
      head: context.head,
    };
    const samePendingReview =
      prior?.phase === 'awaiting-audit' &&
      prior.task === task &&
      prior.objective === objective &&
      (!prior.taskId || prior.taskId === taskId) &&
      prior.revision === revision(root);

    let report = samePendingReview ? prior.report : null;
    let activeExecutor = samePendingReview ? (prior.executor || initialRoles.executor.id) : initialRoles.executor.id;

    if (!samePendingReview) {
      saveCheckpoint(root, {
        ...checkpoint,
        phase: 'executor-running',
        previousReport: prior?.report || prior?.previousReport || null,
      });
      const execRes = await runWithFallback(
        policy,
        'executor',
        { executorOverride, auditorOverride, rev: context.revision },
        (id, spec) => {
          const nextOwner = spec.ledgerOwner || id.toUpperCase();
          if (nextOwner !== currentOwner) {
            if (context.dialogue && parseDiskLock(context.dialogue) === currentOwner && !transferLedgerOwner(context, currentOwner, nextOwner)) {
              throw new Error(`Ledger changed or could not transfer DISK_LOCK from ${currentOwner} to ${nextOwner}`);
            }
            releaseWriterOnce();
            release = acquireWriter(root, nextOwner, undefined, { app: id });
            lockReleased = false;
            currentOwner = nextOwner;
          }
          return invokeAdapter(id, spec, {
            mode: 'execute',
            root,
            tier: 'frontier',
            writerToken: release.token,
            prompt:
              'Continue the supplied task from the local ledger and current working tree. Preserve existing edits. Run targeted tests. Leave commits and irreversible actions to the human. An independent cross-family auditor reviews after this turn in clean-room silo mode.\n' +
              JSON.stringify(packet),
          });
        },
      );
      report = execRes.output;
      activeExecutor = execRes.id;
      const activeExecutorFamily = execRes.spec.effectiveFamily || execRes.spec.family;
      const producedRevision = revision(root);
      safeAppendTaskEvent(join(dir, 'task-ledger.jsonl'), {
        taskId,
        worktree: root,
        baseRevision: context.head || '',
        candidateHash: producedRevision,
        writerEpoch: release.writerEpoch || 0,
        policyVersion: policy.version || 2,
        actor: activeExecutor,
        family: activeExecutorFamily || '',
        eventType: 'EXECUTE',
        decision: 'allow',
      });
      saveCheckpoint(root, {
        ...checkpoint,
        executor: activeExecutor,
        executorFamily: activeExecutorFamily,
        phase: 'awaiting-audit',
        revision: producedRevision,
        report,
      });
    }

    // Release exclusive writer lock before read-only audit (revision check guards against concurrent writes).
    releaseWriterOnce();

    // Clean-Room Silo audit: pass ONLY objective + revision + changes (NO executor report/narrative!).
    const auditedRevision = revision(root);
    const resumeCp = existsSync(join(dir, 'handoff.json')) ? JSON.parse(readFileSync(join(dir, 'handoff.json'), 'utf8')) : null;
    const resumeExecFamily = resumeCp?.revision === auditedRevision ? (resumeCp?.executorFamily || '') : '';
    const auditRes = await runWithFallback(
      policy,
      'auditor',
      {
        executorOverride: activeExecutor,
        auditorOverride,
        forbidAuditorFamilies: resumeExecFamily ? [resumeExecFamily] : [],
        rev: auditedRevision,
      },
      (id, spec) =>
        invokeAdapter(id, spec, {
          mode: 'audit',
          root,
          tier: 'frontier',
          prompt:
            'Independent read-only audit (CLEAN-ROOM SILO). Inspect the current staged, unstaged and untracked changes and relevant tests directly on disk. Report findings with evidence.\n' +
            JSON.stringify({ task, objective, revision: auditedRevision, changes: context.changes }),
        }),
    );

    // Independence before persistence: a verdict produced by the family that executed the work, by
    // the family that owns the checkpoint, or by the family that invoked this CLI must never be
    // counted as an independent verifier.
    const auditorFamily = String(auditRes.spec.effectiveFamily || auditRes.spec.family || '');
    const activeExecutorSpec = policy.adapters?.[activeExecutor];
    const activeExecutorFamily =
      resumeExecFamily ||
      (activeExecutorSpec
        ? String(inferFamilyFromModel(resolveModelForAdapter(activeExecutorSpec, 'frontier').model, activeExecutorSpec.family) || '')
        : '');
    const checkpointApp = String(resumeCp?.app || resumeCp?.source || prior?.app || prior?.source || '').trim().toLowerCase();
    const checkpointAppFamily = checkpointApp ? String(policy.adapters?.[checkpointApp]?.family || '') : '';
    const selfAudit = Boolean(auditorFamily) &&
      [activeExecutorFamily, checkpointAppFamily, callerFamily()].some((f) => f && f === auditorFamily);

    // Briefly re-acquire writer.lock atomically (<5ms) to eliminate TOCTOU when persisting review-returned + finishHandoff.
    const finalizeRelease = acquireWriter(root, currentOwner, undefined, { app: activeExecutor, phase: 'finalize-review' });
    try {
      if (revision(root) !== auditedRevision) {
        recordQuotaInvalidation(auditRes.id, {
          reason: 'WORKTREE_CHANGED_DURING_REVIEW',
          revision: auditedRevision,
        });
        throw Error('Worktree changed during review; audit is invalid');
      }
      const latestCp = existsSync(join(dir, 'handoff.json')) ? JSON.parse(readFileSync(join(dir, 'handoff.json'), 'utf8')) : null;
      if (latestCp && (latestCp.task !== task || latestCp.objective !== objective || latestCp.revision !== auditedRevision)) {
        throw Error('Checkpoint changed during review; refusing to overwrite newer resume state');
      }
      saveCheckpoint(root, {
        ...checkpoint,
        transferred: false,
        executor: activeExecutor,
        executorFamily: resumeExecFamily || undefined,
        auditor: auditRes.id,
        auditorFamily: auditRes.spec.effectiveFamily || auditRes.spec.family,
        ...(selfAudit ? { selfAudit: true } : {}),
        phase: 'review-returned',
        revision: auditedRevision,
        report,
        audit: auditRes.output,
      });
      const resumeEffectiveModel = resolveModelForAdapter(auditRes.spec, 'frontier');
      const resumeMeta = {
        model: Object.hasOwn(auditRes.spec, 'actualModel') ? auditRes.spec.actualModel : (resumeEffectiveModel.model || ''),
        tier: Object.hasOwn(auditRes.spec, 'actualTier') ? auditRes.spec.actualTier : (resumeEffectiveModel.tier || 'frontier'),
        effort: Object.hasOwn(auditRes.spec, 'actualEffort') ? auditRes.spec.actualEffort : (resumeEffectiveModel.effort || ''),
      };
      safeAppendTaskEvent(join(dir, 'task-ledger.jsonl'), {
        taskId,
        worktree: root,
        baseRevision: context.head || '',
        candidateHash: auditedRevision,
        writerEpoch: finalizeRelease.writerEpoch || 0,
        policyVersion: policy.version || 2,
        actor: auditRes.id,
        family: auditRes.spec.effectiveFamily || auditRes.spec.family || '',
        eventType: selfAudit ? 'AUDIT_VERDICT_SELF' : 'AUDIT_VERDICT',
        verdict: extractAuditVerdict(auditRes.output, auditRes.spec.effectiveFamily || auditRes.spec.family || ''),
        meta: resumeMeta,
      });
      if (transferred) finishHandoff(context, currentOwner);
    } finally {
      finalizeRelease();
    }
    console.log(
      JSON.stringify(
        {
          executor: activeExecutor,
          auditor: auditRes.id,
          ...(selfAudit ? { selfAudit: true } : {}),
          arbiter: auditRes.roles.arbiter.id || 'vacant',
          isolation: 'silo',
          revision: auditedRevision,
          report,
          audit: auditRes.output,
        },
        null,
        2,
      ),
    );
  } finally {
    releaseWriterOnce();
  }
}
