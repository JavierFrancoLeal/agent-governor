#!/usr/bin/env node
// Dual-Brain PreToolUse Commit/Push & State-Tamper Guard v3.1
// Verify each Git target against fresh, independent family votes.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  reconcileAndReadState,
  consumeHumanOverride,
  reconcileAuditReceipts,
  updateStateLocked,
  readActivePairConfig,
  getEffectiveAuditView,
  shouldYieldForAuditor,
  isRoundCapFrozen,
  buildRoundCapEscalationCard,
  STATE_DIR,
  POLICY_PATH,
} from './brain-coordinator-state.mjs';
import { auditSnapshot } from './audit-snapshot.mjs';
import { isReadOnlyShellCommand } from '../brain/coordinator.mjs';
import { evaluateFanOutBudget, DEFAULT_FANOUT_LIMITS, resolveFanOutLimit, resolveFanOutTurnKey } from '../brain/shadow-graduation.mjs';
const { runGovernorCheck } = await import("../governor.mjs");

const DELEGATION_FANOUT_TOOLS = new Set(['invoke_subagent', 'run_workflow', 'swarm']);
const SWARM_READONLY_ACTIONS = new Set(['models', 'status']);
// Swarm lifecycle operations do not spawn workers. They must stay usable at the fan-out
// cap so an executor can stop or re-label workers instead of deadlocking with live workers.
const SWARM_MANAGEMENT_ACTIONS = new Set(['kill', 'title', 'model']);

const FILE_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const GOVERNANCE_MODULE_RE = /(?:(?:brain-coordinator-(?:tracker|state|stop-guard|commit-guard)|audit-snapshot|antigravity-hook|antigravity-dispatch|resolve-governor)\.mjs|\.gemini\/config\/hooks\.json)\b/i;

