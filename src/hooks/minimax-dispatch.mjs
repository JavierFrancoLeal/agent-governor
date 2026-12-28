#!/usr/bin/env node
// Thin MiniMax Code (mcode) hook adapter -> Agent Governor Core.
// Install path, wiring and test command: docs/hooks/minimax-dispatch.md. This versioned copy is
// the source of truth; the installed copy must be re-copied after every change.
//
// Architectural boundary (Golden Rule): this file holds NO quorum, mutex, failover,
// routing or policy logic. It only translates MiniMax Code hook events into the
// vendor-agnostic payload shape expected by the Core hooks.
//
// Modes (argv[2]):
//   context    SessionStart        -> inject the Brain Coordinator briefing as context
//   prompt     UserPromptSubmit    -> save a checkpoint for cross-brain resume
//   pretool    PreToolUse          -> commit gate + writer mutex + ledger DISK_LOCK gate
//   posttool   PostToolUse         -> record mutations/audits through the Core tracker
//   stop       Stop                -> release every lock this session holds
//   end        SessionEnd          -> same release path (covers archive/idle exits)
//   probe      (any event)         -> append the raw event to the probe log (diagnostics)
//
// Fail-closed rules:
//   - The Core commit gate must answer with an explicit allow. No output, a parse error,
//     a spawn failure or a timeout all deny.
//   - run_code extraction only accepts call sites in executable positions. A call that
//     appears inside a string literal or a comment is NOT an operation. Known read-only
//     tools are recognised and ignored; an unknown tool, an aliased mutating tool, or a
//     mutating call whose arguments cannot be read all deny as undeterminable scope.
//   - Tool output is forwarded only when it is an identified, attributable result: a
//     single operation, and never a self-audit by this brain.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const OWNER = 'MINIMAX';
const APP = 'minimax';
const ALLOWED_LEDGER_OWNERS = new Set(['NONE', OWNER]);
const MUTATING_TOOLS = new Set(['bash', 'write', 'edit', 'run_code', 'task']);
const MUTATING_METHODS = new Set(['bash', 'write', 'edit', 'task']);
const READONLY_METHODS = new Set([
  'read', 'grep', 'glob', 'web_fetch', 'web_search', 'task_query', 'task_output',
  'task_stop', 'todowrite', 'sendDesktopNotification', 'self_reminder', 'ask_user',
  'skill', 'tool_search',
]);
const READONLY_TOOLS = new Set([...READONLY_METHODS].map((m) => m.toLowerCase()));
// Resolve the long-lived host process PID (e.g. mcode / MiniMax Desktop) by walking up to 6
// ancestors and matching ONLY an explicit allowlist of known long-lived harness binaries.
// Returns null (fail-closed against stale-lock auto-reclaim) if no known host binary is found
// (preventing one-shot shell or Node wrappers from ever being mistaken for the host).
function resolveHostPid() {
  const KNOWN_HOST_BINARIES = new Set(['mcode', 'minimax', 'minimax-code', 'minimax-desktop', 'codex', 'dsh', 'vibe', 'antigravity', 'electron']);
  let cur = process.ppid;
  if (!Number.isSafeInteger(cur) || cur <= 1) return null;
  for (let hop = 0; hop < 6; hop += 1) {
    try {
      const res = spawnSync('ps', ['-o', 'ppid=,comm=', '-p', String(cur)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      });
      if (res.status !== 0 || !res.stdout) return null;
      const out = res.stdout.trim();
      const m = /^(\d+)\s+(.+)$/.exec(out);
      if (!m) return null;
      const ppid = Number(m[1]);
      const comm = path.basename(m[2].trim()).replace(/^-/, '').toLowerCase();
      if (KNOWN_HOST_BINARIES.has(comm)) return cur;
      if (!Number.isSafeInteger(ppid) || ppid <= 1) return null;
      cur = ppid;
    } catch {
      return null;
    }
  }
  return null;
}

function processStartTime(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const out = res.status === 0 ? String(res.stdout || '').trim() : '';
    return out || null;
  } catch {
    return null;
  }
}

function isReadOnlyAuditorEnv(env = process.env) {
  if (env?.BRAIN_AUDITOR_READONLY === '0') return false;
  if (env?.BRAIN_AUDITOR_READONLY === '1') return true;
  if (env?.BRAIN_WRITER_TOKEN || env?.TRASUNTO_WRITER_TOKEN) return false;
  const depth = Number(env?.BRAIN_AUDITOR_DEPTH || 0);
  return Number.isFinite(depth) && depth >= 1;
}
const SAFE_MCP_READONLY_RE = /^mcp__agent-governor__agent_governor_(?:check|red_first|dual_brain_gate|source_pin|browser_gate|contrast_pair|brain_status|brain_capsule|brain_models|brain_health|brain_conformance)$/;
const MAX_INNER_OPS = 8;
const GUARD_TIMEOUT_MS = 5000;
const TRACKER_TIMEOUT_MS = 6000;
const TEXT_FIELDS = ['output', 'stdout', 'text', 'content', 'result', 'out'];
// A single sign can introduce a regular expression. The scanner consumes
// increment and decrement together so a following division stays executable.
const REGEX_PRECEDERS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '', '>', '<', '*', '%', '^', '~', '+', '-',
]);
const SPAN_SQ = 1;
const SPAN_DQ = 2;
const SPAN_TPL = 3;
const SPAN_LINE = 4;
const SPAN_BLOCK = 5;
const SPAN_REGEX = 6;
// A regular expression may follow the closing parenthesis of a control statement head
// (if / while / for / with): the paren stack records which parenthesis closed such a head.
const CONTROL_HEADS = new Set(['if', 'while', 'for', 'with']);
// A regex literal may also follow a keyword, and the previous significant character is then a
// letter: return /tools.bash/ must never be read as a tool call.
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);

function precededByRegexKeyword(src, i, kindAt = null, spanAt = null, spans = null) {
  let j = i - 1;
  for (;;) {
    while (j >= 0 && /\s/.test(src[j])) j -= 1;
    if (j < 0) return false;
    // A comment between the keyword and the slash is trivia: it must never hide the keyword, or a
    // regular expression literal would be read as executable code.
    const kind = kindAt ? kindAt[j] : 0;
    if (kind !== SPAN_LINE && kind !== SPAN_BLOCK) break;
    const span = spanAt && spanAt[j] >= 0 && spans ? spans[spanAt[j]] : null;
    if (!span) break;
    j = span.start - 1;
  }
  if (j < 0 || !/[A-Za-z0-9_$]/.test(src[j])) return false;
  if (kindAt && kindAt[j] !== 0) return false; // the word is inside a literal, not a keyword
  const end = j + 1;
  while (j >= 0 && /[A-Za-z0-9_$]/.test(src[j])) {
    if (kindAt && kindAt[j] !== 0) return false;
    j -= 1;
  }
  if (j >= 0 && src[j] === '.') return false; // a property name, not a keyword
  return REGEX_KEYWORDS.has(src.slice(j + 1, end));
}

function hooksDataDir() {
  const base = process.env.MINIMAX_HOOKS_DATA || path.join(os.homedir(), '.agent-governor', 'hooks', 'state');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function safeId(raw) {
  return String(raw || 'unknown').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128) || 'unknown';
}

function resolveGovernorRoot() {
  if (process.env.AGENT_GOVERNOR_ROOT) {
    const envRoot = path.resolve(process.env.AGENT_GOVERNOR_ROOT);
    if (fs.existsSync(path.join(envRoot, 'src', 'governor.mjs'))) return envRoot;
  }
  const homes = [os.homedir()];
  for (const home of homes) {
    const binLink = path.join(home, '.local', 'bin', 'agent-governor');
    try {
      if (fs.existsSync(binLink)) {
        const realCli = fs.realpathSync(binLink);
        const candidate = path.resolve(path.dirname(realCli), '..');
        if (fs.existsSync(path.join(candidate, 'src', 'governor.mjs'))) return candidate;
      }
    } catch {
      // try the next candidate
    }
  }
  for (const home of homes) {
    for (const dir of [
      path.join(home, 'Trasunto', 'platform', 'agent-governor'),
      path.join(home, 'Documents', 'deepseek-harness', 'default-workspace', 'agent-governor'),
    ]) {
      if (fs.existsSync(path.join(dir, 'src', 'governor.mjs'))) return dir;
    }
  }
  throw new Error('AGENT_GOVERNOR_ROOT_NOT_FOUND: ensure ~/.local/bin/agent-governor exists');
}

async function loadCore(relPath) {
  const abs = path.join(resolveGovernorRoot(), relPath);
  return import(pathToFileURL(abs).href);
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function isGitWorktree(dir) {
  if (!dir) return false;
  const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel', '--absolute-git-dir'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return res.status === 0;
}

// PreToolUse is the only mode that authorises work, so it is the only one that must fail closed:
// an event this adapter cannot read or classify is refused, never waved through.
function denyPreTool(reason) {
  process.stderr.write('[BRAIN COORDINATOR] ' + reason + '\n');
  process.exit(2);
}

function readEvent() {
  const raw = readStdin();
  if (!raw || !raw.trim()) return { ok: false, raw, payload: {}, reason: 'the event payload is empty' };
  try {
    return { ok: true, raw, payload: JSON.parse(raw) };
  } catch {
    return { ok: false, raw, payload: {}, reason: 'the event payload is not valid JSON' };
  }
}

function invalidPreToolEvent(event) {
  if (!event.ok) {
    return 'the PreToolUse event could not be read (' + event.reason + '), so the call was refused instead of authorised.';
  }
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'the PreToolUse event is not a JSON object, so this adapter cannot know what is about to run.';
  }
  if (!String(payload.session_id || '').trim()) {
    return 'the PreToolUse event carries no session_id, so a mutex taken now could never be released.';
  }
  if (!String(payload.tool_name || '').trim()) {
    return 'the PreToolUse event carries no tool_name, so the call cannot be classified as mutating or read-only.';
  }
  return '';
}

function sessionDirOf(payload) {
  return String(payload.cwd || process.cwd());
}

// ------------------------------------------------------------- lexical scan
// Classifies each character as executable (1) or inside a string, comment or regex
// literal (0). Only executable positions may yield an operation.

