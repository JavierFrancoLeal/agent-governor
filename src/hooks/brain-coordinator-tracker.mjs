#!/usr/bin/env node
// Dual-Brain PostToolUse Tracker v3.1 — hardened provider-agnostic locked atomic state tracking
// for every substantive mutation and every real cross-family headless audit (DSH OR Codex).
// Hardened against BLOCKER 2 (chained shell mutations, output redirects, untrusted binary shims),
// BLOCKER 3 (reflex/habit sol/medium models never clear pro gate), and BLOCKER 4 (symmetric failure reset).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  updateStateLocked,
  readActivePairConfig,
  getEffectiveAuditView,
  applyAuditOutcome,
  isBackgroundTaskOutput,
  extractBackgroundTaskRef,
  enqueuePendingBackgroundAudit,
  reconcilePendingBackgroundAudits,
  persistAuditRequest,
  recordUncreditableAudit,
  memberExplicitlyApproves,
  isStratum0OnlyOutput,
  shouldYieldForAuditor,
  recordPendingCouncilCoverage,
  clearPendingCouncilCoverage,
} from './brain-coordinator-state.mjs';
import { auditSnapshot } from './audit-snapshot.mjs';
import { classifyShellMutationEvidence } from './mutation-evidence.mjs';
import { deriveAuditObligation } from '../brain/task-router.mjs';
import { evaluateFanOutBudget, DEFAULT_FANOUT_LIMITS, resolveFanOutLimit, resolveFanOutTurnKey } from '../brain/shadow-graduation.mjs';
import { evaluateSynthesisCoverage } from '../brain/council-coverage.mjs';
import { verifySymmetricEnvelope } from '../brain/symmetric.mjs';

// An environment assignment in front of the binary (PATH=/tmp/evil codex ...) decides which program
// really runs, while the token these regexes capture would still be the bare trusted name. A recognised
// audit is therefore never preceded by one, and env is not an accepted wrapper either.
const CMD_PREFIX =
  '(?:^|(?:&&|\\|\\||[;|\\n(])\\s*)(?:(?:nohup|time|\\/usr\\/bin\\/time(?:\\s+-[a-z]+)*|command)\\s+)*';

// BLOCKER 2 fix: capture exact binary token so untrusted shims like /tmp/evil/codex are rejected
const DSH_INVOCATION_RE = new RegExp(`${CMD_PREFIX}((?:(?:\\/|~\\/)[^\\s;&|]*\\/)?dsh)\\s+([^;&|\\n]+)`);
const CODEX_INVOCATION_RE = new RegExp(`${CMD_PREFIX}((?:(?:\\/|~\\/)[^\\s;&|]*\\/)?codex)\\s+([^;&|\\n]+)`);
const VIBE_INVOCATION_RE = new RegExp(`${CMD_PREFIX}((?:(?:\\/|~\\/)[^\\s;&|]*\\/)?vibe)\\s+([^;&|\\n]+)`);
const MCODE_INVOCATION_RE = new RegExp(`${CMD_PREFIX}((?:(?:\\/|~\\/)[^\\s;&|]*\\/)?mcode)\\s+([^;&|\\n]+)`);
const BRAIN_AUDIT_INVOCATION_RE = new RegExp(`${CMD_PREFIX}((?:(?:\\/|~\\/)[^\\s;&|]*\\/)?(?:brain-coordinator|agent-governor|trasunto-brain))\\s+([^;&|\\n]+)`);
// An audit command that carries an environment prefix is refused by the invocation regexes; it must
// stay visible in telemetry instead of disappearing, because the binary that would run is not the
// trusted one.
const ENV_PREFIXED_AUDIT_RE =
  /(?:^|(?:&&|\|\||[;|\n(])\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+|(?:(?:\/usr\/bin\/)?env\s+)(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)((?:(?:\/|~\/)[^\s;&|]*\/)?(?:dsh|codex|vibe|mcode|brain-coordinator|agent-governor|trasunto-brain))\s/;

const HOME_LOCAL_BIN = path.join(os.homedir(), '.local', 'bin');
const HOME_BIN = path.join(os.homedir(), 'bin');
const TRUSTED_BIN_DIRS = new Set([
  HOME_LOCAL_BIN,
  '~/.local/bin',
  HOME_BIN,
  '~/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
]);

function isTrustedBinary(binToken, expectedBase) {
  if (binToken === expectedBase) return true;
  if (path.posix.basename(binToken) !== expectedBase) return false;
  const dir = path.posix.dirname(binToken);
  return TRUSTED_BIN_DIRS.has(dir);
}

const NOOP_FLAG_SET = new Set(['--help', '-h', '--version', '-V']);
const SHELL_BG_END_RE = /(?:^|[^>&])&\s*$/;

// 3-stratum capability routing for Codex (reflex | standard | frontier):
// - frontier: astra/terra + high/xhigh/max/ultra (satisfies pro gate)
// - standard: sol + high/xhigh/max/ultra OR astra/terra + medium (satisfies pro gate for everyday code/tests)
// - reflex: luna (any effort), sol + low/medium, astra/terra + low (NEVER clears pro code gate)
const CODEX_FRONTIER_MODEL_RE = /^gpt-[0-9.]+-(?:astra|terra)$/i;
const CODEX_STANDARD_MODEL_RE = /^gpt-[0-9.]+-sol$/i;
const CODEX_HIGH_EFFORTS = new Set(['high', 'xhigh', 'max', 'ultra']);
const CODEX_MEDIUM_EFFORTS = new Set(['medium']);

function maskQuotedShellMetachars(cmd) {
  let out = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        out += ch;
      } else {
        out += ch === '&' || ch === ';' || ch === '|' || ch === '\n' ? ' ' : ch;
      }
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '\r' && i + 2 < cmd.length && cmd[i + 2] === '\n') {
          out += '   ';
          i += 2;
        } else {
          out += next === '&' || next === ';' || next === '|' || next === '\n' ? '  ' : ch + next;
          i += 1;
        }
      } else if (ch === '"') {
        quote = null;
        out += ch;
      } else {
        out += ch === '&' || ch === ';' || ch === '|' || ch === '\n' ? ' ' : ch;
      }
    } else {
      if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '\n') {
          out += '  ';
          i += 1;
        } else if (next === '\r' && i + 2 < cmd.length && cmd[i + 2] === '\n') {
          out += '   ';
          i += 2;
        } else {
          out += ch + next;
          i += 1;
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
      } else {
        out += ch;
      }
    }
  }
  return { masked: out, unclosed: quote !== null };
}

function parseArgTokens(str) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  let hasUnquotedExpansion = false;
  let hasDoubleQuotedExpansion = false;
  let tokenHasDoubleQuotedExpansion = false;

  const flush = () => {
    if (!inToken) return;
    tokens.push({ value: cur, dqExpand: tokenHasDoubleQuotedExpansion });
    cur = '';
    inToken = false;
    tokenHasDoubleQuotedExpansion = false;
  };

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < str.length) {
        const next = str[i + 1];
        if (next === '\n') {
          i += 1;
        } else if (next === '\r' && i + 2 < str.length && str[i + 2] === '\n') {
          i += 2;
        } else {
          cur += next;
          i += 1;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        if (ch === '$' || ch === '`') {
          hasDoubleQuotedExpansion = true;
          tokenHasDoubleQuotedExpansion = true;
        }
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (ch === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      if (next === '\n') {
        i += 1;
      } else if (next === '\r' && i + 2 < str.length && str[i + 2] === '\n') {
        i += 2;
      } else {
        cur += next;
        inToken = true;
        i += 1;
      }
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      if (ch === '$' || ch === '`') hasUnquotedExpansion = true;
      cur += ch;
      inToken = true;
    }
  }
  flush();
  return { tokens, unclosed: quote !== null, hasUnquotedExpansion, hasDoubleQuotedExpansion };
}

function readCodexConfigDefaults() {
  const defaults = { model: '', effort: '' };
  try {
    const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (!fs.existsSync(cfgPath)) return defaults;
    const text = fs.readFileSync(cfgPath, 'utf8');
    const topSection = text.split(/^\s*\[/m)[0] || '';
    const mModel = /^\s*model\s*=\s*"([^"]+)"/m.exec(topSection);
    const mEffort = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(topSection);
    if (mModel) defaults.model = mModel[1].trim();
    if (mEffort) defaults.effort = mEffort[1].trim().toLowerCase();
  } catch {
    // Fail-closed
  }
  return defaults;
}