// Only exempt standalone readers. A pipe, substitution or second command
// could turn an otherwise harmless read into execution.
function runsGovernanceModule(cmd) {
  const normalized = cmd.replace(/\\\r?\n/g, '').replace(/['"\\]/g, '');
  if (!GOVERNANCE_MODULE_RE.test(normalized)) return false;
  // Quoted grep patterns can contain shell punctuation.
  const syntax = cmd.replace(/'[^']*'|"[^"\\$\x60]*"/g, 'word');
  if (/['"\\;&|<>$\x60()\r\n]/.test(syntax)) return true;
  const line = cmd.trim().replace(/^\/(?:usr\/)?bin\//, '');
  if (/^(?:cat|grep|head|tail)\s/.test(line)) return false;
  return !/^sed\s+-n\s+['"]?(?:\d+(?:,\d+)?)?p['"]?\s+/.test(line);
}

const STATE_PATH_RE =
  /(?:^|[\s"'=/~])(?:\.dsh(?![/\w.-]*dialogue\.md)(?:\/|["'\s]|$)|\.agent-governor\/state\b|(?:\.agent-governor|\.brain-coordinator|\.trasunto-brain)\/(?:trust|dsh-governance|overrides|overrides-consumed)(?:\/|["'\s]|$)|(?:\.agent-governor|\.brain-coordinator|\.trasunto-brain)\/(?:policy\.json|overrides-log\.jsonl|antigravity-hook\.mjs)\b|\.gemini\/config\/hooks\.json\b)/i;
const SHELL_STATE_MUTATION_OP_RE =
  /(?:(?<![0-9&=])>{1,2}(?!\s*&)(?!\s*\/dev\/null\b)|\b(?:rm|mv|cp|truncate|tee|sed\s+-i|perl\s+-i|chmod|chown|unlink|rmdir)\b)/i;
const CODE_STATE_MUTATION_OP_RE =
  /\b(?:writeFile(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|rename(?:Sync)?|truncate(?:Sync)?)\b/i;

function maskQuotedShellText(cmd) {
  let out = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        out += '  ';
        i += 1;
      } else if (ch === '"') {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
    } else if (ch === '\\' && i + 1 < cmd.length) {
      out += ch + cmd[i + 1];
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}


function resolveWithSymlinks(p) {
  const expanded = String(p).replace(/^~(?=\/|$)/, os.homedir());
  const isAbs = path.isAbsolute(expanded);
  const rawBase = isAbs ? '/' : process.cwd();
  const parts = expanded.split(/[\\/]+/).filter(Boolean);
  let cur = isAbs ? '/' : rawBase;
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      try {
        cur = fs.realpathSync(cur);
      } catch {
        // parent may not exist yet
      }
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, part);
    try {
      cur = fs.realpathSync(next);
    } catch {
      cur = next;
    }
  }
  return cur;
}

function isProtectedGovernancePath(targetPath) {
  if (!targetPath) return false;
  const norm = resolveWithSymlinks(targetPath).replace(/\\/g, '/');
  const normStateDir = resolveWithSymlinks(STATE_DIR).replace(/\\/g, '/');

  if (norm === normStateDir || norm.startsWith(`${normStateDir}/`)) return true;

  if (/\/\.dsh\/pair\.json$/i.test(norm)) return true;
  if (/\/(?:\.agent-governor|\.brain-coordinator|\.trasunto-brain)\/(?:trust|dsh-governance|overrides|overrides-consumed)(?:\/|$)/i.test(norm)) return true;
  if (/\/(?:\.agent-governor|\.brain-coordinator|\.trasunto-brain)\/overrides-log\.jsonl$/i.test(norm)) return true;
  if (/\/(?:\.agent-governor|\.brain-coordinator|\.trasunto-brain)\/(?:policy\.json|antigravity-hook\.mjs)$/i.test(norm)) return true;
  if (/\/\.gemini\/config\/hooks\.json$/i.test(norm)) return true;
  return false;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
]);

const MUTATING_SUBCOMMANDS = new Set([
  'commit',
  'push',
  'merge',
  'rebase',
  'cherry-pick',
  'am',
  'revert',
  'reset',
  'rm',
  'mv',
  'clean',
  'apply',
]);

function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[++i];
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (ch === '|' && cmd[i + 1] === '|') i += 1;
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < seg.length) {
        cur += seg[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < seg.length) {
      cur += seg[++i];
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function inspectGitCommands(cmd) {
  const segments = splitShellSegments(cmd);
  let hasMutatingGit = false;
  let hasCommitOrPush = false;
  let sawDirChange = false;
  const operations = [];

  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    let idx = 0;
    while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || tokens[idx] === 'env' || tokens[idx] === 'command' || tokens[idx] === 'time')) {
      idx += 1;
    }
    if (idx >= tokens.length) continue;

    const bin = path.basename(tokens[idx]);
    if (bin === 'cd' || bin === 'pushd' || bin === 'popd') {
      sawDirChange = true;
      continue;
    }
    if (bin === 'gh' && tokens[idx + 1] === 'pr' && tokens[idx + 2] === 'merge') {
      hasMutatingGit = true;
      hasCommitOrPush = true;
      operations.push({ isCommitOrPush: true, action: 'push', destination: tokens.slice(idx + 3).join(' '), cDirs: [], hasCustomGitDir: false, afterDirChange: sawDirChange });
      continue;
    }
    if (bin !== 'git') continue;

    const cDirs = [];
    let hasCustomGitDir = false;
    let i = idx + 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const tok = tokens[i];
      if (tok === '--') {
        i += 1;
        break;
      }
      if (tok === '-C') {
        if (i + 1 < tokens.length) cDirs.push(tokens[i + 1]);
        i += 2;
        continue;
      }
      if (tok.startsWith('-C') && tok.length > 2) {
        cDirs.push(tok.slice(2));
        i += 1;
        continue;
      }
      if (tok === '--git-dir' || tok === '--work-tree') {
        hasCustomGitDir = true;
        i += 2;
        continue;
      }
      if (tok.startsWith('--git-dir=') || tok.startsWith('--work-tree=')) {
        hasCustomGitDir = true;
        i += 1;
        continue;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
        i += 2;
        continue;
      }
      i += 1;
    }

    const sub = tokens[i] || '';
    const subArgs = tokens.slice(i + 1);
    if (!sub) continue;

    let isMutating = false;
    if (MUTATING_SUBCOMMANDS.has(sub)) {
      isMutating = true;
    } else if (sub === 'stash') {
      isMutating = subArgs.length === 0 || ['push', 'pop', 'apply', 'drop', 'clear'].includes(subArgs[0]);
    } else if (sub === 'branch') {
      isMutating = subArgs.some((a) => /^-[dDmMcC]$/.test(a) || /^--(?:delete|move|copy)$/.test(a));
    } else if (sub === 'remote') {
      const firstPos = subArgs.find((a) => !a.startsWith('-')) || '';
      isMutating = ['add', 'remove', 'rm', 'rename', 'set-url', 'prune'].includes(firstPos);
    } else if (sub === 'worktree') {
      isMutating = ['add', 'remove', 'prune'].includes(subArgs[0] || '');
    } else if (sub === 'fetch') {
      isMutating = subArgs.includes('--prune') || subArgs.includes('-p');
    } else if (sub === 'tag') {
      const isList = subArgs.length === 0 || subArgs.some((a) => a === '-l' || a === '--list');
      isMutating = !isList;
    }

    if (isMutating) {
      const isCommitOrPush = sub === 'commit' || sub === 'push';
      hasMutatingGit = true;
      if (isCommitOrPush) hasCommitOrPush = true;
      const action = sub === 'commit' || sub === 'push' ? sub : '';
      const destination = sub === 'push'
        ? subArgs.join(' ')
        : '';
      operations.push({ isCommitOrPush, action, destination, cDirs, hasCustomGitDir, afterDirChange: sawDirChange });
    }
  }

  return { hasMutatingGit, hasCommitOrPush, operations };
}