function scanCode(src) {
  const n = src.length;
  const mask = new Uint8Array(n);
  const kindAt = new Uint8Array(n);
  const spanAt = new Int32Array(n).fill(-1);
  const spans = [];
  const openSpans = [];
  const stack = [];
  const parens = [];
  let state = 'code';
  let prevSignificant = '';
  let afterControlParen = false;
  let i = 0;

  // Every string, comment and regular expression literal is recorded as a span, so a later stage
  // can tell trivia from a value and can refuse a mutating call hidden inside a pattern.
  const beginSpan = (start, kind) => {
    openSpans.push({ start, kind, interpolated: false });
  };
  const endSpan = (stop) => {
    const open = openSpans.pop();
    if (!open) return;
    const index = spans.length;
    spans.push({ start: open.start, end: stop, kind: open.kind, interpolated: open.interpolated });
    for (let k = open.start; k < stop; k += 1) {
      if (spanAt[k] !== -1) continue;
      kindAt[k] = open.kind;
      spanAt[k] = index;
    }
  };
  const wordsBefore = (idx, count) => {
    const out = [];
    let k = idx - 1;
    for (let w = 0; w < count; w += 1) {
      // Whitespace and comments are trivia: a comment between a keyword and its parenthesis must
      // not hide the statement head.
      for (;;) {
        while (k >= 0 && /\s/.test(src[k])) k -= 1;
        const kind = k >= 0 ? kindAt[k] : 0;
        if (kind !== SPAN_LINE && kind !== SPAN_BLOCK) break;
        const span = spans[spanAt[k]];
        if (!span) break;
        k = span.start - 1;
      }
      if (k < 0 || !mask[k] || !/[A-Za-z0-9_$]/.test(src[k])) return out;
      let s = k;
      while (s >= 0 && /[A-Za-z0-9_$]/.test(src[s])) s -= 1;
      if (s >= 0 && src[s] === '.') return out;
      out.push(src.slice(s + 1, k + 1));
      k = s;
    }
    return out;
  };

  const skipRegexLiteral = (start) => {
    let j = start + 1;
    let inClass = false;
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '[') { inClass = true; j += 1; continue; }
      if (ch === ']') { inClass = false; j += 1; continue; }
      if (ch === '/' && !inClass) return j + 1;
      if (ch === '\n') return j;
      j += 1;
    }
    return j;
  };

  while (i < n) {
    const c = src[i];
    const next = src[i + 1];

    if (state === 'code') {
      if (c === '/' && next === '/') { beginSpan(i, SPAN_LINE); state = 'line'; i += 2; continue; }
      if (c === '/' && next === '*') { beginSpan(i, SPAN_BLOCK); state = 'block'; i += 2; continue; }
      if ((c === '+' || c === '-') && next === c) {
        mask[i] = mask[i + 1] = 1;
        prevSignificant = c + next;
        afterControlParen = false;
        i += 2;
        continue;
      }
      if (c === '/') {
        if (afterControlParen || REGEX_PRECEDERS.has(prevSignificant) || precededByRegexKeyword(src, i, kindAt, spanAt, spans)) {
          const end = skipRegexLiteral(i);
          if (end <= i) { state = 'unterminated'; break; }
          beginSpan(i, SPAN_REGEX);
          endSpan(end);
          i = end;
          prevSignificant = '/';
          afterControlParen = false;
          continue;
        }
        mask[i] = 1;
        prevSignificant = c;
        afterControlParen = false;
        i += 1;
        continue;
      }
      if (c === "'") { beginSpan(i, SPAN_SQ); state = 'sq'; i += 1; continue; }
      if (c === '"') { beginSpan(i, SPAN_DQ); state = 'dq'; i += 1; continue; }
      if (c === '`') { beginSpan(i, SPAN_TPL); state = 'tpl'; i += 1; continue; }
      if (c === '(') {
        const words = wordsBefore(i, 2);
        const head = CONTROL_HEADS.has(words[0] || '') || (words[0] === 'await' && words[1] === 'for');
        parens.push({ head });
        mask[i] = 1;
        prevSignificant = c;
        afterControlParen = false;
        i += 1;
        continue;
      }
      if (c === ')') {
        const frame = parens.pop();
        mask[i] = 1;
        prevSignificant = c;
        afterControlParen = Boolean(frame && frame.head);
        i += 1;
        continue;
      }
      // Inside a template interpolation only the brace that closes the interpolation ends it: an
      // object literal or a block opens a nested level, so the first closing brace must never
      // return to the template and hide the code that follows it.
      if (c === '{' && stack.length > 0) {
        stack[stack.length - 1].depth += 1;
        mask[i] = 1;
        prevSignificant = c;
        afterControlParen = false;
        i += 1;
        continue;
      }
      if (c === '}' && stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.depth > 0) {
          frame.depth -= 1;
          mask[i] = 1;
          prevSignificant = c;
          afterControlParen = false;
          i += 1;
          continue;
        }
        stack.pop();
        state = frame.resume;
        i += 1;
        continue;
      }
      mask[i] = 1;
      if (!/\s/.test(c)) { prevSignificant = c; afterControlParen = false; }
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (c === '\n') { endSpan(i + 1); state = 'code'; }
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (c === '*' && next === '/') { endSpan(i + 2); state = 'code'; i += 2; continue; }
      i += 1;
      continue;
    }
    // Closing a literal refreshes the previous significant character: a value that follows a
    // string is a division or a new statement, never the start of a regular expression.
    if (state === 'sq') {
      if (c === '\\') { i += 2; continue; }
      if (c === "'") { endSpan(i + 1); state = 'code'; prevSignificant = "'"; afterControlParen = false; }
      i += 1;
      continue;
    }
    if (state === 'dq') {
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { endSpan(i + 1); state = 'code'; prevSignificant = '"'; afterControlParen = false; }
      i += 1;
      continue;
    }
    if (state === 'tpl') {
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { endSpan(i + 1); state = 'code'; prevSignificant = '`'; afterControlParen = false; i += 1; continue; }
      if (c === '$' && next === '{') {
        const open = openSpans[openSpans.length - 1];
        if (open) open.interpolated = true;
        stack.push({ resume: 'tpl', depth: 0 });
        state = 'code';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    break;
  }

  // A line comment is terminated by the end of the input as well as by a newline: a program that
  // ends in a comment is complete, not unterminated.
  if (state === 'line') { endSpan(n); state = 'code'; }

  return { mask, ok: state === 'code' && stack.length === 0, spans, kindAt, spanAt };
}

function fileOp(name, target) {
  return { name, args: { Path: target, file_path: target } };
}

// The gate resolves a relative path against its own process.cwd(), which is not necessarily the
// event directory, so the adapter resolves the target first: the gate must evaluate exactly the
// file that will be written. A ~-prefixed value is left to the gate, which expands it against the
// home directory and never against a working directory.
function eventTarget(cwd, target) {
  const value = String(target || '');
  if (!value || path.isAbsolute(value) || /^~(?=\/|$)/.test(value)) return value;
  return path.resolve(cwd, value);
}

// ------------------------------------------------------- argument resolution
// The governor must see exactly the text that will run. A value is accepted only when
// its text is statically known: a single string literal (or a template literal with no
// interpolation), or an identifier bound exactly once in the same program to such a
// literal. Concatenations, interpolated templates, calls and member expressions are
// refused: the previous extractor silently truncated them to the first literal, which
// let a hidden git commit reach the gate as a different, harmless command.

const DENY_PREFIX = 'The scope of this run_code call could not be determined: ';
const ARG_KEYS = {
  bash: ['command'],
  task: ['agent_name', 'subagent_type'],
  write: ['file_path', 'path'],
  edit: ['file_path', 'path'],
};
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WORD_RE = /[A-Za-z0-9_$]/;
const WS_RE = /\s/;
const SIMPLE_ESCAPES = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, 0: 0 };
// After a literal, a line break closes the declarator only when the next token cannot continue the
// expression (automatic semicolon insertion). Anything that can continue it is refused.
const EXPRESSION_CONTINUERS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '<', '>', '=', '?', ':', '.', '!', '~', '(', '[', '`']);
const CONTINUING_WORDS = new Set(['in', 'instanceof']);

function stripWs(s) {
  let out = '';
  for (const ch of s) if (!WS_RE.test(ch)) out += ch;
  return out;
}

function nextNonSpace(code, from) {
  let i = from;
  while (i < code.length && WS_RE.test(code[i])) i += 1;
  return i < code.length ? i : -1;
}

function wordAt(code, i) {
  let end = i;
  while (end < code.length && WORD_RE.test(code[end])) end += 1;
  return code.slice(i, end);
}

function nextMasked(code, mask, from) {
  for (let i = from; i < code.length; i += 1) if (mask[i]) return i;
  return -1;
}

function hasMasked(code, mask, start, end) {
  for (let i = start; i < end; i += 1) if (mask[i]) return true;
  return false;
}

// Whitespace and comments are trivia: a value may be written as = /* note */ "x" and the governor
// must still read exactly one literal. A comment is never part of a value.
function skipTrivia(code, scan, from, limit) {
  let i = from;
  while (i < limit) {
    if (WS_RE.test(code[i])) { i += 1; continue; }
    const kind = scan.kindAt[i];
    if (kind !== SPAN_LINE && kind !== SPAN_BLOCK) break;
    const span = scan.spans[scan.spanAt[i]];
    if (!span) break;
    i = span.end;
  }
  return i;
}

function bracketDepth(code, mask) {
  const depth = new Int32Array(code.length);
  let d = 0;
  for (let i = 0; i < code.length; i += 1) {
    depth[i] = d;
    if (!mask[i]) continue;
    const c = code[i];
    if (c === '{' || c === '(' || c === '[') d += 1;
    else if (c === '}' || c === ')' || c === ']') d -= 1;
  }
  return depth;
}

function matchBracket(code, mask, open) {
  let d = 0;
  for (let i = open; i < code.length; i += 1) {
    if (!mask[i]) continue;
    const c = code[i];
    if (c === '(' || c === '{' || c === '[') d += 1;
    else if (c === ')' || c === '}' || c === ']') {
      d -= 1;
      if (d === 0) return i + 1;
    }
  }
  return -1;
}

function decodeJsString(body) {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c !== '\\') { out += c; continue; }
    const n = body[i + 1];
    if (n === undefined) return null;
    i += 1;
    if (n in SIMPLE_ESCAPES) { out += String.fromCharCode(SIMPLE_ESCAPES[n]); continue; }
    if (n === 'x') {
      const hex = body.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 2;
      continue;
    }
    if (n === 'u') {
      if (body[i + 1] === '{') {
        const end = body.indexOf('}', i + 2);
        const hex = end === -1 ? '' : body.slice(i + 2, end);
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
        out += String.fromCodePoint(parseInt(hex, 16));
        i = end;
        continue;
      }
      const hex = body.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
      continue;
    }
    out += n;
  }
  return out;
}

function endsWithDeclKeyword(code, mask, i) {
  let k = i - 1;
  while (k >= 0 && WS_RE.test(code[k])) k -= 1;
  if (k < 0 || !mask[k]) return false;
  let w = k;
  while (w >= 0 && WORD_RE.test(code[w])) w -= 1;
  if (code[w] === '.') return false;
  const word = code.slice(w + 1, k + 1);
  return word === 'const' || word === 'let' || word === 'var';
}

// Bracket groups that can bind a name: a parameter list, a destructuring declaration or a
// destructuring assignment target. An identifier inside one of them is a binding, not a
// reference, so the governor can never assume which value the call site will see.
function bindingGroups(code, mask) {
  const flag = new Uint8Array(code.length);
  const stack = [];
  const KEYWORDS = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'delete', 'void', 'in', 'of',
    'new', 'await', 'do', 'else', 'try', 'finally', 'case', 'throw', 'yield', 'instanceof',
    'function', 'class',
  ]);
  const wordBefore = (i) => {
    let k = i - 1;
    while (k >= 0 && WS_RE.test(code[k])) k -= 1;
    if (k < 0 || !mask[k]) return '';
    let w = k;
    while (w >= 0 && WORD_RE.test(code[w])) w -= 1;
    if (code[w] === '.') return '';
    return code.slice(w + 1, k + 1);
  };
  const startsWith = (i, chars) => {
    const j = nextNonSpace(code, i);
    return j !== -1 && chars.some((c) => code.startsWith(c, j));
  };
  const wordStartBefore = (i) => {
    let k = i - 1;
    while (k >= 0 && WS_RE.test(code[k])) k -= 1;
    while (k >= 0 && WORD_RE.test(code[k])) k -= 1;
    return k + 1;
  };
  // The head of a for-of / for-in loop rebinds its target on every iteration, so the value the
  // call site sees is never the declaration the governor read: the target must be flagged.
  const forHeadKeyword = (open, close) => {
    let d = 0;
    for (let k = open + 1; k < close; k += 1) {
      if (!mask[k]) continue;
      const ch = code[k];
      if (ch === '(' || ch === '[' || ch === '{') { d += 1; continue; }
      if (ch === ')' || ch === ']' || ch === '}') { d -= 1; continue; }
      if (d !== 0 || !WORD_RE.test(ch)) continue;
      let end = k;
      while (end < close && WORD_RE.test(code[end])) end += 1;
      const word = code.slice(k, end);
      if ((word === 'of' || word === 'in') && code[k - 1] !== '.') return k;
      k = end - 1;
    }
    return -1;
  };
  for (let i = 0; i < code.length; i += 1) {
    if (!mask[i]) continue;
    const c = code[i];
    if (c === '(' || c === '{' || c === '[') { stack.push({ open: i, ch: c }); continue; }
    if (c !== ')' && c !== '}' && c !== ']') continue;
    const group = stack.pop();
    if (!group) continue;
    const before = wordBefore(group.open);
    let binds = false;
    if (group.ch === '(') {
      if (before === 'function' || before === 'catch') binds = true;
      else if (startsWith(i + 1, ['=>'])) binds = true;
      else if (before && !KEYWORDS.has(before) && startsWith(i + 1, ['{'])) binds = true;
      else if (before === 'for' || (before === 'await' && wordBefore(wordStartBefore(group.open)) === 'for')) {
        const kw = forHeadKeyword(group.open, i);
        if (kw !== -1) for (let k = group.open; k <= kw; k += 1) flag[k] = 1;
      }
    } else if (before === 'const' || before === 'let' || before === 'var') {
      binds = true;
    } else if (startsWith(i + 1, ['=']) && !startsWith(i + 1, ['==', '===', '=>'])) {
      binds = true;
    }
    if (binds) for (let k = group.open; k <= i; k += 1) flag[k] = 1;
  }
  return flag;
}