function stripTomlQuotes(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

const SCRATCH_AUDIT_PROMPT_RE = /\/scratch\/(?:dsh|codex|audit)_.*\.(?:txt|md)$/i;
const DOC_EXT_RE = /\.(?:md|markdown)$/i;
const HIGH_RISK_DOC_BASENAME_RE =
  /^(?:AGENTS|CLAUDE|GEMINI|PROTOCOLO|SKILL|ECOSYSTEM_CONTRACT)\.md$|^(?:prompt|spec)[\w.-]*\.md$/i;

function isLowRiskDocPath(targetPath) {
  if (!targetPath) return false;
  const norm = String(targetPath).replace(/\\/g, '/');
  if (!DOC_EXT_RE.test(norm)) return false;
  const base = path.posix.basename(norm);
  if (HIGH_RISK_DOC_BASENAME_RE.test(base)) return false;
  if (/(?:^|\/)(?:hooks|rules|skills|contracts|schemas)\//i.test(norm)) return false;
  return true;
}

const SHELL_MUTATION_RE =
  /(?:^|[\s;&|(`])(gdocs\s+mutate|gdrive\s+mutate|gsheets\s+mutate|gslides\s+mutate|mv\s+|cp\s+|rm\s+|mkdir\s+|touch\s+|ln\s+|sed\s+-i|perl\s+-i|tee\s+|npm\s+install|pip3?\s+install|curl\s+[^;&|\n]*(?:-o|--output)\s+|wget\s+[^;&|\n]*-O\s+|git(?:\s+(?:--?[A-Za-z0-9-]+(?:=\S+)?|-C\s+\S+|-c\s+\S+))*\s+(?:add|commit|push|merge|rebase|cherry-pick|am|revert|reset|rm|mv|clean|apply|clone|tag(?!\s+(?:-l|--list)\b)(?:\s+\S+)))|(?:[0-9&]?>{1,2})(?!\s*&)(?!\s*\/dev\/null\b)(?!\s*(?!\S*\.\.)[^\s]*\/scratch\/(?:dsh|codex|audit)_[^\s/]+(?=$|[ \t\n;&|)]))/i;

// Quote-depth-0 exempt scratch redirect scanner: strips ONLY unquoted `>`/`>>` redirects
// (at quote depth 0, never inside quotes) targeting a complete flat `/scratch/{dsh,codex,audit}_*`
// quoted token (no `..`, `$`, `\`, backticks, or opposite quote) before running SHELL_MUTATION_RE.
const EXEMPT_SCRATCH_REDIR_AT_DEPTH0_RE =
  /^>{1,2}[ \t]*(?:"([^"'\\$\x60\n]*\/scratch\/(?:dsh|codex|audit)_[^"'\\$\x60/\n]+)"|'([^'"\\$\x60\n]*\/scratch\/(?:dsh|codex|audit)_[^'"\\$\x60/\n]+)')(?=$|[ \t\n;&|)])/i;

function maskShellForMutationScan(cmd) {
  const s = String(cmd || '');
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[i + 1];
        i += 1;
      } else {
        out += ch;
        if (ch === '"') quote = null;
      }
    } else {
      if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[i + 1];
        i += 1;
      } else if (ch === '>' && (i === 0 || !/[0-9&>]/.test(s[i - 1]))) {
        const m = EXEMPT_SCRATCH_REDIR_AT_DEPTH0_RE.exec(s.slice(i));
        const target = m ? (m[1] || m[2] || '') : '';
        if (m && target && !target.includes('..')) {
          out += ' ';
          i += m[0].length - 1;
          continue;
        }
        out += ch;
      } else {
        if (ch === "'" || ch === '"') quote = ch;
        out += ch;
      }
    }
  }
  return maskQuotedStringsForShellScan(out);
}

// For audit commands (`dsh`/`codex`), allow capturing stdout/stderr into /dev/null, /scratch/, or /tmp/<flat> (no `..`),
// while blocking all chained shell mutations, PATH= overrides, and any workspace/system redirects (including 1>, 2>, &>).
const AUDIT_DISALLOWED_MUTATION_RE =
  /(?:^|[;&|\n])\s*\.(?=\s)|[()\x60]|(?:^|[\s;&|(`])((?:function|alias|unalias|eval|source|declare|typeset|hash|rehash|autoload|unfunction|export|unset|builtin)(?=\s|$)|(?:path|fpath|functions|aliases|commands)(?:\[[^\]]*\])?\+?=|gdocs\s+mutate|gdrive\s+mutate|gsheets\s+mutate|gslides\s+mutate|mv\s+|cp\s+|rm\s+|mkdir\s+|touch\s+|ln\s+|sed\s+-i|perl\s+-i|tee\s+|npm\s+install|pip3?\s+install|curl\s+[^;&|\n]*(?:-o|--output)\s+|wget\s+[^;&|\n]*-O\s+|git(?:\s+(?:--?[A-Za-z0-9-]+(?:=\S+)?|-C\s+\S+|-c\s+\S+))*\s+(?:add|commit|push|merge|rebase|cherry-pick|am|revert|reset|rm|mv|clean|apply|clone|tag(?!\s+(?:-l|--list)\b)(?:\s+\S+)))|(?:[0-9&]?>{1,2})(?!\s*&)(?!\s*\/dev\/null\b)(?!\s*[^\s]*\/scratch\/(?:dsh|codex|audit)_)(?!\s*\/tmp\/(?!\S*\.\.)\S+)/i;

const EXTERNAL_DOC_READ_RE =
  /(?:^|[\s;&|])(gdocs\s+readonly|gdrive\s+readonly|gsheets\s+readonly|gslides\s+readonly)/i;

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const DELEGATION_TOOLS = new Set([
  'invoke_subagent',
  'send_message',
  'run_workflow',
  'swarm',
]);

const SWARM_READONLY_ACTIONS = new Set(['models', 'status']);
const SWARM_MANAGEMENT_ACTIONS = new Set(['kill', 'title', 'model']);
const SUBAGENT_READONLY_TYPES = new Set(['browser', 'research']);

// Single-token pure variable expansion like "$X" or "${X}" could expand to "--help"
const PURE_VAR_TOKEN_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|`[^`]+`|\$\([^)]+\))$/;

// Replace literal characters inside '...' and "..." with spaces so shell-operator checks
// inspect ONLY executable shell syntax. Inside double quotes, unescaped `$(...)` and `` `...` ``
// remain unmasked because the shell executes command substitutions inside double quotes.
function maskQuotedStringsForShellScan(cmd) {
  let out = '';
  let quote = null;
  let inBacktickInDq = false;
  let cmdSubDepth = 0;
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
        out += cmdSubDepth > 0 || inBacktickInDq ? ch + cmd[i + 1] : '  ';
        i += 1;
      } else if (cmdSubDepth > 0) {
        if (ch === '(') cmdSubDepth += 1;
        else if (ch === ')') cmdSubDepth -= 1;
        out += ch;
      } else if (inBacktickInDq) {
        if (ch === '`') inBacktickInDq = false;
        out += ch;
      } else if (ch === '$' && i + 1 < cmd.length && cmd[i + 1] === '(') {
        cmdSubDepth = 1;
        out += '$(';
        i += 1;
      } else if (ch === '`') {
        inBacktickInDq = true;
        out += '`';
      } else if (ch === '"') {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
    } else {
      if (ch === '\\' && i + 1 < cmd.length) {
        out += ch + cmd[i + 1];
        i += 1;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
      } else {
        out += ch;
      }
    }
  }
  return out;
}