try {
  // Never blanket-allow a session just because it claims an auditor origin/depth.
  // DUAL_BRAIN_ORIGIN=dsh|codex|minimax and BRAIN_AUDITOR_DEPTH are set for delegated
  // executors too; an early yield here would bypass fan-out, commit, and tamper guards.
  // Read-only auditors are restricted by their host hook; the commit guard must still
  // evaluate every tool call. `shouldYieldForAuditor` remains used as the explicit
  // callerIsAuditor signal for anti-recursion below.
  const raw = fs.readFileSync(0, 'utf8');
  const payload = raw.trim() ? JSON.parse(raw) : {};
  const tc = payload.toolCall || {};
  const toolName = String(tc.name || '').toLowerCase();
  const args = tc.args || tc.arguments || {};

  // BLOCKER 1 fix: deny file-write tools targeting canonical state and policy, or .dsh/pair.json
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const targetPath = String(args.Path || args.TargetFile || args.file_path || args.path || '');
    if (isProtectedGovernancePath(targetPath)) {
      process.stdout.write(
        JSON.stringify({
          decision: 'deny',
          reason: `[DUAL-BRAIN TAMPER GUARD] Direct file write to protected governance path (${path.basename(targetPath)}) is blocked.`,
        }),
      );
      process.exit(0);
    }
    // Mechanical 2-round Round Cap (5R escalation freeze, #loop-002 / P1-2).
    const writeConvId = String(payload.conversationId || '');
    if (writeConvId) {
      const writeCfg = readActivePairConfig(payload.cwd || '');
      const { exists, state } = reconcileAndReadState(writeConvId, writeCfg);
      if (exists && !state?.bypassRequested && isRoundCapFrozen(state)) {
        const card = buildRoundCapEscalationCard(state);
        const opts = card.options.map((o, i) => `${i + 1}) ${o.label}`).join(' | ');
        process.stdout.write(
          JSON.stringify({
            decision: 'force_ask',
            reason: `[BRAIN COORDINATOR ROUND CAP] ${card.summary} Options: ${opts}.`,
          }),
        );
        process.exit(0);
      }
    }
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  // F05 (L-MINIMAX-04): PreToolUse hard fan-out gate — block excess subagent/swarm/workflow spawns BEFORE execution.
  if (DELEGATION_FANOUT_TOOLS.has(toolName)) {
    const swarmAction = String(args.action || '').toLowerCase();
    if (
      toolName === 'swarm' &&
      (SWARM_READONLY_ACTIONS.has(swarmAction) || SWARM_MANAGEMENT_ACTIONS.has(swarmAction))
    ) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      process.exit(0);
    }
    // F05 (I6): fail closed if an existing policy.json is unreadable or corrupt.
    if (fs.existsSync(POLICY_PATH)) {
      try {
        const rawPolicy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
        if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
          throw new Error('non-object policy');
        }
      } catch {
        process.stdout.write(JSON.stringify({
          decision: 'deny',
          reason: '[FAN-OUT CAP GATE] Policy file is unreadable or corrupt (fail-closed).',
        }));
        process.exit(0);
      }
    }
    const delConvId = String(payload.conversationId || '');
    const delCwd = String(payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');
    const delCfg = readActivePairConfig(delCwd);
    const { exists: delExists, state: delState } = delConvId ? reconcileAndReadState(delConvId, delCfg) : { exists: false, state: null };
    const turnKey = delExists ? resolveFanOutTurnKey(delState, Date.now()) : '';
    const fo = delExists && delState?.fanOut && typeof delState.fanOut === 'object' ? delState.fanOut : {};
    const subThisTurn = String(fo.turnKey || '') === turnKey ? Math.max(0, Number(fo.subagentsThisTurn) || 0) : 0;
    const spawnCount = toolName === 'swarm'
      ? Math.max(1, Number(args.n) || 0, Array.isArray(args.tasks) ? args.tasks.length : 0)
      : 1;
    const depth = Math.max(0, Number(process.env.BRAIN_AUDITOR_DEPTH || payload.auditorDepth || 0) || 0);
    const delFanOut = delCfg?.fanOut || delCfg?.fanout || {};
    const limits = {
      maxSubagentsPerTurn: resolveFanOutLimit(delFanOut.maxSubagentsPerTurn, DEFAULT_FANOUT_LIMITS.maxSubagentsPerTurn),
      maxDepth: resolveFanOutLimit(delFanOut.maxDepth, DEFAULT_FANOUT_LIMITS.maxDepth),
      maxAuditorCallsPerHour: resolveFanOutLimit(delFanOut.maxAuditorCallsPerHour, DEFAULT_FANOUT_LIMITS.maxAuditorCallsPerHour),
    };
    const fanCheck = evaluateFanOutBudget({
      subagentsThisTurn: subThisTurn + (spawnCount - 1),
      depth,
      callerIsAuditor: shouldYieldForAuditor(process.env) || Boolean(payload.callerIsAuditor),
      targetIsAuditor: false,
      limits,
    });
    if (!fanCheck.allowed) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `[FAN-OUT CAP EXCEEDED] ${fanCheck.reason} — delegation blocked before execution.`,
      }));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  if (toolName !== 'run_command') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  const cmd = String(args.CommandLine || args.command || args.cmd || '');
  if (!cmd) {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  // Auditors must be able to inspect governance code (e.g. `git diff -- src/hooks/...`).
  // Exempt only commands that the strict read-only classifier proves harmless; direct
  // execution/import remains denied below.
  if (runsGovernanceModule(cmd) && !isReadOnlyShellCommand(cmd)) {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: '[DUAL-BRAIN TAMPER GUARD] Direct execution or import of governance hooks is blocked.',
    }));
    process.exit(0);
  }

  const unquotedShell = maskQuotedShellText(cmd);
  if (STATE_PATH_RE.test(cmd) && (SHELL_STATE_MUTATION_OP_RE.test(unquotedShell) || CODE_STATE_MUTATION_OP_RE.test(cmd))) {
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: '[DUAL-BRAIN TAMPER GUARD] Direct modification of governance state or policy is blocked (human terminal only).',
      }),
    );
    process.exit(0);
  }

  const gitInfo = inspectGitCommands(cmd);

  // Mechanical 2-round Round Cap on shell channel (F2): block mutating shell commands
  // while frozen, while keeping read-only inspection / brain CLI commands available.
  const shellConvId = String(payload.conversationId || '');
  if (shellConvId) {
    const shellCwd = String(args.Cwd || args.cwd || payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');
    const { exists: shExists, state: shState } = reconcileAndReadState(shellConvId, readActivePairConfig(shellCwd));
    if (shExists && !shState?.bypassRequested && isRoundCapFrozen(shState)) {
      // Fail-closed during 5R Round Cap freeze: allow only strictly verified read-only shell commands
      // (blocks arbitrary node -e / python3 -c / git checkout -- . / redirect mutations).
      if (!isReadOnlyShellCommand(cmd)) {
        const card = buildRoundCapEscalationCard(shState);
        const opts = card.options.map((o, i) => `${i + 1}) ${o.label}`).join(' | ');
        process.stdout.write(
          JSON.stringify({
            decision: 'force_ask',
            reason: `[BRAIN COORDINATOR ROUND CAP] ${card.summary} Options: ${opts}.`,
          }),
        );
        process.exit(0);
      }
    }
  }

  if (!gitInfo.hasMutatingGit) {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  const convId = String(payload.conversationId || '');
  if (!convId) {
    process.stdout.write(
      JSON.stringify({
        decision: 'force_ask',
        reason: '[DUAL-BRAIN COMMIT/PUSH GATE] Missing conversationId; explicit human confirmation required.',
      }),
    );
    process.exit(0);
  }

  const cwd = String(args.Cwd || args.cwd || payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');
  const { corrupt, state } = reconcileAndReadState(convId, readActivePairConfig(cwd));
  if (corrupt) {
    process.stdout.write(
      JSON.stringify({
        decision: 'force_ask',
        reason: '[DUAL-BRAIN COMMIT/PUSH GATE] Enforcement state file is corrupt (fail-closed). Confirm manually or re-run cross-family audit.',
      }),
    );
    process.exit(0);
  }

  // A conversational opt-out cannot approve a Git side effect.

  // Per-operation cryptographic revision check + Stratum-0 Agent Governor gate:
  // Each mutating git command in a chained shell line is verified independently against its own resolved repository.
  const ALLOWED_GOV_VERDICTS = new Set(['PASS', 'WARN']);
  const checkedGovRoots = new Set();

  for (const op of gitInfo.operations) {
    if (op.hasCustomGitDir) {
      process.stdout.write(
        JSON.stringify({
          decision: 'force_ask',
          reason:
            `[AGENT GOVERNOR STRATUM-0 GATE] Explicit --git-dir / --work-tree override requires manual confirmation (fail-closed).`,
        }),
      );
      process.exit(0);
    }

    const nonEmptyCDirs = op.cDirs.filter((d) => d !== '');
    if (op.afterDirChange && !(nonEmptyCDirs.length > 0 && path.isAbsolute(nonEmptyCDirs[0]))) {
      process.stdout.write(
        JSON.stringify({
          decision: 'force_ask',
          reason:
            `[AGENT GOVERNOR STRATUM-0 GATE] Mutating git command after shell cd/pushd cannot be statically bound to a single audited repository (fail-closed). ` +
            `Run \`git -C <absPath> ...\` directly, or explicitly approve to bypass.`,
        }),
      );
      process.exit(0);
    }
    const gitCTarget = nonEmptyCDirs.length > 0 ? nonEmptyCDirs[nonEmptyCDirs.length - 1] : '';
    if (!cwd && nonEmptyCDirs.length && !path.isAbsolute(nonEmptyCDirs[0])) {
      process.stdout.write(JSON.stringify({ decision: 'force_ask', reason: 'Relative Git target without a working directory.' }));
      process.exit(0);
    }
    let targetRepoCwd = cwd;
    if (nonEmptyCDirs.length > 0) {
      let base = cwd || process.cwd();
      for (const dir of nonEmptyCDirs) {
        base = path.isAbsolute(dir) ? dir : path.resolve(base, dir);
      }
      targetRepoCwd = base;
    }

    const target = auditSnapshot(targetRepoCwd);
    const resolvedRepoRoot = target?.root;
    const config = readActivePairConfig(targetRepoCwd);
    const tryConsumeQuorumOverride = () =>
      op.isCommitOrPush && op.action
        ? consumeHumanOverride({
        repoRoot: resolvedRepoRoot || '',
        revision: target?.rev || '',
        actions: [op.action],
        destination: op.destination || '',
          })
        : null;
    let effectiveState = state;
    try {
      const rec = updateStateLocked(convId, (s) => {
        reconcileAuditReceipts(s, config, target);
        return true;
      });
      if (rec.lockTimedOut) {
        process.stdout.write(
          JSON.stringify({
            decision: 'force_ask',
            reason: '[DUAL-BRAIN COMMIT/PUSH GATE] State lock timed out while reconciling signed audit receipts (fail-closed).',
          }),
        );
        process.exit(0);
      }
      effectiveState = rec.state || state;
    } catch (error) {
      process.stdout.write(
        JSON.stringify({
          decision: 'force_ask',
          reason: '[DUAL-BRAIN COMMIT/PUSH GATE] Receipt reconciliation failed (fail-closed): ' + String(error?.message || error),
        }),
      );
      process.exit(0);
    }
    const view = getEffectiveAuditView(effectiveState, config, target, effectiveState.lastMutationStep || 0);
    if (!target?.rev || !view.satisfied) {
      const quorumOverridden = Boolean(
        target?.rev && view && !view.satisfied && tryConsumeQuorumOverride()
      );
      if (!quorumOverridden) {
        process.stdout.write(JSON.stringify({
          decision: 'force_ask',
          reason: `[AGENT GOVERNOR STRATUM-0 GATE] Verified ${view.count}/${config.minIndependentVerifiers} independent families for ${resolvedRepoRoot || 'unresolved repository'}. Run fresh standard or frontier audits against this revision.`,
        }));
        process.exit(0);
      }
    }

    if (op.isCommitOrPush) {
      if (checkedGovRoots.has(resolvedRepoRoot)) continue;
      checkedGovRoots.add(resolvedRepoRoot);

      let gov = null;
      try {
        gov = runGovernorCheck({ repoRoot: resolvedRepoRoot });
      } catch (err) {
        process.stdout.write(
          JSON.stringify({
            decision: 'force_ask',
            reason:
              `[AGENT GOVERNOR STRATUM-0 GATE] Governor execution error (fail-closed): ${err?.message || String(err)}. ` +
              `Inspect repo integrity and re-run \`agent-governor check --repo .\`, or explicitly approve to bypass.`,
          }),
        );
        process.exit(0);
      }

      const verdict = gov && typeof gov.verdict === 'string' ? gov.verdict : '';
      if (!ALLOWED_GOV_VERDICTS.has(verdict)) {
        let details = 'deterministic blocker or unrecognized verdict';
        try {
          const rawFindings = Array.isArray(gov?.envelope?.findings) ? gov.envelope.findings : [];
          const blockers = rawFindings
            .filter((f) => f && typeof f === 'object' && f.severity === 'BLOCK')
            .slice(0, 5)
            .map((f) => {
              const oracle = typeof f.oracle === 'string' && f.oracle ? f.oracle : 'governor';
              const msg = typeof f.message === 'string' && f.message ? f.message : 'blocker';
              return `[${oracle}] ${msg}`;
            })
            .join(' | ');
          const summary = typeof gov?.envelope?.summary === 'string' ? gov.envelope.summary : '';
          details = blockers || summary || details;
        } catch {
          // keep safe fallback string (never throw out to outer catch)
        }
        const dur = typeof gov?.durationMs === 'number' ? gov.durationMs : '?';
        process.stdout.write(
          JSON.stringify({
            decision: 'force_ask',
            reason:
              `[AGENT GOVERNOR STRATUM-0 GATE] Pre-commit/push check ${verdict || 'INVALID'} (${dur}ms, 0 LLM tokens): ` +
              `${details}. ` +
              `Fix the blocker(s) and re-run \`agent-governor check --repo .\`, or explicitly approve to bypass.`,
          }),
        );
        process.exit(0);
      }
      if (op.action === 'commit') {
        try {
          const expectedTree = execFileSync('git', ['-C', resolvedRepoRoot, 'write-tree'], {
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (expectedTree) {
            updateStateLocked(convId, (s) => {
              if (!s.pendingCommitTrees || typeof s.pendingCommitTrees !== 'object') {
                s.pendingCommitTrees = {};
              }
              s.pendingCommitTrees[resolvedRepoRoot] = {
                tree: expectedTree,
                revision: target?.rev || '',
                at: new Date().toISOString(),
              };
              return true;
            });
          }
        } catch {}
      }
    }
  }

  process.stdout.write(JSON.stringify({ decision: 'allow' }));
} catch {
  process.stdout.write(JSON.stringify({ decision: 'force_ask', reason: 'Unable to verify Git operation.' }));
}