// Only executable positions: a literal or a comment can never introduce a binding.
function executableText(code, mask) {
  let out = '';
  for (let i = 0; i < code.length; i += 1) out += mask[i] ? code[i] : ' ';
  return out;
}

// A comment is trivia in every position a pattern reads, including between a namespace and its
// member: tools /* note */ .read(...) is the reference it looks like. The patterns run over a copy
// whose comments are replaced by spaces of the same length, so every index and the mask stay
// aligned with the original source.
function blankComments(code, scan) {
  let chars = null;
  for (const span of scan.spans) {
    if (span.kind !== SPAN_LINE && span.kind !== SPAN_BLOCK) continue;
    if (chars === null) chars = code.split('');
    for (let k = span.start; k < span.end && k < code.length; k += 1) {
      chars[k] = code[k] === '\n' ? '\n' : ' ';
    }
  }
  return chars === null ? code : chars.join('');
}

// A capability can be captured before it is called. Check the executable
// identifiers themselves, including aliases, even in programs with no direct
// tool call. Keep data keys, literal text, comments and regex bodies inert.
function hasDynamicAccess(code, scan) {
  const exec = executableText(code, scan.mask);
  const dynamic = /(?<![$\w])(?:eval|Function|Reflect|globalThis|window|self|global|this|constructor)(?![$\w])/g;
  for (const match of exec.matchAll(dynamic)) {
    const name = match[0];
    let prev = match.index - 1;
    while (prev >= 0 && WS_RE.test(code[prev])) prev -= 1;
    const next = nextNonSpace(code, match.index + name.length);
    if ((code[prev] === '{' || code[prev] === ',') && code[next] === ':') continue;
    if (code[prev] === '.' && code[prev - 1] !== '.' && name !== 'constructor' && name !== 'eval') continue;
    return true;
  }
  if (/\bwith\s*\(/.test(exec)) return true;
  // Quoted member names are data spans. Read the key of a bracket
  // selection without treating arbitrary string contents as program text.
  for (const span of scan.spans) {
    if (span.interpolated || ![SPAN_SQ, SPAN_DQ, SPAN_TPL].includes(span.kind)) continue;
    let i = span.start - 1;
    while (i >= 0 && WS_RE.test(code[i])) i -= 1;
    if (code[i] !== '[' || !scan.mask[i] || code[nextNonSpace(code, span.end)] !== ']') continue;
    let prev = i - 1;
    while (prev >= 0 && WS_RE.test(code[prev])) prev -= 1;
    if (prev < 0 || !/[\w$.)\]}"'`]/.test(code[prev])) continue;
    // A single-element array after a statement keyword is data.
    let start = prev;
    while (start >= 0 && WORD_RE.test(code[start])) start -= 1;
    if (/^(?:return|throw|yield|await|case|void|typeof)$/.test(code.slice(start + 1, prev + 1))) continue;
    const key = decodeJsString(code.slice(span.start + 1, span.end - 1));
    if (key === 'constructor' || key === 'eval') return true;
  }
  return false;
}

function resolveIdentifier(code, scan, depth, ident, useIndex = code.length) {
  const { mask } = scan;
  const decls = [];
  const binds = [];
  const bindFlag = bindingGroups(code, mask);
  let writes = 0;
  let from = 0;
  for (;;) {
    const i = code.indexOf(ident, from);
    if (i === -1) break;
    from = i + ident.length;
    const before = i > 0 ? code[i - 1] : '';
    const after = code[i + ident.length] || '';
    if (WORD_RE.test(before) || WORD_RE.test(after)) continue;
    if (!mask[i]) continue;
    if (before === '.') continue;

    // A comment between the identifier and its operator is trivia: it must never hide a rebinding.
    const j = skipTrivia(code, scan, i + ident.length, code.length);
    const next = code[j] || '';
    const nextNext = code[j + 1] || '';

    if (endsWithDeclKeyword(code, mask, i)) { decls.push(i); continue; }
    const isPlainAssign = next === '=' && nextNext !== '=' && nextNext !== '>';
    // Every assignment operator counts, including the logical and long forms (||=, &&=, ??=, **=,
    // <<=, >>=, >>>=): reading the initializer would send the guard a value the tool never receives
    // at runtime.
    const third = code[j + 2] || '';
    const fourth = code[j + 3] || '';
    const isCompoundAssign =
      ('+-*/%&|^<>~'.includes(next) && nextNext === '=') ||
      (next === nextNext && '|&?*<>'.includes(next) && third === '=') ||
      (next === '>' && nextNext === '>' && third === '>' && fourth === '=');
    const isUpdate =
      (next === '+' && nextNext === '+') || (next === '-' && nextNext === '-') ||
      (before === '+' && code[i - 2] === '+') || (before === '-' && code[i - 2] === '-');
    if (isPlainAssign || isCompoundAssign || isUpdate) writes += 1;
    // A parameter, a destructuring pattern or an arrow parameter binds the same name again, so the
    // value the call site sees is not the declaration the governor read.
    if (bindFlag[i] || (next === '=' && nextNext === '>')) binds.push(i);
  }

  if (writes > 0) return { ok: false, reason: 'reassigned' };
  if (binds.length > 0) return { ok: false, reason: 'shadowed' };
  if (decls.length !== 1) return { ok: false, reason: decls.length === 0 ? 'undeclared' : 'multideclared' };

  const d = decls[0];
  // Lexical scope: the binding must be declared at the top level of the program and before the
  // use. A declaration inside a block or a function is not necessarily the binding the call sees.
  if (depth[d] !== 0 || d > useIndex) return { ok: false, reason: 'out-of-scope' };
  const base = depth[d];
  // The declaration must carry its own initializer: a binding without a value can never be
  // resolved, and the statement that follows it is not its value.
  const eq = skipTrivia(code, scan, d + ident.length, code.length);
  if (eq >= code.length || code[eq] !== '=' || code[eq + 1] === '=' || code[eq + 1] === '>') {
    return { ok: false, reason: 'initializer' };
  }
  const v = skipTrivia(code, scan, eq + 1, code.length);
  if (v >= code.length) return { ok: false, reason: 'initializer' };
  const kind = scan.kindAt[v];
  if (kind !== SPAN_SQ && kind !== SPAN_DQ && kind !== SPAN_TPL) return { ok: false, reason: 'initializer' };
  const span = scan.spans[scan.spanAt[v]];
  if (!span || span.start !== v || span.interpolated || depth[span.start] !== base) {
    return { ok: false, reason: 'initializer' };
  }
  // Only trivia may follow the literal. The declarator ends at a semicolon or a comma, or at an
  // automatic semicolon insertion: a line break whose next token cannot continue the expression.
  const stop = skipTrivia(code, scan, span.end, code.length);
  if (stop < code.length) {
    const term = code[stop];
    if (!mask[stop] || depth[stop] !== base) return { ok: false, reason: 'initializer' };
    if (term !== ';' && term !== ',') {
      const crossedLineBreak = code.slice(span.end, stop).includes('\n');
      const continues = EXPRESSION_CONTINUERS.has(term) || CONTINUING_WORDS.has(wordAt(code, stop));
      if (!crossedLineBreak || continues) return { ok: false, reason: 'initializer' };
    }
  }
  const value = decodeJsString(code.slice(span.start + 1, span.end - 1));
  if (value === null) return { ok: false, reason: 'escape' };
  return { ok: true, value };
}

// Every top-level entry of the object literal, in source order. The governor must see exactly
// the object that will run: a spread, a computed key, an accessor, a shorthand or a repeated
// name lets JavaScript evaluate a different value than the one a scanner reads, so anything
// that is not a plain, distinct "name: value" entry denies the whole call.
function scanObjectProps(code, mask, depth, objStart) {
  const level = depth[objStart] + 1;
  const props = [];
  const seen = new Set();
  let i = objStart + 1;
  while (i < code.length) {
    if (!mask[i] || depth[i] !== level) { i += 1; continue; }
    const c = code[i];
    if (WS_RE.test(c) || c === ',') { i += 1; continue; }
    if (c === '}') return { ok: true, props };
    if (c === '.' && code[i + 1] === '.' && code[i + 2] === '.') return { ok: false, reason: 'spread' };
    if (c === '[') return { ok: false, reason: 'computed-key' };
    if (!WORD_RE.test(c)) return { ok: false, reason: 'unexpected-token' };
    let end = i;
    while (end < code.length && WORD_RE.test(code[end])) end += 1;
    const name = code.slice(i, end);
    const j = nextMasked(code, mask, end);
    if (j === -1 || code[j] !== ':') return { ok: false, reason: 'not-a-plain-entry' };
    if (seen.has(name)) return { ok: false, reason: 'duplicate-key' };
    seen.add(name);
    const v = nextNonSpace(code, j + 1);
    if (v === -1) return { ok: false, reason: 'unterminated' };
    let stop = v;
    while (stop < code.length) {
      if (mask[stop] && depth[stop] === level && (code[stop] === ',' || code[stop] === '}')) break;
      stop += 1;
    }
    props.push({ name, start: v, end: stop });
    i = stop;
  }
  return { ok: false, reason: 'unterminated' };
}

function resolveArgValue(code, scan, depth, prop) {
  const { mask } = scan;
  // Comments around a value are trivia, never part of it: the governor must read the literal that
  // will really run, and a comment must never make a readable value look unreadable.
  let start = skipTrivia(code, scan, prop.start, prop.end);
  let end = prop.end;
  while (end > start) {
    if (WS_RE.test(code[end - 1])) { end -= 1; continue; }
    const kind = scan.kindAt[end - 1];
    if (kind !== SPAN_LINE && kind !== SPAN_BLOCK) break;
    const span = scan.spans[scan.spanAt[end - 1]];
    if (!span || span.end !== end) break;
    end = span.start;
  }
  const trimmed = code.slice(start, end);
  if (!trimmed) return { ok: false, reason: 'empty', expr: '' };

  const kind = scan.kindAt[start];
  if (kind === SPAN_SQ || kind === SPAN_DQ || kind === SPAN_TPL) {
    const span = scan.spans[scan.spanAt[start]];
    if (span && span.start === start && span.end === end) {
      if (span.interpolated) return { ok: false, reason: 'expression', expr: trimmed };
      const value = decodeJsString(code.slice(start + 1, end - 1));
      if (value === null) return { ok: false, reason: 'escape', expr: trimmed };
      return { ok: true, value };
    }
  }

  if (IDENT_RE.test(trimmed)) {
    const bound = resolveIdentifier(code, scan, depth, trimmed, prop.start);
    if (bound.ok) return { ok: true, value: bound.value };
    return { ok: false, reason: bound.reason, expr: trimmed };
  }
  if (!hasMasked(code, mask, start, end)) return { ok: false, reason: 'literal', expr: trimmed };
  return { ok: false, reason: 'expression', expr: trimmed };
}

function argDeny(method, key, res) {
  const shown = String(res.expr || '').slice(0, 120);
  if (res.reason === 'expression' || res.reason === 'literal') {
    return DENY_PREFIX + 'the argument "' + key + '" of tools.' + method + '() is not a single string literal nor an identifier bound to one (found: ' + shown + '). Pass a quoted literal, or declare it once with const/let/var and use the identifier. Interpolated templates and concatenations are refused because the governor cannot see what will run.';
  }
  return DENY_PREFIX + 'the argument "' + key + '" of tools.' + method + '() is the identifier ' + shown + ', which is not bound to exactly one string literal in this program (' + res.reason + '). Declare it as const ' + shown + ' = "..."; and never reassign it.';
}

// A run_code result belongs to the call, not to any inner command. It may only be
// credited to the audited command when the program is exactly one awaited inner call
// whose result is returned through a pure read chain. Anything else could print its
// own text, so it is never attributable.
function parseDeclPrefix(prefix) {
  const compact = stripWs(prefix);
  if (!compact.endsWith('=await')) return null;
  const head = compact.slice(0, -6);
  let kw = '';
  for (const k of ['const', 'let', 'var']) {
    if (head.startsWith(k)) { kw = k; break; }
  }
  if (!kw) return null;
  const id = head.slice(kw.length);
  return IDENT_RE.test(id) ? id : null;
}