// An invocation inside a function body or substitution is not proof of execution.
function hasUnsafeAuditShell(cmd) {
  const shell = maskQuotedStringsForShellScan(cmd);
  return AUDIT_DISALLOWED_MUTATION_RE.test(shell) ||
    AUDIT_DISALLOWED_MUTATION_RE.test(shell.replace(/['"\\]/g, '').replace(/\s+/g, ' '));
}

function parseDshAudit(cmd) {
  const { masked, unclosed } = maskQuotedShellMetachars(cmd);
  if (unclosed) return { ok: false };
  if (SHELL_BG_END_RE.test(masked.trim())) return { ok: false };
  // BLOCKER 2 fix: if any unquoted chained command or unexempted redirect mutates disk, never accept as clean audit
  if (hasUnsafeAuditShell(cmd)) return { ok: false };
  const m = DSH_INVOCATION_RE.exec(masked);
  if (!m) return { ok: false };
  const binToken = m[1] || '';
  if (!isTrustedBinary(binToken, 'dsh')) return { ok: false };
  const after = masked.slice(m.index + m[0].length);
  if (after.startsWith('&') && !after.startsWith('&&') && !/>$/.test(m[0])) return { ok: false };
  const dshArgs = m[2] || '';
  const rawArgSlice = cmd.slice(m.index + m[0].length - dshArgs.length, m.index + m[0].length);
  const parsed = parseArgTokens(rawArgSlice);
  if (parsed.unclosed || parsed.hasUnquotedExpansion) return { ok: false };

  let hasHeadless = false;
  let hasWorkspaceWrite = false;
  let patchPath = '';
  const toks = parsed.tokens;
  for (let i = 0; i < toks.length; i += 1) {
    const { value, dqExpand } = toks[i];
    if (NOOP_FLAG_SET.has(value)) return { ok: false };
    if (dqExpand && (value.startsWith('-') || PURE_VAR_TOKEN_RE.test(value.trim()))) return { ok: false };

    if (value === '--permission-mode=workspace-write' || value === '--permission-mode=full-access') {
      hasWorkspaceWrite = true;
    } else if (
      value === '--permission-mode' &&
      i + 1 < toks.length &&
      /^(?:workspace-write|full-access)$/i.test(toks[i + 1].value)
    ) {
      hasWorkspaceWrite = true;
    }

    if (value === '--profile=headless') {
      hasHeadless = true;
    } else if (value === '--profile' && i + 1 < toks.length && toks[i + 1].value === 'headless') {
      hasHeadless = true;
    }

    if (value.startsWith('--config=')) patchPath = value.slice(9);
    else if (value === '--config') patchPath = toks[i + 1]?.value || '';
    else if (value.startsWith('--patch=') && value.length > '--patch='.length && !dqExpand) {
      patchPath = value.slice('--patch='.length);
    } else if (
      value === '--patch' &&
      i + 1 < toks.length &&
      toks[i + 1].value.length > 0 &&
      !toks[i + 1].value.startsWith('-') &&
      !toks[i + 1].dqExpand
    ) {
      patchPath = toks[i + 1].value;
    }
  }
  if (!hasHeadless || !patchPath || hasWorkspaceWrite) return { ok: false };
  const base = path.basename(patchPath);
  const overlay = base === 'pro.yml' ? 'pro.yml' : (base === 'flash.yml' ? 'flash.yml' : 'patch');
  const tier = overlay === 'pro.yml' ? 'pro' : 'reflex';
  return {
    ok: true,
    provider: 'dsh',
    tier,
    overlay,
    detail: `dsh:${overlay}`,
  };
}

function extractObservedCodexModel(payload) {
  const candidates = [
    payload?.toolResponse,
    payload?.toolResult,
    payload?.result,
    payload?.output,
  ];
  for (const c of candidates) {
    if (!c) continue;
    const text = typeof c === 'string'
      ? c
      : typeof c === 'object'
        ? String(c.output || c.stdout || c.text || c.content || '')
        : '';
    if (!text) continue;
    // Only inspect the Codex banner header (before the echoed `user` prompt block) to prevent prompt-echo spoofing.
    const headerOnly = text.split(/^\s*user\s*$/m)[0] || '';
    const m = /^\s*model:\s*([A-Za-z0-9._-]+)\s*$/m.exec(headerOnly);
    if (m) return m[1].trim();
  }
  return '';
}

function parseCodexCommand(cmd, observedOutputModel = '') {
  const { masked, unclosed } = maskQuotedShellMetachars(cmd);
  if (unclosed) return { ok: false, isMutation: false };
  const isBg = SHELL_BG_END_RE.test(masked.trim());
  const m = CODEX_INVOCATION_RE.exec(masked);
  if (!m) return { ok: false, isMutation: false };
  const binToken = m[1] || '';
  const after = masked.slice(m.index + m[0].length);
  const hasMidBg = after.startsWith('&') && !after.startsWith('&&') && !/>$/.test(m[0]);
  const codexArgs = m[2] || '';
  const rawArgSlice = cmd.slice(m.index + m[0].length - codexArgs.length, m.index + m[0].length);
  const parsed = parseArgTokens(rawArgSlice);
  if (parsed.unclosed) return { ok: false, isMutation: false };

  const toks = parsed.tokens;
  if (toks.length === 0) return { ok: false, isMutation: false };

  for (const t of toks) {
    if (NOOP_FLAG_SET.has(t.value)) return { ok: false, isMutation: false };
    if (t.dqExpand && (t.value.startsWith('-') || PURE_VAR_TOKEN_RE.test(t.value.trim()))) {
      return { ok: false, isMutation: false };
    }
  }

  let sub = '';
  let subIdx = -1;
  const globalValOpts = new Set([
    '-c', '--config', '-m', '--model', '--effort', '-p', '--profile', '-C', '--cd',
    '-s', '--sandbox', '--enable', '--disable', '-i', '--image', '--add-dir',
  ]);
  for (let i = 0; i < toks.length; i += 1) {
    const v = toks[i].value;
    if (globalValOpts.has(v)) {
      if (i + 1 < toks.length && !toks[i + 1].value.startsWith('-')) i += 1;
      continue;
    }
    if (v.startsWith('-')) continue;
    sub = v;
    subIdx = i;
    break;
  }

  if (sub === 'apply' || sub === 'a') {
    return { ok: false, isMutation: true, detail: 'codex:apply' };
  }

  let effectiveSub = sub;
  if ((sub === 'exec' || sub === 'e') && subIdx >= 0 && subIdx + 1 < toks.length && toks[subIdx + 1].value === 'review') {
    effectiveSub = 'review';
  }

  if (effectiveSub !== 'review' && effectiveSub !== 'exec' && effectiveSub !== 'e') {
    return { ok: false, isMutation: false };
  }

  const sandboxes = [];
  let hasApproveForMe = false;
  let hasDangerBypass = false;
  let hasReviewTarget = false;
  let modelOverride = '';
  let effortOverride = '';
  let hasProfileOverride = false;
  let hasIgnoreUserConfig = false;
  let hasPositionalPromptOrStdin = false;

  const valOpts = new Set([
    '-c', '--config', '-m', '--model', '--effort', '-p', '--profile', '-C', '--cd', '-s', '--sandbox',
    '--enable', '--disable', '-i', '--image', '--add-dir', '--base', '--commit', '--title',
    '-o', '--output-last-message', '--output-schema', '--color', '--remote', '--remote-auth-token-env',
    '--local-provider', '--thread-source', '--cyber-access-program',
  ]);

  for (let i = 0; i < toks.length; i += 1) {
    const { value, dqExpand } = toks[i];
    if (i === subIdx || (effectiveSub === 'review' && sub !== 'review' && i === subIdx + 1)) continue;

    if (value === '--approve-for-me') {
      hasApproveForMe = true;
      continue;
    }
    if (value === '--dangerously-bypass-approvals-and-sandbox') {
      hasDangerBypass = true;
      continue;
    }
    if (value === '--ignore-user-config') {
      hasIgnoreUserConfig = true;
      continue;
    }
    if (value === '--uncommitted') {
      hasReviewTarget = true;
      continue;
    }
    if (value === '--base' || value === '--commit') {
      if (i + 1 < toks.length && !toks[i + 1].value.startsWith('-')) {
        hasReviewTarget = true;
        i += 1;
      }
      continue;
    }
    if (value.startsWith('--base=') || value.startsWith('--commit=')) {
      if (value.split('=')[1]) hasReviewTarget = true;
      continue;
    }

    if ((value === '-s' || value === '--sandbox') && i + 1 < toks.length) {
      sandboxes.push(toks[i + 1].value);
      i += 1;
      continue;
    }
    if (value.startsWith('--sandbox=') && !dqExpand) {
      sandboxes.push(value.slice('--sandbox='.length));
      continue;
    }

    if ((value === '-m' || value === '--model') && i + 1 < toks.length) {
      modelOverride = stripTomlQuotes(toks[i + 1].value);
      i += 1;
      continue;
    }
    if (value.startsWith('--model=') && !dqExpand) {
      modelOverride = stripTomlQuotes(value.slice('--model='.length));
      continue;
    }
    if (value.startsWith('-m') && value.length > 2 && !dqExpand) {
      const rawM = value.slice(2);
      modelOverride = stripTomlQuotes(rawM.startsWith('=') ? rawM.slice(1) : rawM);
      continue;
    }

    if (value === '--effort') {
      if (i + 1 < toks.length && !toks[i + 1].value.startsWith('-')) {
        effortOverride = stripTomlQuotes(toks[i + 1].value).toLowerCase();
        i += 1;
      }
      continue;
    }
    if (value.startsWith('--effort=') && !dqExpand) {
      effortOverride = stripTomlQuotes(value.slice('--effort='.length)).toLowerCase();
      continue;
    }

    if ((value === '-c' || value === '--config') && i + 1 < toks.length) {
      const kv = toks[i + 1].value;
      const eq = kv.indexOf('=');
      if (eq > 0) {
        const k = kv.slice(0, eq).trim();
        const v = stripTomlQuotes(kv.slice(eq + 1));
        if (k === 'model') modelOverride = v;
        if (k === 'model_reasoning_effort') effortOverride = v.toLowerCase();
      }
      i += 1;
      continue;
    }
    if (value.startsWith('--config=') && !dqExpand) {
      const kv = value.slice('--config='.length);
      const eq = kv.indexOf('=');
      if (eq > 0) {
        const k = kv.slice(0, eq).trim();
        const v = stripTomlQuotes(kv.slice(eq + 1));
        if (k === 'model') modelOverride = v;
        if (k === 'model_reasoning_effort') effortOverride = v.toLowerCase();
      }
      continue;
    }
    if (value.startsWith('-c') && value.length > 2 && !dqExpand) {
      const rawC = value.slice(2);
      const kv = rawC.startsWith('=') ? rawC.slice(1) : rawC;
      const eq = kv.indexOf('=');
      if (eq > 0) {
        const k = kv.slice(0, eq).trim();
        const v = stripTomlQuotes(kv.slice(eq + 1));
        if (k === 'model') modelOverride = v;
        if (k === 'model_reasoning_effort') effortOverride = v.toLowerCase();
      }
      continue;
    }

    if ((value === '-p' || value === '--profile') && i + 1 < toks.length) {
      hasProfileOverride = true;
      i += 1;
      continue;
    }
    if (value.startsWith('--profile=') || (value.startsWith('-p') && value.length > 2)) {
      hasProfileOverride = true;
      continue;
    }

    if (valOpts.has(value)) {
      i += 1;
      continue;
    }

    if (value === '-') {
      hasPositionalPromptOrStdin = true;
      continue;
    }
    if (value === '<') {
      if (i + 1 < toks.length) hasPositionalPromptOrStdin = true;
      i += 1;
      continue;
    }
    if (value.startsWith('<')) {
      if (value.length > 1) hasPositionalPromptOrStdin = true;
      continue;
    }
    if (value === '>' || value.startsWith('>')) {
      // Output redirects are validated by SHELL_MUTATION_RE below; never treat redirect target as prompt
      if (value === '>') i += 1;
      continue;
    }
    if (!value.startsWith('-')) {
      hasPositionalPromptOrStdin = true;
    }
  }

  // F3: Classify mutating Codex invocations (fail-closed)
  const hasNonReadOnlySandbox = sandboxes.some((s) => s !== 'read-only');
  const isReadOnlySandbox = sandboxes.length > 0 && sandboxes.every((s) => s === 'read-only');

  if (effectiveSub === 'exec' || effectiveSub === 'e') {
    if (hasApproveForMe || hasDangerBypass || hasNonReadOnlySandbox || !isReadOnlySandbox) {
      if (hasApproveForMe || hasDangerBypass || hasNonReadOnlySandbox || hasPositionalPromptOrStdin) {
        return { ok: false, isMutation: true, detail: 'codex:exec-write' };
      }
      return { ok: false, isMutation: false };
    }
  }

  // BLOCKER 2 fix: reject untrusted shim paths, unquoted chained mutations, or unexempted output redirects
  const hasDisallowedShell = hasUnsafeAuditShell(cmd);
  if (!isTrustedBinary(binToken, 'codex') || hasDisallowedShell) {
    return { ok: false, isMutation: hasDisallowedShell };
  }

  if (isBg || hasMidBg || parsed.hasUnquotedExpansion || hasDangerBypass || hasApproveForMe || hasNonReadOnlySandbox) {
    return { ok: false, isMutation: false };
  }

  if (effectiveSub === 'review') {
    if (!hasReviewTarget && !hasPositionalPromptOrStdin) return { ok: false, isMutation: false };
  } else {
    if (!isReadOnlySandbox || !hasPositionalPromptOrStdin) return { ok: false, isMutation: false };
  }

  const defaults = readCodexConfigDefaults();
  // Fail-closed: if -p/--profile or --ignore-user-config is passed, do not inherit top-level config.toml defaults.
  // Never allow stdout banner parsing to override an isolated -p/--profile fail-closed boundary.
  const inheritDefaults = !hasProfileOverride && !hasIgnoreUserConfig;
  const safeObservedModel = /luna|reflex|flash/i.test(observedOutputModel) ? observedOutputModel : '';
  const resolvedModel = modelOverride || safeObservedModel || (inheritDefaults ? defaults.model : '');
  const resolvedEffort = (effortOverride || (inheritDefaults ? defaults.effort : '') || '').toLowerCase();

  // 3-stratum capability classification:
  // frontier: astra/terra + high+ (or --ignore-user-config built-in default model + high+ when no -m/-p/reflex output)
  // standard: sol + high+ OR astra/terra + medium | reflex: luna or low/sol:medium or bare unpinned --ignore-user-config
  const isFrontierModel = Boolean(resolvedModel && CODEX_FRONTIER_MODEL_RE.test(resolvedModel));
  const isStandardModel = Boolean(resolvedModel && CODEX_STANDARD_MODEL_RE.test(resolvedModel));
  const isUnpinnedDefaultHigh =
    !resolvedModel && hasIgnoreUserConfig && !hasProfileOverride && CODEX_HIGH_EFFORTS.has(resolvedEffort);
  let stratum = 'reflex';
  if ((isFrontierModel && CODEX_HIGH_EFFORTS.has(resolvedEffort)) || isUnpinnedDefaultHigh) {
    stratum = 'frontier';
  } else if (
    (isStandardModel && CODEX_HIGH_EFFORTS.has(resolvedEffort)) ||
    (isFrontierModel && CODEX_MEDIUM_EFFORTS.has(resolvedEffort))
  ) {
    stratum = 'standard';
  }
  const tier = stratum === 'frontier' || stratum === 'standard' ? 'pro' : 'reflex';

  return {
    ok: true,
    isMutation: false,
    provider: 'codex',
    tier,
    stratum,
    detail: `codex:${effectiveSub}:${stratum}:${resolvedModel || 'default'}:${resolvedEffort || 'unknown'}`,
  };
}

const VIBE_NOOP_SUBCOMMANDS = new Set(['mcp', 'config', 'logout', 'help', 'update']);
const VIBE_READONLY_TOOLS = new Set(['read_file', 'grep', 'glob', 'list_files', 'find_files', 'ls']);
const VIBE_MUTATING_POLICIES = new Set(['auto-approve', 'accept-edits', 'smart-approve']);
const VIBE_REFLEX_THINKING = new Set(['off', 'low']);

function parseMistralVibeAudit(cmd) {
  const { masked, unclosed } = maskQuotedShellMetachars(cmd);
  if (unclosed) return { ok: false, isMutation: false };
  const isBg = SHELL_BG_END_RE.test(masked.trim());
  const m = VIBE_INVOCATION_RE.exec(masked);
  if (!m) return { ok: false, isMutation: false };
  const binToken = m[1] || '';
  const after = masked.slice(m.index + m[0].length);
  const hasMidBg = after.startsWith('&') && !after.startsWith('&&') && !/>$/.test(m[0]);
  const vibeArgs = m[2] || '';
  const rawArgSlice = cmd.slice(m.index + m[0].length - vibeArgs.length, m.index + m[0].length);
  const parsed = parseArgTokens(rawArgSlice);
  if (parsed.unclosed) return { ok: false, isMutation: false };

  const toks = parsed.tokens;
  if (toks.length === 0) return { ok: false, isMutation: false };

  for (const t of toks) {
    if (NOOP_FLAG_SET.has(t.value) || t.value === '-v' || t.value === '--setup' || t.value === '--check-upgrade') {
      return { ok: false, isMutation: false };
    }
    if (t.dqExpand && (t.value.startsWith('-') || PURE_VAR_TOKEN_RE.test(t.value.trim()))) {
      return { ok: false, isMutation: false };
    }
  }

  let hasHeadlessPrompt = false;
  const approvalPolicies = [];
  const agents = [];
  let hasMutatingFlag = false;
  let modelOverride = '';
  let thinkingOverride = '';
  const enabledTools = [];

  const valOpts = new Set([
    '--workdir', '--resume', '--session-id', '--output', '--max-turns', '--max-price',
    '--max-tokens', '--time-limit', '--system-prompt-file', '--add-dir', '--disabled-tools',
  ]);

  for (let i = 0; i < toks.length; i += 1) {
    const { value, dqExpand } = toks[i];
    if (i === 0 && VIBE_NOOP_SUBCOMMANDS.has(value)) return { ok: false, isMutation: false };

    if (value === '--auto-approve' || value === '--yolo' || value === '--smart-approve') {
      hasMutatingFlag = true;
      continue;
    }
    if (value === '--worktree' || value.startsWith('--worktree=') || value === '--output-dir' || value.startsWith('--output-dir=')) {
      hasMutatingFlag = true;
      if ((value === '--worktree' || value === '--output-dir') && i + 1 < toks.length && !toks[i + 1].value.startsWith('-')) {
        i += 1;
      }
      continue;
    }

    if (value === '-p' || value === '--prompt') {
      hasHeadlessPrompt = true;
      if (i + 1 < toks.length && !toks[i + 1].value.startsWith('-')) i += 1;
      continue;
    }
    if (value.startsWith('--prompt=') || (value.startsWith('-p') && value.length > 2)) {
      hasHeadlessPrompt = true;
      continue;
    }
    if (value === '--prompt-file' && i + 1 < toks.length && !toks[i + 1].value.startsWith('-')) {
      hasHeadlessPrompt = true;
      i += 1;
      continue;
    }
    if (value.startsWith('--prompt-file=') && value.length > '--prompt-file='.length) {
      hasHeadlessPrompt = true;
      continue;
    }

    if (value === '--approval-policy' && i + 1 < toks.length) {
      approvalPolicies.push(toks[i + 1].value.trim().toLowerCase());
      i += 1;
      continue;
    }
    if (value.startsWith('--approval-policy=') && !dqExpand) {
      approvalPolicies.push(value.slice('--approval-policy='.length).trim().toLowerCase());
      continue;
    }

    if (value === '--agent') {
      agents.push(i + 1 < toks.length ? toks[i + 1].value.trim().toLowerCase() : '');
      if (i + 1 < toks.length) i += 1;
      continue;
    }
    if (value.startsWith('--agent=') && !dqExpand) {
      agents.push(value.slice('--agent='.length).trim().toLowerCase());
      continue;
    }

    if (value === '--enabled-tools' && i + 1 < toks.length) {
      for (const tool of toks[i + 1].value.split(',')) {
        const trimmed = tool.trim().toLowerCase();
        if (trimmed) enabledTools.push(trimmed);
      }
      i += 1;
      continue;
    }
    if (value.startsWith('--enabled-tools=') && !dqExpand) {
      for (const tool of value.slice('--enabled-tools='.length).split(',')) {
        const trimmed = tool.trim().toLowerCase();
        if (trimmed) enabledTools.push(trimmed);
      }
      continue;
    }

    if (value === '--model' && i + 1 < toks.length) {
      modelOverride = toks[i + 1].value.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (value.startsWith('--model=') && !dqExpand) {
      modelOverride = value.slice('--model='.length).trim().toLowerCase();
      continue;
    }

    if (value === '--thinking' && i + 1 < toks.length) {
      thinkingOverride = toks[i + 1].value.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (value.startsWith('--thinking=') && !dqExpand) {
      thinkingOverride = value.slice('--thinking='.length).trim().toLowerCase();
      continue;
    }

    if (valOpts.has(value)) {
      i += 1;
      continue;
    }
  }

  const hasNonReadOnlyTool = enabledTools.some(t => !VIBE_READONLY_TOOLS.has(t));
  const hasExplicitReadOnlyTools = enabledTools.length > 0 && !hasNonReadOnlyTool;
  // `smart-approve` is read-only ONLY when paired with an explicit read-only `--enabled-tools` allowlist
  // (matching adapters.mjs headless invocation). Without read-only tools, fail-closed as a mutation.
  const isAllowedAuditPolicy = (p) => p === 'ask' || (p === 'smart-approve' && hasExplicitReadOnlyTools);
  const hasDisallowedPolicy = approvalPolicies.some(p => !isAllowedAuditPolicy(p));
  const isAllAllowedAuditPolicy = approvalPolicies.length > 0 && approvalPolicies.every(isAllowedAuditPolicy);
  const hasMutatingAgent = agents.length > 1 || agents.some(a => a !== 'default' && a !== 'ask');
  if (hasMutatingFlag || hasDisallowedPolicy || hasMutatingAgent || hasNonReadOnlyTool) {
    return { ok: false, isMutation: true, detail: 'mistral-vibe:write' };
  }

  const hasDisallowedShell = hasUnsafeAuditShell(cmd);
  if (!isTrustedBinary(binToken, 'vibe') || hasDisallowedShell) {
    return { ok: false, isMutation: hasDisallowedShell };
  }

  if (isBg || hasMidBg || parsed.hasUnquotedExpansion) {
    return { ok: false, isMutation: false };
  }

  // Fail-closed: require headless prompt, explicit safe `--approval-policy` (`ask`, or `smart-approve` + read-only tools), and read-only `--enabled-tools`
  if (!hasHeadlessPrompt || !isAllAllowedAuditPolicy || !hasExplicitReadOnlyTools) {
    return { ok: false, isMutation: false };
  }

  const isReflex =
    VIBE_REFLEX_THINKING.has(thinkingOverride) ||
    /(?:mini|small|flash|reflex)/i.test(modelOverride);
  const tier = isReflex ? 'reflex' : 'pro';
  const stratum = isReflex ? 'reflex' : 'standard';

  return {
    ok: true,
    isMutation: false,
    provider: 'mistral-vibe',
    tier,
    stratum,
    detail: `mistral-vibe:${stratum}:${modelOverride || 'default'}`,
  };
}

const MCODE_REFLEX_EFFORTS = new Set(['low', 'off']);

function parseMinimaxAudit(cmd) {
  const { masked, unclosed } = maskQuotedShellMetachars(cmd);
  if (unclosed) return { ok: false, isMutation: false };
  const isBg = SHELL_BG_END_RE.test(masked.trim());
  const m = MCODE_INVOCATION_RE.exec(masked);
  if (!m) return { ok: false, isMutation: false };
  const binToken = m[1] || '';
  const after = masked.slice(m.index + m[0].length);
  const hasMidBg = after.startsWith('&') && !after.startsWith('&&') && !/>$/.test(m[0]);
  const mcodeArgs = m[2] || '';
  const rawArgSlice = cmd.slice(m.index + m[0].length - mcodeArgs.length, m.index + m[0].length);
  const parsed = parseArgTokens(rawArgSlice);
  if (parsed.unclosed) return { ok: false, isMutation: false };

  const toks = parsed.tokens;
  if (toks.length === 0) return { ok: false, isMutation: false };

  for (const t of toks) {
    if (NOOP_FLAG_SET.has(t.value) || t.value === '-v') {
      return { ok: false, isMutation: false };
    }
    if (t.dqExpand && (t.value.startsWith('-') || PURE_VAR_TOKEN_RE.test(t.value.trim()))) {
      return { ok: false, isMutation: false };
    }
  }

  if (toks[0].value !== 'exec') {
    return { ok: false, isMutation: false };
  }

  const isReviewSubcommand = toks.length >= 2 && toks[1].value === 'review';
  const permissions = [];
  let modelOverride = '';
  let effortOverride = '';
  let hasMutatingFlag = false;

  const valOpts = new Set([
    '--cwd', '--file', '--advisor', '--mode', '--prompt-mode', '--session',
    '--config', '--timeout', '--max-steps', '--output-format', '--diagnostics-dir',
    '--output-schema', '-o', '--output-last-message', '--profile',
    '--system-prompt', '--system-prompt-file', '--append-system-prompt', '--append-system-prompt-file',
    '--input-format', '--input',
  ]);

  for (let i = isReviewSubcommand ? 2 : 1; i < toks.length; i += 1) {
    const { value, dqExpand } = toks[i];
    if (value === '--permission' && i + 1 < toks.length) {
      permissions.push(toks[i + 1].value.trim().toLowerCase());
      i += 1;
      continue;
    }
    if (value.startsWith('--permission=') && !dqExpand) {
      permissions.push(value.slice('--permission='.length).trim().toLowerCase());
      continue;
    }
    if (value === '--model' && i + 1 < toks.length) {
      modelOverride = toks[i + 1].value.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (value.startsWith('--model=') && !dqExpand) {
      modelOverride = value.slice('--model='.length).trim().toLowerCase();
      continue;
    }
    if (value === '--effort' && i + 1 < toks.length) {
      effortOverride = toks[i + 1].value.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (value.startsWith('--effort=') && !dqExpand) {
      effortOverride = value.slice('--effort='.length).trim().toLowerCase();
      continue;
    }
    if (value === '--ptc') {
      hasMutatingFlag = true;
      continue;
    }
    if (valOpts.has(value)) {
      i += 1;
      continue;
    }
  }

  // In mcode, BOTH `--permission off` and `--permission full` disable permission checks (yolo/isolated-only).
  const hasBypassPermission = permissions.some(p => p === 'off' || p === 'full' || p !== 'smart');
  if (hasMutatingFlag || hasBypassPermission) {
    return { ok: false, isMutation: true, detail: 'minimax:write' };
  }

  const hasDisallowedShell = hasUnsafeAuditShell(cmd);
  if (!isTrustedBinary(binToken, 'mcode') || hasDisallowedShell) {
    return { ok: false, isMutation: hasDisallowedShell };
  }

  if (isBg || hasMidBg || parsed.hasUnquotedExpansion) {
    return { ok: false, isMutation: false };
  }

  // Fail-closed: only `mcode exec review` with explicit `--permission smart` (never inherited config) earns audit credit.
  if (!isReviewSubcommand || permissions.length === 0) {
    return { ok: false, isMutation: false };
  }

  const isReflex =
    MCODE_REFLEX_EFFORTS.has(effortOverride) ||
    /(?:flash|mini-?flash|m3\.1-flash|reflex)/i.test(modelOverride);
  const tier = isReflex ? 'reflex' : 'pro';
  const stratum = isReflex ? 'reflex' : effortOverride === 'high' || effortOverride === 'max' ? 'frontier' : 'standard';

  return {
    ok: true,
    isMutation: false,
    provider: 'minimax',
    tier,
    stratum,
    detail: `minimax:${stratum}:${modelOverride || 'default'}`,
  };
}

const FANOUT_WINDOW_MS = 60 * 60 * 1000;

function ensureFanOutState(state, nowMs) {
  const turnKey = resolveFanOutTurnKey(state, nowMs);
  const raw = state.fanOut && typeof state.fanOut === 'object' ? state.fanOut : {};
  const calls = Array.isArray(raw.auditorCalls)
    ? raw.auditorCalls.filter((ts) => {
        const ms = Date.parse(ts);
        return Number.isFinite(ms) && nowMs - ms <= FANOUT_WINDOW_MS && ms <= nowMs + 60_000;
      })
    : [];
  const sameTurn = String(raw.turnKey || '') === turnKey;
  const fo = {
    turnKey,
    subagentsThisTurn: sameTurn ? Math.max(0, Number(raw.subagentsThisTurn) || 0) : 0,
    // Keep the full window here. recordFanOutAttempt applies the policy-sized historyCap;
    // slicing to 200 first made a configured hourly limit above 200 unreachable.
    auditorCalls: calls,
  };
  const priorBlockedTargetKind = state.fanOutBlocked?.targetKind
    || (state.fanOutBlocked?.target === 'auditor'
      || String(state.fanOutBlocked?.reason || '').startsWith('FANOUT_AUDITOR_')
      ? 'auditor'
      : 'delegation');
  if (!sameTurn && priorBlockedTargetKind !== 'auditor') {
    state.fanOutBlocked = null;
  }
  state.fanOut = fo;
  return fo;
}

function resolveFanOutLimits(policy) {
  const cfg = policy?.fanOut || policy?.fanout || {};
  return {
    maxSubagentsPerTurn: resolveFanOutLimit(cfg.maxSubagentsPerTurn, DEFAULT_FANOUT_LIMITS.maxSubagentsPerTurn),
    maxDepth: resolveFanOutLimit(cfg.maxDepth, DEFAULT_FANOUT_LIMITS.maxDepth),
    maxAuditorCallsPerHour: resolveFanOutLimit(cfg.maxAuditorCallsPerHour, DEFAULT_FANOUT_LIMITS.maxAuditorCallsPerHour),
  };
}

let quorumNotice = '';
try {
  const raw = fs.readFileSync(0, 'utf8');
  const payload = raw.trim() ? JSON.parse(raw) : {};
  const convId = String(payload.conversationId || '');
  if (!convId) {
    process.stdout.write('{}');
    process.exit(0);
  }
  const cwd = String(payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '');

  const tc = payload.toolCall || {};
  const toolName = String(tc.name || '').toLowerCase();
  const args = tc.args || tc.arguments || {};
  const policy = readActivePairConfig(cwd);
  let target;
  const hasError = Boolean(payload.error);
  const rawStep = Number(payload.stepIdx || 0);

  updateStateLocked(convId, (state) => {
    let changed = reconcilePendingBackgroundAudits(convId, state, policy);
    let auditEvaluated = changed;
    const prevProMut = Number(state.lastProMutationStep || 0);
    const prevProAudit = Math.max(Number(state.lastSecondBrainProStep || 0), Number(state.lastDshProStep || 0));
    const prevMax = Math.max(
      Number(state.lastMutationStep || 0),
      Number(state.lastSecondBrainStep || 0),
      Number(state.lastDshStep || 0),
      Number(state.lastCasebookTouchStep || 0),
      Number(state.lastFixIncidentStep || 0),
    );
    const stepIdx = rawStep > prevMax ? rawStep : prevMax + 1;

    const noteProMutation = () => {
      if (prevProAudit > 0 && prevProAudit >= prevProMut) {
        state.metrics.postAuditReworks += 1;
        state.metrics.reworkStreak = (state.metrics.reworkStreak || 0) + 1;
        state.lastFixIncidentStep = Math.max(Number(state.lastFixIncidentStep || 0), stepIdx);
        state.lastFixIncidentSummary = `post-audit rework (step ${stepIdx})`;
      }
      state.metrics.codeMutations += 1;
    };

    const auditOrigin = String(payload?.origin || '').toLowerCase() === 'run_code' ? 'run_code' : 'direct';
    const outputAttribution = String(payload?.outputAttribution || '').toLowerCase();
    const callerDepth = Math.max(0, Number(process.env.BRAIN_AUDITOR_DEPTH || payload.auditorDepth || 0) || 0);
    const callerIsAuditor = shouldYieldForAuditor(process.env) || Boolean(payload.callerIsAuditor);
    const fanOutNotices = [];
    const recordFanOutAttempt = ({ targetIsAuditor = false, count = 1, label = 'delegation' } = {}) => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const fo = ensureFanOutState(state, nowMs);
      const inc = Math.max(1, Number(count) || 1);
      const limits = resolveFanOutLimits(policy);
      const historyCap = Math.max(200, Number(limits.maxAuditorCallsPerHour || 12) + 1);
      // Reserve the full batch atomically against the limit before mutating counters.
      const check = evaluateFanOutBudget({
        subagentsThisTurn: targetIsAuditor ? fo.subagentsThisTurn : fo.subagentsThisTurn + (inc - 1),
        depth: callerDepth,
        callerIsAuditor,
        targetIsAuditor,
        auditorCallsLastHour: targetIsAuditor ? fo.auditorCalls.length + (inc - 1) : fo.auditorCalls.length,
        limits,
      });
      if (check.allowed) {
        if (targetIsAuditor) {
          for (let i = 0; i < inc; i += 1) fo.auditorCalls.push(nowIso);
          fo.auditorCalls = fo.auditorCalls.slice(-historyCap);
        } else {
          fo.subagentsThisTurn += inc;
        }
      } else {
        state.metrics.fanOutBlocks = (Number(state.metrics.fanOutBlocks) || 0) + 1;
        state.fanOutBlocked = {
          blocked: true,
          reason: check.reason,
          target: label,
          targetKind: targetIsAuditor ? 'auditor' : 'delegation',
          at: nowIso,
        };
        fanOutNotices.push(
          `[FAN-OUT CAP EXCEEDED] ${check.reason} (${label}) — stop spawning further audits/subagents and escalate to human operator.`,
        );
      }
      state.fanOut = fo;
      changed = true;
      return check;
    };

    const recordAudit = (audit, outputInfo = { provided: false, text: '' }, extraCtx = {}) => {
      auditEvaluated = true;
      applyAuditOutcome(state, policy, audit, outputInfo, {
        hasError,
        stepIdx,
        snap: target,
        prevProMut,
        prevProAudit,
        origin: auditOrigin,
        ...extraCtx,
      });
    };

function extractToolOutputInfo(payload) {
  const candidates = [
    payload?.toolResponse,
    payload?.tool_response,
    payload?.toolResult,
    payload?.tool_result,
    payload?.result,
    payload?.response,
    payload?.output,
    payload?.toolOutput,
  ];
  let provided = false;
  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    provided = true;
    let text = '';
    if (typeof c === 'string') {
      text = c;
    } else if (typeof c === 'object') {
      const fields = [c.output, c.stdout, c.text, c.content, c.result];
      const hit = fields.find((v) => typeof v === 'string' && v.length > 0);
      text = hit || '';
    }
    if (text) return { provided: true, text };
  }
  // Antigravity PostToolUse may omit stdout (or send only metadata like { exitCode: 0 });
  // fall back to the host-written step output file on disk when conversationId and stepIdx are present.
  const cid = String(payload?.conversationId || '').trim();
  const sIdx = Number(payload?.stepIdx || 0);
  if (cid && /^[A-Za-z0-9_-]{8,128}$/.test(cid) && Number.isInteger(sIdx) && sIdx > 0) {
    const stepOutPath = path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'brain',
      cid,
      '.system_generated',
      'steps',
      String(sIdx),
      'output.txt',
    );
    try {
      if (fs.existsSync(stepOutPath)) {
        const diskText = fs.readFileSync(stepOutPath, 'utf8');
        return { provided: true, text: diskText };
      }
    } catch {
      // ignore disk read errors
    }
  }
  return { provided, text: '' };
}

function extractToolOutputText(payload) {
  return extractToolOutputInfo(payload).text;
}

// A structured council reports actual participants. Never infer votes for skipped
// members or interpret the zero-valued BLOCK counter in a valid envelope as a veto.
function parseCouncil(args, output, isBackgrounded = false) {
  const tokens = parseArgTokens(args).tokens.map(t => t.value);
  if (!tokens.some(t => t === '--symmetric' || t === '--symmetric=true')) return { ok: false };
  const members = option(tokens, ['--members']) ?? null;
  const pair = policy;
  const requested = members === null ? (pair.council.defaultMembers || pair.verifiers) : members.split(',').map(s => s.trim());
  const tierOverride = option(tokens, ['--tier']) ?? null;
  if (isBackgrounded) {
    return {
      ok: true,
      council: true,
      blocked: false,
      audits: [],
      councilMeta: { requestedMembers: requested, tierOverride },
    };
  }
  let results;
  let verdictText = output.trim();
  let blocked = false;
  let failed = false;
  let synthesisCoverage = null;
  let envelopeSha256 = '';
  const councilMeta = { requestedMembers: requested, tierOverride };
  // A council with no output, an unparseable envelope or a failed one can never be a vote, and it
  // must not vanish from telemetry either: it is reported as unusable.
  if (!verdictText) return { ok: false, council: true, unusable: true, reason: 'no-identifiable-output', councilMeta };
  if (verdictText.startsWith('{')) {
    let envelope;
    try { envelope = JSON.parse(verdictText); } catch { return { ok: false, council: true, unusable: true, reason: 'unparseable-output', councilMeta }; }
    failed =
      Boolean(envelope.error) ||
      envelope.mode === 'STRATUM_0_ONLY' ||
      envelope.status === 'STRATUM_0_ONLY' ||
      (typeof envelope.status === 'string' && envelope.status !== 'ok');
    if (Array.isArray(envelope.results)) {
      results = envelope.results;
      const seal = verifySymmetricEnvelope(envelope);
      envelopeSha256 = seal.ok ? String(envelope.envelopeSha256 || '') : '';
      // An unsealed/tampered envelope must not credit member votes. It is still evaluated
      // for M-SYNTH-01 coverage below so unaccounted P0/P1 claims block the Stop Guard.
      if (!seal.ok) failed = true;
      // Evaluate M-SYNTH-01 even when another member failed (mixed partial council).
      synthesisCoverage = evaluateSynthesisCoverage(envelope, envelope.dispositions || {});
      // A member that cannot answer the request is not a failure of the council: the votes the
      // other members produced must survive.
      failed ||= results.some(r => !r || (r.error && r.status !== 'unsupported') || r.status === 'failed');
      blocked = envelope.deviationMatrix?.verdictCounts?.BLOCK > 0;
      verdictText = [envelope.verdict, ...results.map(r => JSON.stringify(r?.output ?? r?.verdict))].join('\n');
    }
  }
  // A failed/Stratum-0 council envelope is never a veto or a vote.
  if (failed) {
    return { ok: false, council: true, unusable: true, reason: 'council-failed', councilMeta, synthesisCoverage, envelopeSha256 };
  }
  blocked ||= /\b(?:BLOCK|REJECT|FAIL|REQUEST_CHANGES)\b/i.test(verdictText);
  if (blocked) return { ok: true, council: true, blocked, councilMeta, synthesisCoverage, envelopeSha256 };
  const audits = [];
  for (const provider of pair.verifiers) {
    if (!requested.includes(provider)) continue;
    const matching = results?.filter(r => r.adapter === provider);
    if (matching?.length !== 1 || matching[0].status !== 'ok') continue;
    const result = matching[0];
    const memberOut = [result.verdict, result.output].filter(v => v !== undefined && v !== null && String(v).trim()).map(String).join('\n');
    if (!memberOut) continue;
    const requestedTier = tierOverride ?? pair.council.memberTiers?.[provider]
      ?? (provider === 'dsh' ? 'reflex' : 'standard');
    const actualRawTier = String(result.tier ?? requestedTier ?? 'standard').trim().toLowerCase().replace(/^auto:/, '');
    const rawTier = /reflex|flash/i.test(String(result.model || '')) ? 'reflex' : actualRawTier;
    const tier = proTier(requestedTier) && proTier(result.tier ?? requestedTier) &&
      !/reflex|flash/i.test(String(result.model || '')) ? 'pro' : 'reflex';
    // A member only votes when its own output carries an explicit approval the council recognises:
    // prose that merely ends in PASS is never a vote, and the member stays visible as uncreditable.
    if (!memberExplicitlyApproves(memberOut)) {
      audits.push({ provider, tier, rawTier, detail: 'council --symmetric', family: result.family, uncreditableReason: 'no-explicit-verdict' });
      continue;
    }
    audits.push({ provider, tier, rawTier, detail: 'council --symmetric', family: result.family });
  }
  return { ok: true, council: true, blocked, audits, councilMeta, synthesisCoverage, envelopeSha256 };
}

// The effective auditor of a bare audit is the one its own output names: the repository policy
// may select a different family than the one this session expects.
function reportedAuditor(outputText) {
  const text = String(outputText || '').trim();
  if (!text.startsWith('{')) return '';
  try {
    const parsed = JSON.parse(text);
    const id = typeof parsed?.auditor === 'string' ? parsed.auditor.trim() : '';
    return id && !Object.hasOwn(Object.prototype, id) ? id : '';
  } catch {
    return '';
  }
}

function parseBrainCoordinatorAudit(cmd, outputText = '', isBackgrounded = false) {
  const { masked, unclosed } = maskQuotedShellMetachars(cmd);
  if (unclosed || SHELL_BG_END_RE.test(masked.trim())) return { ok: false };
  if (hasUnsafeAuditShell(cmd)) return { ok: false };
  const m = BRAIN_AUDIT_INVOCATION_RE.exec(masked);
  if (!m) return { ok: false };
  const binToken = m[1] || '';
  const base = path.posix.basename(binToken);
  if (!isTrustedBinary(binToken, base)) return { ok: false };
  const args = (m[2] || '').trim();
  if (/(?:^|\s)(?:--help|-h|--version|-V)\b/.test(args)) return { ok: false };
  const action = base === 'agent-governor' ? args.replace(/^brain\s+/, '') : args;
  if (base === 'agent-governor' && action === args) return { ok: false };
  if (/^verify-coverage(?:\s|$)/.test(action)) {
    // F03/F04: require standalone verify-coverage invocation (no &, &&, ||, ;, |, or newline chaining).
    if (/[&;|\n]/.test(masked)) {
      return { ok: false, verifyCoverage: true, pass: false, envelopeSha256: '' };
    }
    const text = String(outputText || '').trim();
    if (!isBackgrounded && text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.gate === 'M-SYNTH-01' && parsed.pass === true && /^[a-f0-9]{64}$/i.test(String(parsed.envelopeSha256 || '').trim())) {
          return {
            ok: false,
            verifyCoverage: true,
            pass: true,
            envelopeSha256: String(parsed.envelopeSha256).trim().toLowerCase(),
          };
        }
      } catch {
        // invalid JSON output cannot clear pendingCouncilCoverage
      }
    }
    return { ok: false, verifyCoverage: true, pass: false, envelopeSha256: '' };
  }
  if (/^council(?:\s|$)/.test(action)) return parseCouncil(action, outputText, isBackgrounded);
  if (!/^audit(?:\s|$)/.test(action)) return { ok: false };
  const tokens = parseArgTokens(action).tokens.map(t => t.value);
  const provider = option(tokens, ['--auditor']) || reportedAuditor(outputText) || policy.auditor;
  const tier = proTier(option(tokens, ['--tier']) ?? 'frontier') ? 'pro' : 'reflex';
  if (!policy.verifiers.includes(provider)) return { ok: false };
  if (!isBackgrounded && isStratum0OnlyOutput(outputText)) return { ok: false };
  return { ok: true, isBrainAudit: true, provider, tier, detail: `${base}:audit(${provider}/${tier})` };
}

function proTier(value) {
  return /^(?:auto:)?(?:standard|frontier)$/i.test(value);
}

function option(tokens, names) {
  const matches = [];
  for (const [i, token] of tokens.entries()) {
    if (token === '--') break;
    for (const name of names) {
      if (token === name) matches.push(tokens[i + 1] || '');
      if (token.startsWith(name + '=')) matches.push(token.slice(name.length + 1));
    }
  }
  return matches.length > 1 ? '' : matches[0];
}

function auditTarget(cmd, base) {
  const { masked, unclosed } = maskQuotedShellMetachars(cmd);
  if (unclosed) return null;
  let dir = base;
  const resolveDir = value => {
    if (!value || /[`$]/.test(value) || value === '-' || (!dir && !path.isAbsolute(value))) return '';
    return path.resolve(dir || '.', value.replace(/^~(?=\/|$)/, os.homedir()));
  };
  let offset = 0;
  for (const separator of masked.matchAll(/&&|\|\||[;|\n]/g)) {
    const part = parseArgTokens(cmd.slice(offset, separator.index)).tokens.map(t => t.value);
    if (part[0] === 'cd' && separator[0] === '&&' && part.length === 2) dir = resolveDir(part[1]);
    else if (part[0] === 'git' && part[1] === '-C' && separator[0] === '|') dir = resolveDir(part[2]);
    else return null;
    if (!dir) return null;
    offset = separator.index + separator[0].length;
  }
  const tokens = parseArgTokens(cmd.slice(offset)).tokens.map(t => t.value);
  const pathFlags = new Set(['--repo', '--cd', '-C', '--workdir', '--cwd']);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (pathFlags.has(token) && tokens[i + 1] !== undefined) {
      const resolved = resolveDir(tokens[i + 1]);
      if (!resolved) return null;
      dir = resolved;
      i += 1;
      continue;
    }
    for (const prefix of ['--repo=', '--cd=', '--workdir=', '--cwd=']) {
      if (token.startsWith(prefix)) {
        const resolved = resolveDir(token.slice(prefix.length));
        if (!resolved) return null;
        dir = resolved;
      }
    }
  }
  return auditSnapshot(dir);
}

    if (toolName === 'run_command') {
      const cmd = String(args.CommandLine || args.command || args.cmd || '').trim();
      const outInfo = extractToolOutputInfo(payload);
      const isBgBanner = isBackgroundTaskOutput(outInfo.text);
      const bgRef = !hasError && isBgBanner ? extractBackgroundTaskRef(convId, outInfo.text) : null;
      const dshAudit = parseDshAudit(cmd);
      const observedModel = extractObservedCodexModel(payload);
      const codexRes = dshAudit.ok ? { ok: false, isMutation: false } : parseCodexCommand(cmd, observedModel);
      const vibeAudit = dshAudit.ok || codexRes.ok ? { ok: false, isMutation: false } : parseMistralVibeAudit(cmd);
      const minimaxAudit = dshAudit.ok || codexRes.ok || vibeAudit.ok ? { ok: false, isMutation: false } : parseMinimaxAudit(cmd);
      const brainAudit =
        dshAudit.ok || codexRes.ok || vibeAudit.ok || minimaxAudit.ok
          ? { ok: false }
          : parseBrainCoordinatorAudit(cmd, outInfo.text, isBgBanner);

      let forceReflex = false;
      if (dshAudit.ok || codexRes.ok || vibeAudit.ok || minimaxAudit.ok || brainAudit.ok) {
        target = auditTarget(cmd.trim(), args.Cwd || args.cwd || cwd);
        const rawFlags = parseArgTokens(cmd).tokens.map(t => t.value);
        const ddIdx = rawFlags.indexOf('--');
        const flags = ddIdx >= 0 ? rawFlags.slice(0, ddIdx) : rawFlags;
        if (flags.some(t => /(?:^|[=/:_-])(?:flash|reflex)(?:\.ya?ml)?$/i.test(t))) {
          forceReflex = true;
          for (const audit of [dshAudit, codexRes, vibeAudit, minimaxAudit, brainAudit, ...(brainAudit.audits || [])]) audit.tier = 'reflex';
        }
      }

      const matchedAudit = dshAudit.ok
        ? dshAudit
        : codexRes.ok
          ? codexRes
          : vibeAudit.ok
            ? vibeAudit
            : minimaxAudit.ok
              ? minimaxAudit
              : brainAudit.ok
                ? brainAudit
                : null;
      const envPrefixedAudit = !matchedAudit && ENV_PREFIXED_AUDIT_RE.test(maskQuotedShellMetachars(cmd).masked);
      const fanOutCheck = matchedAudit
        ? recordFanOutAttempt({
            targetIsAuditor: true,
            count: matchedAudit.council
              ? Math.max(1, Number(matchedAudit.councilMeta?.requestedMembers?.length) || (Array.isArray(matchedAudit.audits) ? matchedAudit.audits.length : 1))
              : 1,
            label: matchedAudit.council ? 'council' : (matchedAudit.provider || 'auditor'),
          })
        : null;

      const fanOutDenied = Boolean(fanOutCheck && !fanOutCheck.allowed);
      const fanOutDenyReason = String(fanOutCheck?.reason || 'fanout-cap-exceeded').toLowerCase();

      if (matchedAudit && isBgBanner && !hasError) {
        // A background banner carries no verdict yet: it must be queued so the reconciliation can read
        // the result (including vetoes, failures, and M-SYNTH-01 coverage even when over fan-out budget).
        if (bgRef) {
          const pendingAudit = matchedAudit.council
            ? {
                council: true,
                councilMeta: { ...(matchedAudit.councilMeta || {}), forceReflex },
              }
            : {
                provider: matchedAudit.provider,
                tier: matchedAudit.tier,
                overlay: matchedAudit.overlay || '',
                detail: matchedAudit.detail,
                isBrainAudit: Boolean(matchedAudit.isBrainAudit),
              };
          const enqueued = enqueuePendingBackgroundAudit(state, {
            taskId: bgRef.taskId,
            logPath: bgRef.logPath,
            transcriptOffset: bgRef.transcriptOffset,
            stepIdx,
            prevProMut,
            prevProAudit,
            auditOrigin,
            outputAttribution,
            outputAttributionReason: String(payload?.outputAttributionReason || ''),
            denyPositiveCredit: fanOutDenied,
            denyPositiveCreditReason: fanOutDenied ? fanOutDenyReason : '',
            audit: pendingAudit,
            target,
            createdAt: new Date().toISOString(),
          });
          // F02 (I10), F03 & F09: Only persist async request when enqueue succeeded (no collision)
          // AND the call was within fan-out budget (so reconcileAuditReceipts can never credit an over-budget audit).
          if (enqueued && !fanOutDenied && target?.root && target?.rev && !pendingAudit.council && pendingAudit.provider) {
            try {
              const cliAuditIdMatch = /(?:^|\s)--audit-id(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(cmd);
              const explicitCliId = (cliAuditIdMatch && (cliAuditIdMatch[1] || cliAuditIdMatch[2] || cliAuditIdMatch[3])) || '';
              const safeTaskAuditId = (explicitCliId || String(bgRef.taskId)).replace(/[^A-Za-z0-9._-]/g, '_');
              persistAuditRequest(state, {
                audit_id: safeTaskAuditId,
                workspace_id: target.root,
                evidence_digest: target.rev,
                tier: pendingAudit.tier === 'pro' ? 'frontier' : (pendingAudit.tier || 'standard'),
                adapter: pendingAudit.provider,
                family: String(policy?.families?.[pendingAudit.provider] || ''),
              });
            } catch {
              // non-fatal if receipt dir is unavailable
            }
          }
          changed = true;
        }
      } else if (matchedAudit && outputAttribution === 'unattributable' && !hasError) {
        // P2 & F02: unattributable outputs are always recorded as uncreditable, never provider failures.
        if (brainAudit.synthesisCoverage && !brainAudit.synthesisCoverage.pass) {
          recordPendingCouncilCoverage(state, brainAudit.synthesisCoverage, brainAudit.envelopeSha256, `step:${stepIdx}`);
        }
        recordUncreditableAudit(state, matchedAudit, {
          origin: auditOrigin,
          reason: String(payload?.outputAttributionReason || ''),
          stepIdx,
        });
        auditEvaluated = true;
        changed = true;
      } else if (fanOutDenied) {
        // F01: preserve vetoes, transport failures, and M-SYNTH-01 coverage; deny only positive quorum credit.
        if (brainAudit.synthesisCoverage && !brainAudit.synthesisCoverage.pass) {
          recordPendingCouncilCoverage(state, brainAudit.synthesisCoverage, brainAudit.envelopeSha256, `step:${stepIdx}`);
        }
        if (matchedAudit.council) {
          if (brainAudit.blocked) {
            recordAudit({ provider: 'council', tier: 'pro', blocked: true }, outInfo, { denyPositiveCredit: true, denyPositiveCreditReason: fanOutDenyReason });
          } else if (hasError) {
            recordAudit({ provider: 'council', tier: 'pro', detail: 'council --symmetric' }, outInfo, { denyPositiveCredit: true, denyPositiveCreditReason: fanOutDenyReason });
          } else {
            recordUncreditableAudit(
              state,
              { provider: 'council', tier: 'pro', detail: 'council --symmetric' },
              { origin: auditOrigin, reason: fanOutDenyReason, stepIdx },
            );
          }
        } else {
          recordAudit(matchedAudit, outInfo, { denyPositiveCredit: true, denyPositiveCreditReason: fanOutDenyReason });
        }
        changed = true;
      } else if (dshAudit.ok) {
        recordAudit(dshAudit, outInfo);
        changed = true;
      } else if (codexRes.ok) {
        recordAudit(codexRes, outInfo);
        changed = true;
      } else if (vibeAudit.ok) {
        recordAudit(vibeAudit, outInfo);
        changed = true;
      } else if (minimaxAudit.ok) {
        recordAudit(minimaxAudit, outInfo);
        changed = true;
      } else if (brainAudit.unusable) {
        if (hasError) {
          // F04: a council command that exited with transport error + truncated/unparseable output is a failure, not uncreditable.
          recordAudit({ provider: 'council', tier: 'pro', detail: 'council --symmetric' }, outInfo);
        } else {
          // A recognised symmetric council whose output cannot be attributed must never disappear
          // from telemetry: it is neither a vote nor an auditor failure.
          const unusableReason = outputAttribution === 'unattributable' && payload?.outputAttributionReason
            ? String(payload.outputAttributionReason)
            : String(brainAudit.reason || 'unusable-council-output');
          recordUncreditableAudit(state, { provider: 'council', tier: 'pro', detail: 'council --symmetric' }, {
            origin: auditOrigin, reason: unusableReason, stepIdx,
          });
        }
        if (brainAudit.synthesisCoverage && !brainAudit.synthesisCoverage.pass) {
          recordPendingCouncilCoverage(state, brainAudit.synthesisCoverage, brainAudit.envelopeSha256, `step:${stepIdx}`);
        }
        changed = true;
      } else if (brainAudit.council) {
        if (brainAudit.blocked) {
          // A veto invalidates all prior clearances and arms the Casebook once.
          recordAudit({ provider: 'council', tier: 'pro', blocked: true }, outInfo);
        } else if (hasError) {
          // F02: record transport failures on synchronous council calls while preserving M-SYNTH-01 below.
          recordAudit({ provider: 'council', tier: 'pro', detail: 'council --symmetric' }, outInfo);
        } else if (!outInfo.provided || outInfo.text.trim()) {
          if (brainAudit.audits.length === 0) {
            recordUncreditableAudit(state, { provider: 'council', tier: 'pro', detail: 'council --symmetric' }, {
              origin: auditOrigin, reason: 'no-identifiable-output', stepIdx,
            });
          }
          for (const audit of brainAudit.audits) {
            if (audit.uncreditableReason) {
              recordUncreditableAudit(state, audit, {
                origin: auditOrigin, reason: audit.uncreditableReason, stepIdx,
              });
            } else {
              recordAudit(audit, outInfo);
            }
          }
        }
        if (brainAudit.synthesisCoverage && !brainAudit.synthesisCoverage.pass) {
          recordPendingCouncilCoverage(state, brainAudit.synthesisCoverage, brainAudit.envelopeSha256, `step:${stepIdx}`);
        }
        changed = true;
      } else if (brainAudit.verifyCoverage) {
        if (!hasError && outputAttribution !== 'unattributable' && brainAudit.pass === true) {
          if (clearPendingCouncilCoverage(state, brainAudit.envelopeSha256)) {
            changed = true;
          }
        }
      } else if (brainAudit.ok) {
        recordAudit(brainAudit, outInfo);
        changed = true;
      } else if (envPrefixedAudit) {
        recordUncreditableAudit(state, { provider: 'unknown', tier: 'reflex', detail: 'env-prefixed-audit' }, {
          origin: auditOrigin, reason: 'env-prefixed-audit', stepIdx,
        });
        changed = true;
      } else if (!hasError) {
        const maskedCmd = maskQuotedStringsForShellScan(cmd);
        const isFixCommit =
          /\bgit(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+commit\b/i.test(cmd) &&
          !/\s--dry-run\b/i.test(maskedCmd) &&
          /(?:\s-(?:[a-zA-Z]*m)|--message(?:=|\s+))\s*["']?(?:fix|hotfix)(?:\([^)]*\))?[:!]/i.test(cmd);
        if (isFixCommit) {
          state.lastFixIncidentStep = Math.max(Number(state.lastFixIncidentStep || 0), stepIdx);
          state.lastFixIncidentSummary = `fix commit: ${cmd.slice(0, 90)}`;
          changed = true;
        }
        const isPureCommitOrUpload =
          !/\s(?:-[a-zA-Z]*a[a-zA-Z]*|--all)\b/.test(maskedCmd) &&
          /^\s*(?:gdrive\s+mutate\s+upload\b[^;&|\n><]*|(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*)?git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))*\s+(?:commit|push)\b[^;&|\n><]*(?:\s*&&\s*git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))*\s+push\b[^;&|\n><]*)?)$/i.test(maskedCmd);
        const commitBase = args.Cwd || args.cwd || state.lastMutationRoot || cwd;
        const commitTarget =
          target ||
          auditTarget(cmd.trim(), commitBase) ||
          auditSnapshot(commitBase);
        const pendingCommitTree =
          isPureCommitOrUpload && commitTarget?.root
            ? state.pendingCommitTrees?.[commitTarget.root]
            : null;
        const expectedCommitTree = String(pendingCommitTree?.tree || '');
        let actualCommitTree = '';
        if (expectedCommitTree && commitTarget?.root) {
          try {
            actualCommitTree = execFileSync(
              'git',
              ['-C', commitTarget.root, 'rev-parse', '--verify', 'HEAD^{tree}'],
              { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
            ).trim();
          } catch {}
        }
        let worktreeClean = false;
        if (expectedCommitTree && actualCommitTree && commitTarget?.root) {
          try {
            const statusOut = execFileSync(
              'git',
              ['-C', commitTarget.root, 'status', '--porcelain', '--untracked-files=all'],
              { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
            );
            worktreeClean = String(statusOut || '').trim() === '';
          } catch {}
        }
        const treeBound = Boolean(
          expectedCommitTree && actualCommitTree && expectedCommitTree === actualCommitTree && worktreeClean
        );
        if (pendingCommitTree && commitTarget?.root) {
          delete state.pendingCommitTrees[commitTarget.root];
          changed = true;
        }
        if (
          isPureCommitOrUpload &&
          /\bgit\b.*\bcommit\b/i.test(maskedCmd) &&
          commitTarget?.root &&
          commitTarget?.rev &&
          treeBound
        ) {
          // Carry forward already-verified pro quorum across a pure git commit (no new files staged
          // in the same command; HEAD advances without changing audited content).
          const lastProMutNow = Number(state.lastProMutationStep || 0);
          const carriedRevisions = new Set();
          const guardRevision = String(pendingCommitTree?.revision || '');
          if (guardRevision) {
            carriedRevisions.add(guardRevision);
          } else {
            if (state.lastProAuditRoot === commitTarget.root && Number(state.lastSecondBrainProStep || 0) > lastProMutNow) {
              if (state.lastProAuditRevision) carriedRevisions.add(String(state.lastProAuditRevision));
            }
            if (state.byProvider && typeof state.byProvider === 'object') {
              for (const ps of Object.values(state.byProvider)) {
                if (ps && ps.lastProAuditRoot === commitTarget.root && Number(ps.lastProStep || 0) > lastProMutNow) {
                  if (ps.lastProAuditRevision) carriedRevisions.add(String(ps.lastProAuditRevision));
                }
              }
            }
          }
          if (Array.isArray(state.auditReceipts) && carriedRevisions.size === 0) {
            const hasTrackedMutation =
              Number(state.lastMutationStep || 0) > 0 || Number(state.lastProMutationStep || 0) > 0;
            const lastMutationAt = Math.max(
              Date.parse(String(state.lastMutationAt || '')) || 0,
              Date.parse(String(state.lastProMutationAt || '')) || 0
            );
            if (!hasTrackedMutation || lastMutationAt > 0) {
              let latestDigest = '';
              let latestFinished = Number.NEGATIVE_INFINITY;
              for (const receipt of state.auditReceipts) {
                if (!receipt || receipt.workspace_id !== commitTarget.root) continue;
                const verdict = String(receipt.verdict || '').trim().toUpperCase();
                if (!/^(?:PASS|APPROVE|APPROVED|OK)$/.test(verdict)) continue;
                const expires = Date.parse(String(receipt.expires_at || ''));
                if (Number.isFinite(expires) && expires <= Date.now()) continue;
                const digest = String(receipt.evidence_digest || '');
                if (!digest || digest === commitTarget.rev) continue;
                const finished = Date.parse(String(receipt.finished_at || ''));
                if (
                  hasTrackedMutation &&
                  (!Number.isFinite(finished) || finished <= lastMutationAt)
                ) continue;
                if (Number.isFinite(finished) && finished > latestFinished) {
                  latestFinished = finished;
                  latestDigest = digest;
                }
              }
              if (latestDigest) carriedRevisions.add(latestDigest);
            }
          }
          if (carriedRevisions.size > 0) {
            if (!Array.isArray(state.revisionContinuity)) state.revisionContinuity = [];
            for (const fromRevision of carriedRevisions) {
              if (!fromRevision || fromRevision === commitTarget.rev) continue;
              const exists = state.revisionContinuity.some(
                (entry) =>
                  entry &&
                  entry.workspace_id === commitTarget.root &&
                  String(entry.from_revision || '') === fromRevision &&
                  String(entry.to_revision || '') === commitTarget.rev
              );
              if (!exists) {
                state.revisionContinuity.push({
                  workspace_id: commitTarget.root,
                  from_revision: fromRevision,
                  to_revision: commitTarget.rev,
                  created_at: new Date().toISOString(),
                });
                changed = true;
              }
            }
            state.revisionContinuity = state.revisionContinuity.slice(-200);
          }
          if (state.auditObligation && typeof state.auditObligation === 'object') {
            const obligation = state.auditObligation;
            const oldRevision = String(obligation.workspace_revision || '');
            if (
              oldRevision &&
              carriedRevisions.has(oldRevision) &&
              (!obligation.workspace_root || obligation.workspace_root === commitTarget.root)
            ) {
              obligation.workspace_revision = commitTarget.rev;
              if (String(obligation.evidence_digest || '') === oldRevision) {
                obligation.evidence_digest = commitTarget.rev;
              }
              changed = true;
            }
          }
        }
        const shellEvidence = classifyShellMutationEvidence(cmd, {
          shellMutationRe: SHELL_MUTATION_RE,
          maskHeaderFn: maskShellForMutationScan,
        });
        const isStratum0PassCmd =
          !hasError &&
          !shellEvidence.requiresAudit &&
          !/(?:^|\s)(?:--help|-h|--version|-V)\b/.test(maskedCmd) &&
          /(?:^|(?:&&|[;\n])\s*)(?:npm\s+(?:test|run\s+(?:test|check))|node\s+--test\b|agent-governor\s+check\b)/i.test(maskedCmd);
        if (isStratum0PassCmd && state.auditObligation && state.auditObligation.source === 'mutation') {
          state.turnStratum0Passed = true;
          const cmdSnap = target || auditSnapshot(args.Cwd || args.cwd || state.lastMutationRoot || cwd);
          const prevOb = state.auditObligation;
          const prevReasons = Array.isArray(prevOb.reasons) ? prevOb.reasons : [];
          const hasStickyFrontier =
            Boolean(state.turnAmbiguousMutation) ||
            prevReasons.includes('preserved:prior-frontier-obligation');
          const mutated = Array.isArray(state.turnMutatedFiles) ? state.turnMutatedFiles : [];
          const nextOb = deriveAuditObligation({
            prompt: String(state.lastUserInput || ''),
            diffFiles: mutated,
            repoRoot: cmdSnap?.isGit ? cmdSnap.root : (state.lastMutationRoot || ''),
            addedLines: !cmdSnap?.isGit ? Number(state.turnPlainChangedLines || 0) : 0,
            hasMutations: true,
            ambiguousScope: mutated.length === 0 || Boolean(state.turnAmbiguousMutation),
            stratum0Passed: true,
            evidenceDigest: cmdSnap?.rev || prevOb.evidence_digest || '',
            policyVersion: '2',
            source: 'mutation',
          });
          if (hasStickyFrontier && nextOb.tier !== 'frontier') {
            nextOb.tier = 'frontier';
            nextOb.reasons = [...nextOb.reasons, 'preserved:prior-frontier-obligation'];
          }
          state.auditObligation = nextOb;
          changed = true;
        }
        if (!isPureCommitOrUpload && (codexRes.isMutation || vibeAudit.isMutation || minimaxAudit.isMutation || shellEvidence.requiresAudit)) {
          noteProMutation();
          state.lastMutationStep = Math.max(Number(state.lastMutationStep || 0), stepIdx);
          state.lastProMutationStep = Math.max(Number(state.lastProMutationStep || 0), stepIdx);
          const mutationAt = new Date().toISOString();
          state.lastMutationAt = mutationAt;
          state.lastProMutationAt = mutationAt;
          state.lastMutationEvidence = (codexRes.isMutation || vibeAudit.isMutation || minimaxAudit.isMutation)
            ? 'confirmed'
            : shellEvidence.state;
          state.lastMutationReasons = shellEvidence.reasons;
          state.lastMutationSummary = `run_command: ${cmd.slice(0, 90)}`;
          state.turnStratum0Passed = false;
          state.turnAmbiguousMutation = true;
          const shellMutSnap = target || auditSnapshot(args.Cwd || args.cwd || cwd);
          if (shellMutSnap && shellMutSnap.isGit === true && shellMutSnap.rev && shellMutSnap.root) {
            state.lastMutationRoot = shellMutSnap.root;
          }
          state.auditObligation = deriveAuditObligation({
            prompt: String(state.lastUserInput || ''),
            diffFiles: Array.isArray(state.turnMutatedFiles) ? state.turnMutatedFiles : [],
            repoRoot: shellMutSnap?.root || '',
            hasMutations: true,
            ambiguousScope: true,
            stratum0Passed: false,
            evidenceDigest: shellMutSnap?.rev || '',
            policyVersion: '2',
            source: 'mutation',
          });
          changed = true;
        }
      } else {
        // Even if a command exited nonzero (hasError), a confirmed write (e.g. partial file write)
        // must still be recorded fail-closed so the stop guard cannot treat it as a clean read.
        const errEvidence = classifyShellMutationEvidence(cmd, {
          shellMutationRe: SHELL_MUTATION_RE,
          maskHeaderFn: maskShellForMutationScan,
        });
        if (errEvidence.requiresAudit) {
          noteProMutation();
          state.lastMutationStep = Math.max(Number(state.lastMutationStep || 0), stepIdx);
          state.lastProMutationStep = Math.max(Number(state.lastProMutationStep || 0), stepIdx);
          const mutationAt = new Date().toISOString();
          state.lastMutationAt = mutationAt;
          state.lastProMutationAt = mutationAt;
          state.lastMutationEvidence = errEvidence.state;
          state.lastMutationReasons = [...errEvidence.reasons, 'exit:nonzero-partial-write'];
          state.lastMutationSummary = `run_command(nonzero): ${cmd.slice(0, 80)}`;
          changed = true;
        }
      }
    } else if (FILE_WRITE_TOOLS.has(toolName)) {
      const targetPath = String(args.Path || args.TargetFile || args.file_path || args.path || '');
      if (!hasError && !SCRATCH_AUDIT_PROMPT_RE.test(targetPath)) {
        const isPostmortemFile =
          isLowRiskDocPath(targetPath) &&
          /(?:^|\/)docs\/ENGINEERING_POSTMORTEMS\.md$/i.test(targetPath.replace(/\\/g, '/'));
        if (isPostmortemFile) {
          // Casebook entries are already validated deterministically by casebook-tier0-guard.mjs + verify-casebook.mjs;
          // updating lastCasebookTouchStep without re-arming lastMutationStep prevents cascading double Stop-Gate loops.
          state.lastCasebookTouchStep = Math.max(Number(state.lastCasebookTouchStep || 0), stepIdx);
        } else {
          state.lastMutationStep = Math.max(Number(state.lastMutationStep || 0), stepIdx);
          const mutationAt = new Date().toISOString();
          state.lastMutationAt = mutationAt;
          if (isLowRiskDocPath(targetPath)) {
            state.metrics.docMutations += 1;
          } else {
            noteProMutation();
            state.lastProMutationStep = Math.max(Number(state.lastProMutationStep || 0), stepIdx);
            state.lastProMutationAt = mutationAt;
          }
          state.lastMutationSummary = `${toolName}: ${path.basename(targetPath) || targetPath}`;
          let resolvedMutSnap = null;
          if (targetPath) {
            try {
              const absTarget = path.resolve(cwd || process.cwd(), targetPath);
              let mutDir = fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory() ? absTarget : path.dirname(absTarget);
              while (mutDir && !fs.existsSync(mutDir)) {
                const parent = path.dirname(mutDir);
                if (parent === mutDir) break;
                mutDir = parent;
              }
              if (mutDir && fs.existsSync(mutDir)) {
                const mutSnap = auditSnapshot(mutDir);
                resolvedMutSnap = mutSnap;
                if (mutSnap && mutSnap.isGit === true && mutSnap.rev && mutSnap.root) {
                  state.lastMutationRoot = mutSnap.root;
                } else {
                  // Clear stale git lastMutationRoot when mutating a non-git workspace so Stop cannot cross-credit another repo.
                  state.lastMutationRoot = '';
                }
              }
            } catch {
              // non-fatal: synthetic or non-existent target path
            }
          }
          // Pillar A: derive and persist mutation-driven audit obligation in production.
          if (!isLowRiskDocPath(targetPath)) {
            if (!Array.isArray(state.turnMutatedFiles)) state.turnMutatedFiles = [];
            const relMut = targetPath.replace(/\\/g, '/');
            if (relMut && !state.turnMutatedFiles.includes(relMut)) {
              state.turnMutatedFiles = [...state.turnMutatedFiles, relMut].slice(-100);
            }
            let plainLines = 0;
            if (!resolvedMutSnap?.isGit && targetPath && fs.existsSync(targetPath)) {
              try {
                const stFile = fs.statSync(targetPath);
                if (stFile.isFile() && stFile.size <= 2 * 1024 * 1024) {
                  plainLines = fs.readFileSync(targetPath, 'utf8').split(/\r?\n/).length;
                }
              } catch {
                // non-fatal
              }
            }
            if (plainLines > 0) {
              state.turnPlainChangedLines = Math.max(Number(state.turnPlainChangedLines || 0), plainLines);
            }
            state.turnStratum0Passed = false;
            const prevOb = state.auditObligation;
            const mutOb = deriveAuditObligation({
              prompt: String(state.lastUserInput || ''),
              diffFiles: state.turnMutatedFiles,
              repoRoot: resolvedMutSnap?.isGit ? resolvedMutSnap.root : (target?.isGit ? target.root : ''),
              addedLines: !resolvedMutSnap?.isGit ? Number(state.turnPlainChangedLines || 0) : 0,
              hasMutations: true,
              ambiguousScope: state.turnMutatedFiles.length === 0 || Boolean(state.turnAmbiguousMutation),
              stratum0Passed: false,
              evidenceDigest: resolvedMutSnap?.rev || target?.rev || '',
              policyVersion: '2',
              source: 'mutation',
            });
            // Preserve frontier if an unsatisfied prompt obligation already demanded frontier.
            if (prevOb && prevOb.status !== 'satisfied' && prevOb.tier === 'frontier' && mutOb.tier !== 'frontier') {
              mutOb.tier = 'frontier';
              mutOb.reasons = [...mutOb.reasons, 'preserved:prior-frontier-obligation'];
            }
            state.auditObligation = mutOb;
          } else if (
            state.auditObligation &&
            state.auditObligation.status !== 'satisfied' &&
            state.auditObligation.workspace_revision &&
            resolvedMutSnap?.rev
          ) {
            const normRoot = (r) => {
              const s = String(r || '').trim();
              if (!s) return '';
              try { return fs.realpathSync(s); } catch { return path.resolve(s); }
            };
            const obRoot = normRoot(state.auditObligation.workspace_root);
            const mutRoot = normRoot(resolvedMutSnap.root);
            if (!obRoot || !mutRoot || obRoot === mutRoot) {
              state.auditObligation = {
                ...state.auditObligation,
                workspace_revision: resolvedMutSnap.rev,
              };
            }
          }
        }
        changed = true;
      }
    } else if (DELEGATION_TOOLS.has(toolName)) {
      const swarmAction = String(args.action || '').toLowerCase();
      // Swarm lifecycle/configuration actions do not create workers or change code, so they
      // must not arm a fake mutation/rework that invalidates an already verified quorum.
      if (
        toolName === 'swarm' &&
        (SWARM_MANAGEMENT_ACTIONS.has(swarmAction) || SWARM_READONLY_ACTIONS.has(swarmAction))
      ) {
        return false;
      }
      const subagentType = String(args.TypeName || args.typeName || '').toLowerCase();
      if (toolName === 'invoke_subagent' && SUBAGENT_READONLY_TYPES.has(subagentType)) {
        recordFanOutAttempt({ targetIsAuditor: false, count: 1, label: `invoke_subagent:${subagentType}` });
        changed = true;
      } else {
        if (toolName !== 'send_message') {
          const spawnCount = toolName === 'swarm'
            ? Math.max(1, Number(args.n) || 0, Array.isArray(args.tasks) ? args.tasks.length : 0)
            : 1;
          recordFanOutAttempt({ targetIsAuditor: false, count: spawnCount, label: toolName });
        }
        state.lastMutationStep = Math.max(Number(state.lastMutationStep || 0), stepIdx);
        state.lastMutationAt = new Date().toISOString();
        if (toolName === 'swarm' || toolName === 'run_workflow') {
          noteProMutation();
          state.lastProMutationStep = Math.max(Number(state.lastProMutationStep || 0), stepIdx);
          state.lastProMutationAt = state.lastMutationAt;
        } else {
          state.metrics.docMutations += 1;
        }
        state.lastMutationSummary = `${toolName}: ${String(args.Role || args.Description || args.Recipient || args.action || 'delegated')}`;
        changed = true;
      }
    }

    if (auditEvaluated && Number(state.lastProMutationStep || 0) > 0) {
      const cwdSnap = auditSnapshot(cwd);
      const effSnap =
        cwdSnap && (!cwdSnap.rev || cwdSnap.isGit === false) && state.lastMutationRoot && fs.existsSync(state.lastMutationRoot)
          ? auditSnapshot(state.lastMutationRoot) || cwdSnap
          : cwdSnap;
      const view = getEffectiveAuditView(state, policy, effSnap, Number(state.lastProMutationStep || 0));
      const repoLabel = path.basename((effSnap && effSnap.root) || cwd || 'workspace');
      quorumNotice = view.satisfied
        ? `[QUORUM OK] ${view.count}/${policy.minIndependentVerifiers} independent families verified for ${repoLabel} — safe to deliver final reply.`
        : `[QUORUM PENDING] ${view.count}/${policy.minIndependentVerifiers} verified for ${repoLabel} — run ${Math.max(1, policy.minIndependentVerifiers - view.count)} more independent family audit(s) BEFORE writing your final reply.`;
    }
    if (fanOutNotices.length > 0) {
      quorumNotice = [quorumNotice, ...fanOutNotices].filter(Boolean).join('\n');
    }

    if (changed) {
      state.lastToolSeen = toolName;
      state.updatedAt = new Date().toISOString();
      return true;
    }
    return false;
  });
} catch {
  // Never fail tool pipeline
}

process.stdout.write(quorumNotice ? JSON.stringify({ systemMessage: quorumNotice }) : '{}');