function parseReturnSuffix(suffix, id) {
  let s = stripWs(suffix);
  if (s.startsWith(';')) s = s.slice(1);
  if (!s.startsWith('return')) return false;
  let expr = s.slice(6);
  if (expr.endsWith(';')) expr = expr.slice(0, -1);
  let wrappers = 0;
  while (expr.startsWith('JSON.parse(') && expr.endsWith(')')) {
    expr = expr.slice('JSON.parse('.length, -1);
    wrappers += 1;
  }
  if (wrappers > 2) return false;
  if (!expr.startsWith(id)) return false;
  let rest = expr.slice(id.length);
  while (rest.length > 0) {
    if (rest[0] === '.') {
      let end = 1;
      while (end < rest.length && WORD_RE.test(rest[end])) end += 1;
      if (end === 1) return false;
      rest = rest.slice(end);
      continue;
    }
    if (rest[0] === '[') {
      let end = 1;
      while (end < rest.length && rest[end] >= '0' && rest[end] <= '9') end += 1;
      if (rest[end] !== ']') return false;
      rest = rest.slice(end + 1);
      continue;
    }
    return false;
  }
  return true;
}

function isPassThrough(code, meta) {
  if (!meta || meta.length !== 1) return false;
  const id = parseDeclPrefix(code.slice(0, meta[0].callStart));
  if (!id) return false;
  return parseReturnSuffix(code.slice(meta[0].callEnd), id);
}

function dirDenyReason(reason) {
  if (reason === 'background-operator') {
    return 'the command backgrounds a list with &, so the directory the commands that follow it run in cannot be determined. Run the whole line in the foreground.';
  }
  return 'the command changes directory to a value this adapter cannot resolve (' + reason + '). Use a literal path: cd /abs/path && ...';
}

// Every operation a MiniMax tool call performs, in Core terms. Returns null when the
// scope cannot be determined (the caller must then deny).
function toCoreToolCalls(payload, { ptcNote = '' } = {}) {
  const name = String(payload.tool_name || '').toLowerCase();
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const cwd = sessionDirOf(payload);

  if (name === 'bash') {
    const base = input.cwd ? path.resolve(cwd, String(input.cwd)) : cwd;
    const eff = resolveCommandDir(String(input.command || ''), base);
    if (!eff.ok) {
      return { deny: DENY_PREFIX + dirDenyReason(eff.reason) };
    }
    return { ops: [{ name: 'run_command', args: { CommandLine: eff.rest, Cwd: eff.dir } }], meta: [] };
  }
  if (name === 'write') {
    return { ops: [fileOp('write_file', eventTarget(cwd, input.path || input.file_path || ''))], meta: [] };
  }
  if (name === 'edit') {
    return { ops: [fileOp('edit_file', eventTarget(cwd, input.file_path || input.path || ''))], meta: [] };
  }
  if (name === 'task') {
    return {
      ops: [{
        name: 'invoke_subagent',
        args: { TypeName: String(input.agent_name || input.subagent_type || ''), Description: String(input.description || '') },
      }],
      meta: [],
    };
  }
  if (name !== 'run_code') return { ops: [{ name, args: input }], meta: [] };
  // Fail-closed default: refuse arbitrary JS run_code (PTC) instead of relying on lexical regex
  // scanning. Set MINIMAX_STRICT_NO_PTC=0 only for explicit legacy scanner compatibility/tests.
  if (process.env.MINIMAX_STRICT_NO_PTC !== '0') {
    return {
      deny: DENY_PREFIX + 'run_code (PTC) is disabled by default (MINIMAX_STRICT_NO_PTC=1). Use direct tool calls (bash, read, edit, write) or launch mcode with --no-ptc.' +
        (ptcNote ? ' ' + ptcNote : ''),
    };
  }

  const code = String(input.code || '');
  const lexed = scanCode(code);
  const { mask, ok } = lexed;
  if (!ok) {
    return { deny: DENY_PREFIX + 'the program has an unterminated string, comment or regex literal. Close it, or split the call.' };
  }
  // An identifier may be spelled with Unicode escapes (tool\u0073, \u0074ools, \u0065val): the
  // escaped spelling is executable code that no pattern over the source text can read, so a
  // program that carries a backslash in an executable position is refused instead of being read as
  // read-only. A backslash inside a string, a template, a comment or a regex literal is masked and
  // stays allowed.
  for (let i = 0; i < code.length; i += 1) {
    if (mask[i] === 1 && code[i] === '\\') {
      return { deny: DENY_PREFIX + 'the program spells an identifier with a Unicode escape (a backslash in executable position), so the text this adapter reads is not the text that runs. Write the identifier literally.' };
    }
  }
  // The reference patterns below read a copy whose comments are blanked, so a comment between the
  // namespace and its member can neither hide a call nor turn a read-only reference into a denial.
  const refCode = blankComments(code, lexed);
  // A mutating call written inside a regular expression literal is executable text the governor
  // must see: the pattern is refused instead of being waved through as a read-only program.
  for (const span of lexed.spans) {
    if (span.kind !== SPAN_REGEX) continue;
    if (/tools\s*\.\s*(?:bash|write|edit|task)\s*\(/.test(code.slice(span.start, span.end))) {
      return { deny: DENY_PREFIX + 'a regular expression literal contains a mutating tools call, so the scope of this program cannot be determined. Rewrite the pattern without a mutating call inside it.' };
    }
  }

  if (hasDynamicAccess(refCode, lexed)) {
    return { deny: DENY_PREFIX + 'the program uses indirect evaluation, reflection or global access. Use a direct tools call with a literal target.' };
  }

  const depth = bracketDepth(code, mask);
  const ops = [];
  const meta = [];
  // Every executable reference counts, including the read-only ones: a payload whose text is the
  // result of several inner calls is aggregated whatever those calls do.
  let innerCalls = 0;
  const refRe = /\btools\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)(\s*\()?/g;
  let m;
  while ((m = refRe.exec(refCode)) !== null) {
    if (!mask[m.index]) continue; // a literal or comment mention, not an operation
    innerCalls += 1;
    const method = m[1];
    const isCall = Boolean(m[2]);
    if (READONLY_METHODS.has(method)) continue;
    if (!MUTATING_METHODS.has(method)) {
      return { deny: DENY_PREFIX + 'tools.' + method + ' is not one of the known mutating tools this adapter can classify (' + [...MUTATING_METHODS].join(', ') + '). Read-only tools are ignored; anything else must be called directly instead of through run_code.' };
    }
    if (!isCall) {
      return { deny: DENY_PREFIX + 'tools.' + method + ' is referenced without being called, so its scope cannot be determined. Call it inline: await tools.' + method + '({ ... }).' };
    }

    const paren = m.index + m[0].length - 1;
    const open = nextNonSpace(code, paren + 1);
    if (open === -1 || code[open] !== '{') {
      return { deny: DENY_PREFIX + 'tools.' + method + '() is called without an inline object literal argument. Pass the arguments inline: await tools.' + method + '({ ' + ARG_KEYS[method][0] + ': "..." }).' };
    }
    const close = matchBracket(code, mask, paren);
    const keys = ARG_KEYS[method];
    const scan = scanObjectProps(code, mask, depth, open);
    if (!scan.ok) {
      return { deny: DENY_PREFIX + 'the object argument of tools.' + method + '() is not a plain literal of distinct name: value entries (' + scan.reason + '). A spread, a computed key, an accessor or a repeated name can make the runtime use a different value than the governor sees, so it is refused.' };
    }
    if (method === 'bash' && scan.props.some((p) => p.name === 'cwd')) {
      return { deny: DENY_PREFIX + 'tools.bash() passes cwd inside run_code, and the adapter cannot know whether the runtime honours it, so the effective directory cannot be determined. Prefix the command with a literal "cd <dir> &&" instead.' };
    }
    const present = scan.props.filter((p) => keys.includes(p.name));
    if (present.length > 1) {
      return { deny: DENY_PREFIX + 'tools.' + method + '() passes ' + present.map((p) => p.name).join(' and ') + ' at the same time, so the value that will run cannot be determined. Pass exactly one of ' + keys.join(' or ') + '.' };
    }
    let resolved = null;
    if (present.length === 0) {
      if (method !== 'task') {
        return { deny: DENY_PREFIX + 'tools.' + method + '() does not pass ' + keys.join(' or ') + ' as a single string literal. Pass a quoted literal, or declare it once with const/let/var and use the identifier.' };
      }
    } else {
      const res = resolveArgValue(code, lexed, depth, present[0]);
      if (!res.ok) return { deny: argDeny(method, present[0].name, res) };
      resolved = res.value;
    }

    if (method === 'bash') {
      const eff = resolveCommandDir(resolved, cwd);
      if (!eff.ok) {
        return { deny: DENY_PREFIX + dirDenyReason(eff.reason) };
      }
      ops.push({ name: 'run_command', args: { CommandLine: eff.rest, Cwd: eff.dir } });
    } else if (method === 'task') {
      ops.push({ name: 'invoke_subagent', args: { TypeName: resolved || '', Description: '' } });
    } else {
      ops.push(fileOp(method === 'write' ? 'write_file' : 'edit_file', eventTarget(cwd, resolved)));
    }
    meta.push({ callStart: m.index, callEnd: close });
  }

  // Any other way of reaching the tools namespace (bracket access, destructuring, aliasing)
  // cannot be classified, so it must deny instead of falling through as an opaque operation.
  const namespaceRe = /\btools\b/g;
  let ns;
  while ((ns = namespaceRe.exec(refCode)) !== null) {
    if (!mask[ns.index]) continue; // inside a literal or a comment, not an access
    if (/^tools\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*/.test(refCode.slice(ns.index))) continue;
    return {
      deny: DENY_PREFIX + 'the tools namespace is reached in a way this adapter cannot classify (bracket access, destructuring or aliasing). Call tools.<name>({ ... }) inline instead.',
    };
  }

  // A program with no mutating operation (read-only tools only, or no tool at all) changes
  // nothing: it must never reach the commit gate nor take the writer mutex.
  if (ops.length === 0) return { ops: [], meta: [], innerCalls };
  if (ops.length > MAX_INNER_OPS) {
    return { deny: DENY_PREFIX + 'this call performs ' + ops.length + ' inner operations and the limit is ' + MAX_INNER_OPS + '. Split it into smaller, explicit calls.' };
  }
  return { ops, meta, innerCalls };
}

function resolveExistingDir(baseDir, rawTarget) {
  let cur = path.resolve(baseDir, rawTarget);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    return fs.statSync(cur).isDirectory() ? cur : path.dirname(cur);
  } catch {
    return path.dirname(cur);
  }
}

function targetDirForOp(payload, op) {
  const sessionDir = sessionDirOf(payload);
  if (op.name === 'run_command') {
    return String(op.args.Cwd || sessionDir);
  }
  const target = String(op.args.Path || '');
  if (target) {
    return resolveExistingDir(sessionDir, target);
  }
  return sessionDir;
}

function targetDirsForOp(payload, op) {
  const primary = targetDirForOp(payload, op);
  const dirs = [primary];
  if (op.name === 'run_command') {
    const cmd = String(op.args.CommandLine || '');
    const dbRe = /(?:^|\s)--db(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g;
    if (/\bindex\b/i.test(cmd) && !/\b(?:audit|council)\b/i.test(cmd)) {
      let m;
      while ((m = dbRe.exec(cmd)) !== null) {
        const rawDb = m[1] || m[2] || m[3] || '';
        if (rawDb) dirs.push(resolveExistingDir(primary, rawDb));
      }
    }
    if (/\bhost-state\b/i.test(cmd) && process.env.AGENT_GOVERNOR_HOME) {
      dirs.push(resolveExistingDir(primary, process.env.AGENT_GOVERNOR_HOME));
    }
  }
  return [...new Set(dirs)];
}

// The host injects the governor's own hook context into a tool result: the quorum notice the
// tracker emits for a child call, and the context block the runtime wraps it in. Neither belongs to
// the audited command's output, and a notice in front of the envelope makes the Core unable to
// parse it (it only parses a text that starts with "{"), so both are removed before the text is
// delivered. A notice is only removed when it is a real line: inside a serialised return value its
// line break is still escaped, so it is stripped after that value is decoded.
const HOST_NOTICE_RE = /^[ \t]*\[QUORUM (?:PENDING|OK)\][^\n]*\n/gm;
const HOST_CONTEXT_RE = /<plugin-hook-context>[\s\S]*?<\/plugin-hook-context>\n?/g;

function stripHostContext(text) {
  return String(text || '').replace(HOST_CONTEXT_RE, '').replace(HOST_NOTICE_RE, '');
}

// The real MiniMax result nests the output deeper than a flat field: a direct tool call carries
// it in a content block (and in details.processOutput.stdout).
function firstContentText(content) {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const text = block.text;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (!stripHostContext(text).trim()) continue;
    return text;
  }
  return null;
}

// A run_code block holds the serialised return value of the program, so a pass-through carries the
// audited stdout as a JSON string: it is decoded exactly once. The host may wrap that value in its
// own context, so the block is also tried without it, and a decoded value is stripped again. A
// return value that is not a string (an object, a number) is left exactly as it is.
function resolveSerialisedBlock(block) {
  const attempts = [block];
  const stripped = stripHostContext(block);
  if (stripped !== block) attempts.push(stripped);
  for (const attempt of attempts) {
    if (!attempt.trim()) continue;
    let value;
    try {
      value = JSON.parse(attempt);
    } catch {
      continue;
    }
    if (typeof value !== 'string') return stripHostContext(attempt);
    const clean = stripHostContext(value);
    if (clean.trim()) return clean;
  }
  return null;
}

// Identified, attributable output only. No generic serialisation: an unidentified
// result must never become evidence of an audit verdict.
function resolveResponseText(payload) {
  const candidates = [
    payload.tool_response,
    payload.toolResponse,
    payload.tool_result,
    payload.toolResult,
    payload.result,
    payload.output,
  ];
  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    if (typeof c === 'string') {
      const clean = stripHostContext(c);
      if (clean.trim()) return clean;
      continue;
    }
    if (typeof c === 'object') {
      for (const field of TEXT_FIELDS) {
        const v = c[field];
        if (typeof v !== 'string') continue;
        const clean = stripHostContext(v);
        if (clean.trim()) return clean;
      }
    }
  }
  const isRunCode = String(payload.tool_name || '') === 'run_code';
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const block = firstContentText(c.content);
    if (block) {
      const serialised = isRunCode || Boolean(c.details && c.details.ptc);
      const text = serialised ? resolveSerialisedBlock(block) : stripHostContext(block);
      if (text && text.trim()) return text;
    }
    const stdout = c.details && c.details.processOutput && c.details.processOutput.stdout;
    if (typeof stdout === 'string') {
      const clean = stripHostContext(stdout);
      if (clean.trim()) return clean;
    }
  }
  return null;
}

// The directory a command really runs in: a leading chain of literal "cd <dir> &&" prefixes
// and a leading "git -C <dir>". The guard, the mutex and the tracker must all evaluate the
// repository the command will touch, not the session directory.
const DIR_TAB = String.fromCharCode(9);
const DIR_BSLASH = String.fromCharCode(92);
const DIR_BACKTICK = String.fromCharCode(96);
const DIR_OPERATORS = ' &|;()<>' + DIR_TAB;

function takeDirToken(src) {
  let i = 0;
  while (i < src.length && (src[i] === ' ' || src[i] === DIR_TAB)) i += 1;
  if (i >= src.length) return null;
  const q = src[i];
  if (q === '"' || q === "'") {
    const end = src.indexOf(q, i + 1);
    if (end === -1) return null;
    const inner = src.slice(i + 1, end);
    if (inner.includes(DIR_BSLASH) || inner.includes(DIR_BACKTICK)) return null;
    return { value: inner, rest: src.slice(end + 1) };
  }
  let j = i;
  while (j < src.length && !DIR_OPERATORS.includes(src[j])) j += 1;
  if (j === i) return null;
  const value = src.slice(i, j);
  if (value.includes(DIR_BSLASH) || value.includes(DIR_BACKTICK)) return null;
  return { value, rest: src.slice(j) };
}

function startsWithWord(src, word) {
  if (!src.startsWith(word)) return false;
  const next = src[word.length];
  return next === undefined || next === ' ' || next === DIR_TAB;
}

// Shell structure, not shell text: a separator inside quotes is part of an argument, and a command
// substitution is a command of its own. Both are found by scanning instead of splitting blindly.
function matchShellParen(src, open) {
  let depth = 0;
  let quote = '';
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if (quote === '"') {
      if (c === '\\') { i += 1; continue; }
      if (c === '"') { quote = ''; continue; }
      continue;
    }
    if (c === '\\') { i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return -1;
}

function shellSplit(src) {
  const n = src.length;
  const sep = new Uint8Array(n);
  const substitutions = [];
  let background = false;
  let quote = '';
  let i = 0;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1] || '';
    if (quote === "'") {
      if (c === "'") quote = '';
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { quote = ''; i += 1; continue; }
      if (c === '$' && next === '(') {
        const end = matchShellParen(src, i + 1);
        if (end === -1) { substitutions.push(src.slice(i + 2)); i = n; continue; }
        substitutions.push(src.slice(i + 2, end - 1));
        i = end;
        continue;
      }
      if (c === '`') {
        const end = src.indexOf('`', i + 1);
        if (end === -1) { substitutions.push(src.slice(i + 1)); i = n; continue; }
        substitutions.push(src.slice(i + 1, end));
        i = end + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; i += 1; continue; }
    if (c === '`') {
      const end = src.indexOf('`', i + 1);
      if (end === -1) { substitutions.push(src.slice(i + 1)); i = n; continue; }
      substitutions.push(src.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (c === '$' && next === '(') {
      const end = matchShellParen(src, i + 1);
      if (end === -1) { substitutions.push(src.slice(i + 2)); i = n; continue; }
      substitutions.push(src.slice(i + 2, end - 1));
      i = end;
      continue;
    }
    if (c === '&' && next === '&') { sep[i] = 1; sep[i + 1] = 1; i += 2; continue; }
    if (c === '&') {
      // &> and >& are redirections; a lone & backgrounds the whole preceding list, so the
      // directory the commands that follow it run in cannot be determined.
      const prev = src[i - 1] || '';
      if (next === '>' || prev === '>' || prev === '<') { i += 1; continue; }
      sep[i] = 1;
      background = true;
      i += 1;
      continue;
    }
    if (c === '|' && next === '|') { sep[i] = 1; sep[i + 1] = 1; i += 2; continue; }
    if (c === ';' || c === '|' || c === '\n') { sep[i] = 1; i += 1; continue; }
    i += 1;
  }
  const segments = [];
  let start = 0;
  for (let k = 0; k < n; k += 1) {
    if (!sep[k]) continue;
    segments.push(src.slice(start, k));
    start = k + 1;
  }
  segments.push(src.slice(start));
  return { segments, substitutions, background };
}

// A scope change inside a command substitution touches a repository the mutex cannot see, so it is
// refused instead of being normalised away.
// A segment may open a group or a subshell before its command: (cd /tmp && pwd) changes the
// directory the commands inside it run in, so the openers are skipped before the scope change is
// recognised. Without this a subshell hides a scope change the mutex cannot see.
const GROUP_OPENERS = '([{!';

function stripGroupOpeners(text) {
  let t = String(text || '').trim();
  for (;;) {
    let i = 0;
    while (i < t.length && (t[i] === ' ' || t[i] === DIR_TAB)) i += 1;
    if (i >= t.length || !GROUP_OPENERS.includes(t[i])) return t;
    t = t.slice(i + 1).trim();
  }
}

function unquoteLeadingWord(text) {
  const t = String(text || '').trimStart();
  const m = /^((?:\\.|"[^"\\]*"|'[^']*'|[^\s\t"'\\])+)(?=[ \t]|$)/.exec(t);
  if (!m) return t;
  const raw = m[1];
  const unquoted = raw.replace(/"([^"\\]*)"|'([^']*)'|\\(.)/g, (_, dq, sq, esc) => dq ?? sq ?? esc ?? '');
  return unquoted + t.slice(raw.length);
}

function stripCommandPrefixes(text) {
  let t = stripGroupOpeners(text);
  for (let guard = 0; guard < 12; guard += 1) {
    // Strip leading POSIX env assignments (FOO="a b" cmd ...) BEFORE unquoting so quoted spaces stay intact.
    const assign = t.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s\t]*)(?:[ \t]+|$)/);
    if (assign) {
      t = stripGroupOpeners(t.slice(assign[0].length));
      continue;
    }
    t = unquoteLeadingWord(t);
    if (startsWithWord(t, 'command')) {
      let rest = unquoteLeadingWord(t.slice('command'.length).trimStart());
      let lookupOnly = false;
      while (rest.startsWith('-')) {
        const tok = rest.match(/^(\S+)(?:[ \t]+|$)/);
        if (!tok) break;
        const flag = tok[1];
        rest = unquoteLeadingWord(rest.slice(tok[0].length));
        if (flag === '--') break;
        if (flag === '-v' || flag === '-V' || (/^-[pVv]+$/.test(flag) && /[vV]/.test(flag))) {
          lookupOnly = true;
          break;
        }
        if (flag !== '-p' && !/^-[p]+$/.test(flag)) break;
      }
      if (lookupOnly) return t;
      t = stripGroupOpeners(rest);
      continue;
    }
    if (startsWithWord(t, 'builtin')) {
      let rest = unquoteLeadingWord(t.slice('builtin'.length).trimStart());
      if (rest.startsWith('--')) rest = rest.replace(/^--(?:[ \t]+|$)/, '');
      t = stripGroupOpeners(rest);
      continue;
    }
    if (startsWithWord(t, 'exec')) {
      let rest = unquoteLeadingWord(t.slice('exec'.length).trimStart());
      while (rest.startsWith('-')) {
        const tok = rest.match(/^(\S+)(?:[ \t]+|$)/);
        if (!tok) break;
        const flag = tok[1];
        rest = unquoteLeadingWord(rest.slice(tok[0].length));
        if (flag === '--') break;
        if (flag === '-a') {
          const arg = rest.match(/^\S+(?:[ \t]+|$)/);
          if (arg) rest = unquoteLeadingWord(rest.slice(arg[0].length));
        }
      }
      t = stripGroupOpeners(rest);
      continue;
    }
    if (startsWithWord(t, 'noglob') || startsWithWord(t, 'nocorrect')) {
      const kw = startsWithWord(t, 'noglob') ? 'noglob' : 'nocorrect';
      t = stripGroupOpeners(t.slice(kw.length));
      continue;
    }
    if (startsWithWord(t, 'time')) {
      let rest = unquoteLeadingWord(t.slice('time'.length).trimStart());
      while (rest.startsWith('-')) {
        const tok = rest.match(/^(\S+)(?:[ \t]+|$)/);
        if (!tok) break;
        const flag = tok[1];
        rest = unquoteLeadingWord(rest.slice(tok[0].length));
        if (flag === '--') break;
        if (flag === '-f' || flag === '--format' || flag === '-o' || flag === '--output') {
          const arg = rest.match(/^\S+(?:[ \t]+|$)/);
          if (arg) rest = unquoteLeadingWord(rest.slice(arg[0].length));
        }
      }
      t = stripGroupOpeners(rest);
      continue;
    }
    return t;
  }
  // Fail closed when prefix nesting exceeds the guard limit.
  return 'cd';
}

// True when one command segment changes the directory it runs in.
function segmentChangesScope(segment) {
  const t = stripCommandPrefixes(segment);
  if (startsWithWord(t, 'cd')) return true;
  if (startsWithWord(t, 'git')) {
    const afterGit = t.slice(3).trim();
    if (afterGit.startsWith('-C') && (afterGit.length === 2 || afterGit[2] === ' ' || afterGit[2] === DIR_TAB)) return true;
  }
  return false;
}

function substitutionChangesScope(text, depth = 0) {
  if (depth > 2) return true;
  const split = shellSplit(String(text || ''));
  if (split.segments.some((seg) => segmentChangesScope(seg))) return true;
  return split.substitutions.some((inner) => substitutionChangesScope(inner, depth + 1));
}

function resolveCommandDir(commandLine, baseDir) {
  let rest = String(commandLine || '').trim();
  let dir = baseDir;
  const unresolvable = (v) => v.includes('$') || v.includes('~') || v.includes('*') || v.includes('?') || v === '-';
  for (let guard = 0; guard < 8; guard += 1) {
    if (!startsWithWord(rest, 'cd')) break;
    const tok = takeDirToken(rest.slice(2));
    if (!tok || !tok.value || unresolvable(tok.value)) return { ok: false, reason: 'unresolvable' };
    dir = path.resolve(dir, tok.value);
    rest = tok.rest.trim();
    if (rest === '') return { ok: true, dir, rest };
    // Only && guarantees that the next command runs in the new directory. With ; or || it may
    // run in the original one, so the effective directory cannot be normalised: refuse it.
    if (!rest.startsWith('&&')) return { ok: false, reason: 'conditional-directory' };
    rest = rest.slice(2).trim();
  }
  // A scope change that is not the leading prefix cannot be attributed to the whole line: a later
  // cd, or a git -C that scopes one invocation only. Refuse instead of protecting the wrong repo.
  // Separators inside quotes are text, not structure, and a command substitution is scanned on its
  // own: a scope change hidden in either one must still be refused.
  const split = shellSplit(rest);
  if (split.background) {
    return { ok: false, reason: 'background-operator' };
  }
  if (split.substitutions.some((text) => substitutionChangesScope(text))) {
    return { ok: false, reason: 'substitution-scope' };
  }
  const segments = split.segments;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = stripCommandPrefixes(segments[i]);
    if (startsWithWord(seg, 'cd')) return { ok: false, reason: 'later-directory-change' };
    if (!startsWithWord(seg, 'git')) continue;
    const afterGit = seg.slice(3).trim();
    if (!afterGit.startsWith('-C') || (afterGit.length > 2 && afterGit[2] !== ' ' && afterGit[2] !== DIR_TAB)) continue;
    if (segments.length > 1) return { ok: false, reason: 'scoped-command' };
    const tok = takeDirToken(afterGit.slice(2));
    if (!tok || !tok.value || unresolvable(tok.value)) return { ok: false, reason: 'unresolvable' };
    // The Core resolves -C again against Cwd, so only an absolute value is safe to keep.
    if (!path.isAbsolute(tok.value)) return { ok: false, reason: 'relative-scoped-command' };
    return { ok: true, dir: path.resolve(dir, tok.value), rest };
  }
  return { ok: true, dir, rest };
}

// A wrapper command (command, env, nohup, time, sudo) or a quoted segment (bash -c "...") must never
// hide this brain's own review from the self-audit guard, so the binary token is matched after any
// separator, quote or space instead of only at the start of a command.
const MCODE_SELF_RE = /(?:^|[\s;&|("'`])((?:\/|~\/)[^\s;&|]*\/)?mcode\s/;
const MCODE_REVIEW_RE = /(?:^|[\s;&|("'`])((?:\/|~\/)[^\s;&|]*\/)?mcode\s+exec\s+review\b/;

function isSelfAuditCommand(cmd) {
  const text = String(cmd || '');
  // A MiniMax session must never credit an audit this brain produced itself.
  if (MCODE_SELF_RE.test(text)) return true;
  if (!/\bbrain\s+(?:audit|council|resume)\b/.test(text)) return false;
  const m = /--auditor(?:=|\s+)([A-Za-z0-9._-]+)/i.exec(text);
  if (m) return /^(?:minimax|mcode)$/i.test(m[1]);
  if (/\bbrain\s+council\b/.test(text)) {
    // A council publishes one result per participant: only an explicit MiniMax participant makes
    // the whole call a self-audit, otherwise the other families' votes must survive.
    return /--(?:members|executor|auditors)(?:=|\s+)[^\s]*(?:minimax|mcode)/i.test(text);
  }
  // A bare `brain audit` resolves its auditor from policy: the effective auditor is read from the
  // output instead of being assumed, and an output that names none is never credited.
  return false;
}

// The governor may fail over to another auditor: a MiniMax session must never credit a vote that
// MiniMax actually produced, whatever the command asked for.
function isSelfAuditOutput(payload, cmd) {
  if (!/\bbrain\s+(?:audit|council|resume)\b/.test(String(cmd || ''))) return false;
  const text = String(resolveResponseText(payload) || '');
  // `brain audit` and `brain resume` report `auditor`; `brain council` publishes one `adapter`
  // (with its `family`) per participant. A vote this brain produced must never be credited,
  // whatever the command asked for.
  return /"(?:auditor|adapter|family)"\s*:\s*"[^"]*(?:minimax|mcode)/i.test(text);
}

function isCouncilCommand(cmd) {
  return /\bbrain\s+council\b/.test(String(cmd || ''));
}

// A participant that produced no verdict (unsupported, failed, circuit-open, skipped) must never
// discard the votes the other families produced.
function memberProducedVerdict(member) {
  if (!member || typeof member !== 'object') return false;
  const status = String(member.status || '').toLowerCase();
  if (status && status !== 'ok') return false;
  return [member.output, member.verdict].some((v) => typeof v === 'string' && v.trim().length > 0);
}

function namesThisBrain(member) {
  if (!member || typeof member !== 'object') return false;
  return ['adapter', 'auditor', 'family'].some((key) => /minimax|mcode/i.test(String(member[key] || '')));
}

// A council publishes one result per participant: it is a self-audit only when this brain actually
// produced a verdict in it. An output that is not a readable council envelope fails closed.
function councilSelfAudit(payload, cmd) {
  const command = String(cmd || '');
  if (MCODE_SELF_RE.test(command)) return true;
  const text = String(resolveResponseText(payload) || '');
  let envelope = null;
  try {
    envelope = JSON.parse(text);
  } catch {
    envelope = null;
  }
  if (envelope && typeof envelope === 'object' && Array.isArray(envelope.results)) {
    return envelope.results.some((m) => memberProducedVerdict(m) && namesThisBrain(m));
  }
  return /--(?:members|executor|auditors)(?:=|\s+)[^\s]*(?:minimax|mcode)/i.test(command) ||
    /"(?:auditor|adapter|family)"\s*:\s*"[^"]*(?:minimax|mcode)/i.test(text);
}

// A MiniMax session must never produce the audit that credits it. These shapes are refused
// before the Core runs, so no verdict is ever written to the task ledger.
function isRefusedSelfAudit(cmd) {
  const text = String(cmd || '');
  if (MCODE_REVIEW_RE.test(text)) return true;
  if (!/\bbrain\s+(?:audit|council|resume)\b/.test(text)) return false;
  const m = /--auditor(?:=|\s+)([A-Za-z0-9._-]+)/i.exec(text);
  if (m) return /^(?:minimax|mcode)$/i.test(m[1]);
  if (/\bbrain\s+council\b/.test(text)) {
    return /--(?:members|executor|auditors)(?:=|\s+)[^\s]*(?:minimax|mcode)/i.test(text);
  }
  return false;
}

function isBareBrainAudit(cmd) {
  const text = String(cmd || '');
  return /\bbrain\s+(?:audit|resume)\b/.test(text) && !/--auditor(?:=|\s+)/i.test(text);
}

// An unreadable policy must not authorise a possibly self-audit: fail closed. The decision must
// read the policy of the repository the command will audit (the CLI resolves it with
// loadPolicy(root)), so a repo-local roles override can never hide that this brain is the auditor.
async function policyAuditorIsThisBrain(payload, op) {
  try {
    const { loadPolicy, resolveRoles } = await loadCore('src/brain/policy.mjs');
    const { project } = await loadCore('src/brain/coordinator.mjs');
    const eff = resolveCommandDir(String(op?.args?.CommandLine || ''), targetDirForOp(payload, op));
    if (!eff.ok) return true;
    let root = '';
    try {
      root = String(project(eff.dir)?.root || '');
    } catch {
      return true;
    }
    if (!root) return true;
    const auditor = resolveRoles(loadPolicy(root), { isAvailable: () => true }).auditor;
    const id = String(auditor?.id || '').trim().toLowerCase();
    if (!id) return true;
    if (id === 'minimax' || id === 'mcode') return true;
    return String(auditor?.spec?.family || auditor?.spec?.effectiveFamily || '').toLowerCase() === 'minimax';
  } catch {
    return true;
  }
}

function identifiesAuditor(payload) {
  const text = String(resolveResponseText(payload) || '');
  return /"(?:auditor|adapter)"\s*:\s*"[^"]+"/i.test(text);
}

function toCorePayload(payload, toolCall, { withResponse = false, attribution = 'unattributable', reason = '' } = {}) {
  const text = withResponse ? resolveResponseText(payload) : null;
  return {
    conversationId: String(payload.session_id || ''),
    rootConversationId: String(payload.session_id || ''),
    cwd: sessionDirOf(payload),
    workspacePaths: [sessionDirOf(payload)],
    toolCall,
    origin: String(payload.tool_name || '').toLowerCase() === 'run_code' ? 'run_code' : 'direct',
    outputAttribution: attribution,
    ...(reason ? { outputAttributionReason: reason } : {}),
    ...(text ? { toolResponse: { output: text } } : {}),
    ...(payload.error ? { error: payload.error } : {}),
  };
}

// ------------------------------------------------------- held-lock journal
// Append-only: concurrent hooks never read-modify-write the same file, so no entry can
// be lost. The intent is appended BEFORE acquiring, so a kill between acquire and
// bookkeeping still leaves a releasable record.

function journalFile(sessionId) {
  return path.join(hooksDataDir(), `locks-${safeId(sessionId)}.jsonl`);
}

function appendJournal(sessionId, entry) {
  try {
    fs.appendFileSync(journalFile(sessionId), JSON.stringify(entry) + '\n', { mode: 0o600 });
    return true;
  } catch {
    // A mutex without a releasable record would strand the worktree, so the caller must refuse.
    return false;
  }
}

function readJournal(sessionId) {
  const rawEntries = [];
  try {
    const lines = fs.readFileSync(journalFile(sessionId), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') rawEntries.push(parsed);
      } catch {}
    }
  } catch {
    return [];
  }
  const groupReadyAt = new Map();
  for (const e of rawEntries) {
    if (e.groupReady && Number.isFinite(e.readyAt)) groupReadyAt.set(String(e.groupReady), e.readyAt);
  }
  const entries = rawEntries.filter((e) => e.repo && e.repo.root && e.repo.dir && e.repo.gitDir);
  // The last entry per key wins: an entry marked released was rolled back by PreToolUse, so it must
  // never be released (or kept) again.
  const last = new Map();
  for (const entry of entries) last.set(String(entry.key || entry.repo.dir), entry);
  return [...last.values()]
    .filter((e) => e.released !== true && e.aborted !== true)
    .map((e) => (e.group && groupReadyAt.has(String(e.group)) ? { ...e, groupReadyAt: groupReadyAt.get(String(e.group)) } : e));
}

function groupReadyFile(sessionId, group) {
  return `${journalFile(sessionId)}.ready-${safeId(group)}`;
}

function appendGroupReady(sessionId, group, readyAt) {
  try {
    const file = groupReadyFile(sessionId, group);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify({ groupReady: group, readyAt })}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function readGroupReadyAt(sessionId, group) {
  if (!group) return null;
  try {
    const file = groupReadyFile(sessionId, group);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    if (!parsed || String(parsed.groupReady || '') !== String(group) || !Number.isFinite(parsed.readyAt)) {
      return null;
    }
    // Each group has its own dedicated sidecar file, so its mtimeMs/ctimeMs reflects only this
    // group's publication time without delaying earlier groups in the same session.
    const st = fs.statSync(file);
    return Math.max(parsed.readyAt, st.mtimeMs, st.ctimeMs);
  } catch {
    return null;
  }
}

// The journal is never truncated: a concurrent PreToolUse may register a mutex after a snapshot was
// read, so a released entry is marked instead (see readJournal).

// ------------------------------------------------------------------- context

const BRIEFING = [
  '[BRAIN COORDINATOR — MiniMax Code is a governed local brain]',
  'You are MiniMax Code (mcode), family "minimax", ledger owner MINIMAX, one of the',
  "founder's 5 local brains under Agent Governor. Canonical rules (read before substantive work):",
  '  $HOME/.agent-governor/CONSTITUTION.md   (Tier-0 constitution)',
  '  $HOME/.agent-governor/policy.json       (roles, quorum, adapters)',
  '  $HOME/.agent-governor/ECONOMICS_PLAYBOOK.md (asymmetric routing)',
  '  $HOME/.dsh/PROTOCOLO.md                 (relay rhythm, DISK_LOCK, envelope)',
  'Standing rules:',
  '  1. Stratum 0 first at 0 tokens: MCP tool agent_governor_check before waking any model.',
  '  2. Never work solo on substantive engineering, architecture, specs, config or git commit/push',
  '     unless the founder opts out for the current turn. Quorum = 2 independent model families.',
  '  3. One writer per Git worktree. Respect DISK_LOCK in <gitTopLevel>/.dsh/dialogue.md.',
  '     Your writer mutex and the Core commit gate are enforced by hooks; they deny by design.',
  '  4. Anti-recursion: when invoked headless/read-only as an auditor you ARE the independent',
  '     verifier — never spawn another auditor. You cannot audit your own work.',
  '  5. Language: chat with the founder in Spanish; public docs, READMEs and postmortems in English.',
  '  6. Never validate external patches with syntax checks alone; run real imports and tests.',
  '  7. End every substantive reply with the traceability footer:',
  '     > **Brain Coordinator:** <Provider(s)> (<tier/model>, <what was audited/verified>)',
  'Tools: MCP server "agent-governor" (agent_governor_check, _red_first, _dual_brain_gate,',
  '  _source_pin, _browser_gate, _contrast_pair, _brain_status, _brain_capsule, _brain_models,',
  '  _brain_health) and the CLI `agent-governor brain <status|capsule|models|health|policy|context|',
  '  audit|council|resume|arbitrate|lock-status|recover>` — the CLI requires a Git repository.',
  'Audit hygiene: run an audit as a single direct command. Do not pipe it (a pipe makes the',
  '  Core unable to resolve the audit target, so the verdict is never credited).',
  'Your default role per policy: fallback executor and fallback auditor (MiniMax-M4 frontier/standard,',
  '  MiniMax-M3.1-Flash reflex).',
].join('\n');

// --------------------------------------------------------------------- modes

function modeProbe(payload, rawText = '') {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    raw: payload,
    ...(rawText ? { rawText: rawText.slice(0, 20000) } : {}),
    argv: process.argv.slice(2),
  });
  try {
    fs.appendFileSync(path.join(hooksDataDir(), 'probe.jsonl'), line + '\n', { mode: 0o600 });
  } catch {
    // non-fatal
  }
  process.exit(0);
}

// Turn-0 fail-fast check: delegate to Core adapters.mjs so the beta.ptc YAML parser has a single source of truth.
async function detectLocalMinimaxPtcConflict() {
  if (process.env.MINIMAX_STRICT_NO_PTC === '0') return '';
  try {
    const { detectMinimaxPtcConflict } = await loadCore('src/brain/adapters.mjs');
    const res = detectMinimaxPtcConflict({ env: process.env });
    return res?.conflict ? String(res.message || '') : '';
  } catch {
    return '';
  }
}

async function modeContext() {
  const conflict = await detectLocalMinimaxPtcConflict();
  process.stdout.write((conflict ? conflict + '\n\n' : '') + BRIEFING + '\n');
  process.exit(0);
}

async function modePrompt(payload) {
  if (isReadOnlyAuditorEnv(process.env)) process.exit(0);
  const prompt = String(payload.prompt || '').trim();
  const sessionId = String(payload.session_id || '');
  if (!prompt || !sessionId) process.exit(0);
  try {
    process.env.BRAIN_LEGACY_LOCK_DIRS = process.env.BRAIN_LEGACY_LOCK_DIRS || 'trasunto-brain';
    const { saveCheckpoint, project, acquireSessionWriter } = await loadCore('src/brain/coordinator.mjs');
    const cwd = sessionDirOf(payload);
    if (!isGitWorktree(cwd)) process.exit(0);
    const repo = project(cwd);
    const value = {
      objective: prompt,
      conversationId: sessionId,
      app: APP,
      source: APP,
      updatedAt: new Date().toISOString(),
    };

    const promptKey = `${safeId(sessionId)}:prompt-checkpoint:${crypto.randomUUID()}`;
    const repoRef = { root: repo.root, dir: repo.dir, gitDir: repo.gitDir };
    if (!appendJournal(sessionId, { key: promptKey, repo: repoRef, holderProcessPid: process.pid, holderStartTime: processStartTime(process.pid) })) process.exit(0);
    let release = null;
    try {
      release = acquireSessionWriter(repo.root, {
        owner: OWNER,
        app: APP,
        sessionId,
        stepId: promptKey,
      });
    } catch {
      appendJournal(sessionId, { key: promptKey, aborted: true, repo: repoRef });
      process.exit(0);
    }
    try {
      saveCheckpoint(repo, value, 'minimax.json');
      const handoffPath = path.join(repo.dir, 'handoff.json');
      let owned = !fs.existsSync(handoffPath);
      let previous = {};
      if (!owned) {
        try {
          const parsed = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
          owned = parsed?.source === APP;
          if (owned && parsed && typeof parsed === 'object') previous = parsed;
        } catch {
          owned = false;
        }
      }
      // Never drop the fields the Core wrote (phase, executor, auditor, revision, taskId): a
      // checkpoint this brain owns may already carry them.
      if (owned) saveCheckpoint(repo, { ...previous, ...value }, 'handoff.json');
    } finally {
      try {
        const released = typeof release === 'function' && release() === true;
        if (released) appendJournal(sessionId, { key: promptKey, released: true, repo: repoRef });
      } catch {
        // best-effort release; journal still allows Stop/SessionEnd to retry
      }
    }
  } catch {
    // checkpointing is best-effort and must never block the turn
  }
  process.exit(0);
}

function commitGuardDecision(payload, toolCall) {
  try {
    const target = path.join(resolveGovernorRoot(), 'src', 'hooks', 'brain-coordinator-commit-guard.mjs');
    const res = spawnSync(process.execPath, [target], {
      input: JSON.stringify(toCorePayload(payload, toolCall, { withResponse: false })),
      encoding: 'utf8',
      timeout: GUARD_TIMEOUT_MS,
      env: process.env,
    });
    if (res.error) return { decision: 'error', reason: `commit gate unavailable: ${res.error.message}` };
    if (res.status !== 0) return { decision: 'error', reason: `commit gate exited ${res.status}` };
    const out = String(res.stdout || '').trim();
    if (!out) return { decision: 'error', reason: 'commit gate returned no decision' };
    let parsed;
    try {
      parsed = JSON.parse(out);
    } catch {
      return { decision: 'error', reason: 'commit gate returned an unparseable decision' };
    }
    if (parsed?.decision === 'allow') return { decision: 'allow' };
    return { decision: 'deny', reason: String(parsed?.reason || 'the Core commit gate did not allow this operation') };
  } catch (err) {
    return { decision: 'error', reason: `commit gate failed: ${err?.message || err}` };
  }
}

async function modePreTool(payload) {
  const toolName = String(payload.tool_name || '').toLowerCase();
  if (!toolName) {
    denyPreTool('the PreToolUse event carries no tool_name, so the call cannot be classified as mutating or read-only.');
  }
  if (!MUTATING_TOOLS.has(toolName)) {
    if (READONLY_TOOLS.has(toolName) || SAFE_MCP_READONLY_RE.test(toolName)) {
      process.exit(0);
    }
    denyPreTool(
      `the tool "${toolName}" is not in the governed mutating or read-only allowlist, so it was refused fail-closed.`,
    );
  }

  const sessionId = String(payload.session_id || '');
  if (!sessionId) {
    denyPreTool('the PreToolUse event carries no session_id, so a mutex taken now could never be released.');
  }

  const ptcNote = toolName === 'run_code' && process.env.MINIMAX_STRICT_NO_PTC !== '0'
    ? await detectLocalMinimaxPtcConflict()
    : '';
  const classified = toCoreToolCalls(payload, { ptcNote });
  if (classified.deny) {
    process.stderr.write('[BRAIN COORDINATOR] ' + classified.deny + '\n');
    process.exit(2);
  }
  const ops = classified.ops;
  const readOnlyAuditor = isReadOnlyAuditorEnv(process.env);

  // Read-only auditor sessions (BRAIN_AUDITOR_READONLY=1 or BRAIN_AUDITOR_DEPTH >= 1 without
  // writer token) must NEVER write files, run mutating shell commands, or acquire writer.lock,
  // while still enforcing self-audit refusal and the Core commit/tamper guard.
  if (readOnlyAuditor) {
    if (toolName === 'write' || toolName === 'edit' || ops.some((o) => o.name === 'write_file' || o.name === 'edit_file')) {
      denyPreTool('READONLY_AUDITOR_WRITE_BLOCKED: read-only auditor sessions cannot write or edit files.');
    }
  }

  for (const op of ops) {
    const cmd = op.name === 'run_command' ? String(op.args?.CommandLine || '') : '';
    if (cmd && isRefusedSelfAudit(cmd)) {
      denyPreTool(
        'this MiniMax session may not run an audit that MiniMax itself would produce (' + cmd.slice(0, 120) + '). ' +
          'Name another family with --auditor, or run the audit from that family\'s own session.',
      );
    }
    if (cmd && isBareBrainAudit(cmd) && (await policyAuditorIsThisBrain(payload, op))) {
      denyPreTool(
        'the policy auditor of a bare `brain audit` is this brain, so the call was refused: a MiniMax session ' +
          'may not run an audit that MiniMax itself would produce. Name another family with --auditor.',
      );
    }
    const decision = commitGuardDecision(payload, op);
    if (decision.decision !== 'allow') {
      process.stderr.write(`[BRAIN COORDINATOR] ${decision.reason}\n`);
      process.exit(2);
    }
  }

  if (readOnlyAuditor) {
    const { isReadOnlyShellCommand } = await loadCore('src/brain/coordinator.mjs');
    for (const op of ops) {
      if (op.name !== 'run_command') {
        denyPreTool(`READONLY_AUDITOR_WRITE_BLOCKED: read-only auditor sessions cannot run "${op.name}".`);
      }
      const cmd = String(op.args?.CommandLine || '');
      if (!cmd || !isReadOnlyShellCommand(cmd)) {
        denyPreTool(
          `READONLY_AUDITOR_WRITE_BLOCKED: read-only auditor sessions may only run verified read-only commands (refused: ${cmd.slice(0, 120)}).`,
        );
      }
    }
    process.exit(0);
  }

  // A refused call must never strand a repository it already locked: every mutex taken in this
  // call is released before the call is denied.
  const taken = [];
  const rollback = () => {
    for (const entry of taken) {
      try {
        const released = typeof entry.release === 'function' ? entry.release() : false;
        // The record must not outlive the mutex: only mark released when the release actually succeeded.
        if (released === true) {
          appendJournal(sessionId, { key: entry.key, released: true, repo: entry.repo });
        }
      } catch {
        // The journal still records the repo, so a later Stop or SessionEnd retries it.
      }
    }
    taken.length = 0;
  };

  try {
    process.env.BRAIN_LEGACY_LOCK_DIRS = process.env.BRAIN_LEGACY_LOCK_DIRS || 'trasunto-brain';
    const { acquireSessionWriter, isReadOnlyShellCommand, parseDiskLock, project } = await loadCore(
      'src/brain/coordinator.mjs',
    );

    const ticket = process.env.BRAIN_WRITER_TOKEN || process.env.TRASUNTO_WRITER_TOKEN;
    const targets = new Map();
    for (const op of ops) {
      const cmd = String(op.args?.CommandLine || '');
      if (cmd && isReadOnlyShellCommand(cmd)) continue;
      if (
        cmd &&
        !/[;&|`<>\n]|\$\(|\$\{|\$\[|<\(|>\(/.test(cmd) &&
        /^\s*(?:[^\s;&|]*\/)?(?:brain-coordinator|trasunto-brain|agent-governor\s+brain)\b/i.test(cmd)
      ) {
        // Explicit read-only verb allowlist (fail-closed: mutating verbs like use-executor, recover, resume,
        // commitments open/done/drop, policy updates, index build/reset, and host-state mutations keep the mutex).
        const subMatch = /^\s*(?:[^\s;&|]*\/)?(?:brain-coordinator|trasunto-brain|agent-governor\s+brain)\s+([a-z0-9-]+)(?:\s+([a-z0-9-]+))?/i.exec(cmd);
        const verb = (subMatch?.[1] || '').toLowerCase();
        const subVerb = (subMatch?.[2] || '').toLowerCase();
        const hasSaveOrWriteFlag = /(?:^|\s)--(?:save|set|clear|delete|prune|apply|reset|write|update|open|done|drop)(?:\s|$|=)/i.test(cmd);
        const READONLY_VERBS = new Set(['status', 'capsule', 'models', 'route', 'health', 'context', 'lock-status', 'radar', 'budget', 'deviations']);
        const isReadOnlyPolicy = verb === 'policy' && !hasSaveOrWriteFlag && !/^(?:set|update|write|reset)$/i.test(subVerb);
        const isReadOnlyIndex = verb === 'index' && (subVerb === 'stats' || subVerb === 'search') && !hasSaveOrWriteFlag;
        const isReadOnlyHostState = verb === 'host-state' && (subVerb === 'show' || subVerb === 'alerts') && !hasSaveOrWriteFlag;
        const isReadOnlyVerb = READONLY_VERBS.has(verb) && !hasSaveOrWriteFlag;
        if (isReadOnlyVerb || isReadOnlyPolicy || isReadOnlyIndex || isReadOnlyHostState) {
          continue;
        }
      }
      for (const dir of targetDirsForOp(payload, op)) {
        if (!isGitWorktree(dir)) continue;
        targets.set(dir, op);
      }
    }
    if (targets.size === 0) process.exit(0);

    const callGroup = crypto.randomUUID();
    const hostPid = resolveHostPid();
    const selfStartTime = processStartTime(process.pid);
    for (const dir of targets.keys()) {
      const repo = project(dir);
      if (ticket && /^[a-f0-9-]{32,64}$/.test(ticket) && fs.existsSync(path.join(repo.dir, 'writer.lock', ticket))) {
        continue;
      }
      const ledger = path.join(repo.root, '.dsh', 'dialogue.md');
      if (fs.existsSync(ledger)) {
        const owner = parseDiskLock(fs.readFileSync(ledger, 'utf8'));
        if (owner === null || !ALLOWED_LEDGER_OWNERS.has(owner)) {
          rollback();
          process.stderr.write(
            `[BRAIN COORDINATOR] The project ledger assigns writing to ${owner === null ? 'an ambiguous owner' : owner}. ` +
              'MiniMax Code may not write in this worktree until .dsh/dialogue.md has one valid DISK_LOCK entry ' +
              '(NONE or MINIMAX). Inspect with: agent-governor brain status\n',
          );
          process.exit(2);
        }
      }
      const key = `${safeId(sessionId)}:${toolName}:${crypto.randomUUID()}`;
      // The journal entry is what makes the lock releasable, so a failed write must refuse the call.
      // Record group + holderProcessPid + holderStartTime so Stop never prematurely releases part
      // of a multi-repo acquisition while PreToolUse is still running or finished after Stop began.
      if (!appendJournal(sessionId, { key, group: callGroup, repo: { root: repo.root, dir: repo.dir, gitDir: repo.gitDir }, holderProcessPid: process.pid, holderStartTime: selfStartTime })) {
        rollback();
        denyPreTool(
          'the lock journal could not be written, so a mutex taken now could never be released. ' +
            'This call is refused instead of stranding the worktree. Inspect with: agent-governor brain lock-status',
        );
      }
      taken.push({ repo, key, release: acquireSessionWriter(repo, { owner: OWNER, app: APP, sessionId, stepId: key, ...(hostPid ? { holderPid: hostPid, pidKind: 'host' } : {}) }) });
    }
    if (taken.length > 0 && !appendGroupReady(sessionId, callGroup, Date.now())) {
      rollback();
      denyPreTool(
        'the lock group-ready marker could not be written, so a concurrent Stop could prematurely release this mutex. ' +
          'This call is refused instead of risking split-brain. Inspect with: agent-governor brain lock-status',
      );
    }
  } catch (err) {
    rollback();
    process.stderr.write(
      `[BRAIN COORDINATOR] Writer mutex refused this call: ${err?.message || err}. ` +
        'Inspect with: agent-governor brain lock-status (a stale lock from a dead session needs ' +
        '`agent-governor brain recover <ticket> --writers-stopped` run by the human operator).\n',
    );
    process.exit(2);
  }
  process.exit(0);
}

async function modePostTool(payload) {
  const sessionId = String(payload.session_id || '');
  if (!sessionId) process.exit(0);

  const classified = toCoreToolCalls(payload);
  if (classified.deny) process.exit(0);

  const ops = classified.ops;
  const meta = classified.meta || [];
  const isRunCode = String(payload.tool_name || '').toLowerCase() === 'run_code';
  const code = isRunCode ? String((payload.tool_input && payload.tool_input.code) || '') : '';
  // A payload whose text is the result of several inner calls is aggregated, whatever those calls
  // do: a read-only call beside the audited command still makes the result belong to the program.
  const single = ops.length === 1 && Number(classified.innerCalls ?? 1) === 1;
  let notice = '';
  for (const op of ops) {
    const cmd = op.name === 'run_command' ? String(op.args?.CommandLine || '') : '';
    const isBrainAudit = Boolean(cmd) && /\bbrain\s+(?:audit|council|resume)\b/.test(cmd);
    // A council publishes one result per participant: it is a self-audit only when this brain
    // actually produced a verdict in it.
    const selfAudit = Boolean(cmd) && (isCouncilCommand(cmd)
      ? councilSelfAudit(payload, cmd)
      : (isSelfAuditCommand(cmd) || isSelfAuditOutput(payload, cmd)));
    // A bare audit is decided by the auditor its output names: when the command names no auditor
    // and the output names none either, the effective auditor is unknown and nothing is credited.
    const explicit = /--auditor(?:=|\s+)/i.test(cmd) || /--(?:members|executor|auditors)(?:=|\s+)/i.test(cmd);
    const unidentified = isBrainAudit && !selfAudit && !explicit && !identifiesAuditor(payload);
    let attribution = 'unattributable';
    let reason = selfAudit ? 'self-audit' : (unidentified ? 'unidentified-auditor' : (single ? 'not-a-pass-through' : 'aggregated'));
    if (!selfAudit && !unidentified && single && (!isRunCode || isPassThrough(code, meta))) {
      if (resolveResponseText(payload)) {
        attribution = 'attributable';
        reason = '';
      } else {
        reason = 'no-identifiable-output';
      }
    }
    // A background banner carries no verdict: it is a task reference the tracker must enqueue so the
    // reconciliation can read the result later. Dropping it would lose the audit entirely.
    // A banner is a task reference, and a task reference belongs to one operation: an aggregated payload
    // cannot say which operation produced it, so its text is never delivered as a banner.
    const isBgBanner = single && /^Tool is running as a background task with task id:/m.test(String(resolveResponseText(payload) || ''));
    const withResponse = attribution === 'attributable' || isBgBanner;
    try {
      const target = path.join(resolveGovernorRoot(), 'src', 'hooks', 'brain-coordinator-tracker.mjs');
      const res = spawnSync(process.execPath, [target], {
        input: JSON.stringify(toCorePayload(payload, op, { withResponse, attribution, reason })),
        encoding: 'utf8',
        timeout: TRACKER_TIMEOUT_MS,
        env: process.env,
      });
      const out = String(res.stdout || '').trim();
      if (out) {
        try {
          const msg = String(JSON.parse(out).systemMessage || '');
          if (msg) notice = msg;
        } catch {
          // ignore unparseable tracker output
        }
      }
    } catch {
      // never fail the tool pipeline
    }
  }

  if (notice) {
    process.stderr.write(notice + '\n');
    process.exit(2);
  }
  process.exit(0);
}

function isHolderProcessAlive(entry) {
  if (!Number.isSafeInteger(entry?.holderProcessPid) || entry.holderProcessPid <= 1) return false;
  try {
    process.kill(entry.holderProcessPid, 0);
    // Process with this PID exists: fail closed if lstart cannot be read, or if it still matches.
    const curStart = entry.holderStartTime ? processStartTime(entry.holderProcessPid) : null;
    return !entry.holderStartTime || !curStart || curStart === entry.holderStartTime;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function releaseEverything(payload) {
  const sessionId = String(payload.session_id || '');
  if (!sessionId) process.exit(0);
  // Capture both the start timestamp AND which PreToolUse/prompt holders are alive BEFORE the first
  // await: a hook that was still running when Stop started may exit while the Core is loading and
  // hand control to the tool write, so its locks must survive this Stop.
  const startedAt = Date.now();
  const liveAtStart = new Set();
  for (const e of readJournal(sessionId)) {
    if (isHolderProcessAlive(e)) liveAtStart.add(String(e.key || e.repo.dir));
  }
  try {
    process.env.BRAIN_LEGACY_LOCK_DIRS = process.env.BRAIN_LEGACY_LOCK_DIRS || 'trasunto-brain';
    const { releaseSessionStep } = await loadCore('src/brain/coordinator.mjs');
    // Only the keys this snapshot names may be released: a mutex registered after it belongs to a
    // PreToolUse that is still in flight, and a wholesale release would let a second writer into the
    // worktree. An entry whose mutex does not exist yet stays pending so a later Stop retries it, and
    // a mutex with no readable record is left for agent-governor brain recover instead of guessed.
    const releasedGroups = new Set();
    for (const entry of readJournal(sessionId)) {
      if (liveAtStart.has(String(entry.key || entry.repo.dir)) || isHolderProcessAlive(entry)) {
        continue;
      }
      // Re-read groupReadyAt AFTER confirming holderProcessPid has exited so a groupReady marker
      // written after the initial readJournal snapshot is always observed.
      const readyAt = entry.group ? (readGroupReadyAt(sessionId, entry.group) ?? entry.groupReadyAt) : entry.groupReadyAt;
      if (Number.isFinite(readyAt) && readyAt >= startedAt) continue;
      let released = false;
      try {
        released = releaseSessionStep(entry.repo, OWNER, sessionId, entry.key, { notBefore: startedAt }) === true;
      } catch {
        // A later Stop or SessionEnd must retry this key.
        released = false;
      }
      if (released) {
        appendJournal(sessionId, { key: entry.key, released: true, repo: entry.repo });
        if (entry.group) releasedGroups.add(String(entry.group));
      }
    }
    if (releasedGroups.size > 0) {
      const stillPendingGroups = new Set(readJournal(sessionId).map((e) => e.group).filter(Boolean).map(String));
      for (const grp of releasedGroups) {
        if (!stillPendingGroups.has(grp)) {
          try { fs.unlinkSync(groupReadyFile(sessionId, grp)); } catch {}
        }
      }
    }
  } catch {
    // non-fatal
  }
  process.exit(0);
}

// ---------------------------------------------------------------------- main

const mode = String(process.argv[2] || '').trim().toLowerCase();
const event = readEvent();

try {
  if (mode === 'pretool') {
    const invalid = invalidPreToolEvent(event);
    if (invalid) denyPreTool(invalid);
    await modePreTool(event.payload);
  }
  const payload = event.ok ? event.payload : {};
  if (mode === 'probe') modeProbe(payload, event.ok ? '' : event.raw);
  else if (mode === 'context') await modeContext();
  else if (mode === 'prompt') await modePrompt(payload);
  else if (mode === 'posttool') await modePostTool(payload);
  else if (mode === 'stop' || mode === 'end') await releaseEverything(payload);
  else process.exit(0);
} catch (err) {
  if (mode === 'pretool') {
    denyPreTool(
      'the adapter failed while gating this call (' + (err?.message || err) + '), so it was refused instead of authorised. ' +
        'Inspect with: agent-governor brain lock-status',
    );
  }
  // Every other mode must never break the Agent pipeline on an adapter bug.
  process.exit(0);
}
