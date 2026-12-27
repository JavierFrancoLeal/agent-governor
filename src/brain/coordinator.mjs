import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trimEnd();
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

// Short-lived control spin-lock to serialize writer.lock ticket+ref transitions atomically.
function withControlLock(dir, fn) {
  const ctl = join(dir, 'writer.lock.ctl');
  const pidFile = join(ctl, 'pid');
  const deadline = Date.now() + 2000;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(ctl, { mode: 0o700 });
      try { writeFileSync(pidFile, String(process.pid), { mode: 0o600, flag: 'wx' }); } catch {}
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(ctl).mtimeMs > 5000) {
          let alive = false;
          try {
            const holderPid = Number(readFileSync(pidFile, 'utf8').trim());
            if (holderPid > 0) {
              process.kill(holderPid, 0);
              alive = true;
            }
          } catch {}
          if (!alive) {
            try { unlinkSync(pidFile); } catch {}
            rmdirSync(ctl);
            continue;
          }
        }
      } catch {}
      sleepSync(8);
    }
  }
  if (!acquired) throw Error('Timed out waiting for writer lock control mutex');
  try {
    return fn();
  } finally {
    try { unlinkSync(pidFile); } catch {}
    try { rmdirSync(ctl); } catch {}
  }
}

export function project(cwd) {
  if (cwd && typeof cwd === 'object' && cwd.root && cwd.dir && cwd.gitDir) {
    mkdirSync(cwd.dir, { recursive: true, mode: 0o700 });
    return cwd;
  }
  const lines = git(cwd, 'rev-parse', '--show-toplevel', '--absolute-git-dir').split(/\r?\n/).filter(Boolean);
  const root = realpathSync(lines[0]);
  const gitDir = lines[1];
  const dir = join(gitDir, 'brain-coordinator');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { root, dir, gitDir };
}

function assertNoLegacyWriterLock(gitDir) {
  const raw = String(process.env.BRAIN_LEGACY_LOCK_DIRS || '').trim();
  if (!raw) return;
  for (const sub of raw.split(':').map(s => s.trim()).filter(Boolean)) {
    if (sub.includes('..') || sub.includes('/') || sub.includes('\\')) continue;
    const legacyLock = join(gitDir, sub, 'writer.lock');
    if (existsSync(legacyLock)) {
      throw Error('Another writer holds legacy lock ' + legacyLock);
    }
  }
}

export function parseDiskLock(text) {
  if (typeof text !== 'string') return null;
  const statuses = [...text.matchAll(/^##[ \t]+Status[ \t]*\r?$\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/gmi)];
  if (statuses.length > 1) return null;
  if (statuses.length === 1) {
    const owners = [...statuses[0][1].matchAll(/^-\s*DISK_LOCK:[ \t]*(\S+)[ \t]*\r?$/gm)];
    return owners.length === 1 ? owners[0][1] : null;
  }
  // Legacy pipe-delimited dialogue.md format: inspect ONLY the last `#N | ...` turn line (strict single DISK_LOCK field)
  const turnLines = [...text.matchAll(/^#\d+[ \t]*\|[^\r\n]*/gm)];
  if (turnLines.length === 0) return null;
  const lastLine = turnLines[turnLines.length - 1][0];
  const lockSegments = lastLine.split('|').map(s => s.trim()).filter(s => /\bDISK_LOCK:/i.test(s));
  if (lockSegments.length !== 1) return null;
  const exact = /^DISK_LOCK:[ \t]*(\S+)[ \t]*$/.exec(lockSegments[0]);
  return exact ? exact[1] : null;
}

export function sessionTokenFor(owner, sessionId) {
  return createHash('sha256').update(JSON.stringify(['session', String(owner), String(sessionId)])).digest('hex');
}

function refFileFor(refKey) {
  return 'ref-' + createHash('sha256').update(String(refKey ?? 'turn')).digest('hex').slice(0, 24);
}

function nextWriterEpoch(dir) {
  const epochFile = join(dir, 'writer.epoch');
  let cur = 0;
  if (existsSync(epochFile)) {
    const parsed = Number(readFileSync(epochFile, 'utf8').trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) cur = parsed;
  }
  const next = cur + 1;
  const tmp = `${epochFile}.${randomUUID()}`;
  writeFileSync(tmp, String(next) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, epochFile);
  return next;
}

// Never reclaim a lock on PID alone: the delegated child may outlive the desktop.
export function acquireWriter(cwd, owner, token = randomUUID(), meta = {}) {
  const { dir, gitDir } = project(cwd);
  const path = join(dir, 'writer.lock');
  if (!/^[a-f0-9-]{32,64}$/.test(token)) throw Error('Invalid lock token');
  return withControlLock(dir, () => {
    assertNoLegacyWriterLock(gitDir);
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') throw Error('Another writer holds ' + path);
      throw error;
    }
    let writerEpoch = 0;
    try {
      writerEpoch = nextWriterEpoch(dir);
      const record = { ...meta, owner, pid: process.pid, writerEpoch, createdAt: new Date().toISOString() };
      writeFileSync(join(path, token), JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      try { rmdirSync(path); } catch {}
      throw error;
    }
    return Object.assign(() => releaseWriter(cwd, token), { token, writerEpoch });
  });
}

export function releaseWriter(cwd, token) {
  if (!/^[a-f0-9-]{32,64}$/.test(token)) throw Error('Invalid lock token');
  const { dir } = project(cwd);
  const path = join(dir, 'writer.lock');
  return withControlLock(dir, () => {
    try {
      unlinkSync(join(path, token));
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    try {
      for (const name of readdirSync(path)) {
        if (name.startsWith('ref-')) {
          try { unlinkSync(join(path, name)); } catch {}
        }
      }
      rmdirSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return true;
  });
}

// Reentrant per-(owner, sessionId) writer lock serialized via control mutex:
// supports parallel tool calls within the same root session while strictly denying any other session or app.
export function acquireSessionWriter(cwd, { owner, app = 'unknown', sessionId, stepId = 'turn' }) {
  if (!owner || !sessionId) throw Error('Missing owner or sessionId for session writer lock');
  const { dir, gitDir } = project(cwd);
  const lockPath = join(dir, 'writer.lock');
  const token = sessionTokenFor(owner, sessionId);
  const ticketPath = join(lockPath, token);
  const refPath = join(lockPath, refFileFor(stepId));

  return withControlLock(dir, () => {
    assertNoLegacyWriterLock(gitDir);
    if (!existsSync(lockPath)) {
      mkdirSync(lockPath, { mode: 0o700 });
      let writerEpoch = 0;
      try {
        writerEpoch = nextWriterEpoch(dir);
        const record = {
          owner,
          app,
          sessionId,
          pid: process.pid,
          writerEpoch,
          createdAt: new Date().toISOString(),
        };
        writeFileSync(ticketPath, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
        writeFileSync(refPath, JSON.stringify({ stepId: String(stepId), pid: process.pid, at: Date.now() }), {
          mode: 0o600,
          flag: 'w',
        });
      } catch (error) {
        try { unlinkSync(refPath); } catch {}
        try { unlinkSync(ticketPath); } catch {}
        try { rmdirSync(lockPath); } catch {}
        throw error;
      }
      return Object.assign(() => releaseSessionStep(cwd, owner, sessionId, stepId), { token, writerEpoch, reentrant: false });
    }

    if (!existsSync(ticketPath)) throw Error('Another writer holds ' + lockPath);
    const parsed = JSON.parse(readFileSync(ticketPath, 'utf8'));
    if (parsed.owner !== owner || parsed.sessionId !== sessionId) {
      throw Error('Another writer holds ' + lockPath);
    }
    writeFileSync(refPath, JSON.stringify({ stepId: String(stepId), pid: process.pid, at: Date.now() }), {
      mode: 0o600,
      flag: 'w',
    });
    return Object.assign(() => releaseSessionStep(cwd, owner, sessionId, stepId), {
      token,
      writerEpoch: Number.isSafeInteger(parsed.writerEpoch) ? parsed.writerEpoch : 0,
      reentrant: true,
    });
  });
}

export function releaseSessionStep(cwd, owner, sessionId, stepId = 'turn', options = {}) {
  if (!owner || !sessionId) return false;
  const { dir } = project(cwd);
  const lockPath = join(dir, 'writer.lock');
  const token = sessionTokenFor(owner, sessionId);
  const ticketPath = join(lockPath, token);

  return withControlLock(dir, () => {
    if (!existsSync(ticketPath)) return false;
    const refPath = join(lockPath, refFileFor(stepId));
    // A step whose own reference does not exist was never acquired: its hook may still be in flight,
    // so nothing was released for it and the caller must not record it as released.
    if (!existsSync(refPath)) return false;
    // A reference created after the caller started belongs to a hook that is still in flight: it must
    // survive, or a second writer could enter the worktree while the tool call runs.
    const notBefore = Number(options?.notBefore || 0);
    if (notBefore > 0) {
      try {
        // A reference created in the same millisecond the release started is still in flight: the
        // filesystem keeps sub-millisecond precision that Date.now() truncates.
        if (statSync(refPath).mtimeMs >= notBefore) return false;
      } catch {
        return false;
      }
    }
    try {
      unlinkSync(refPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const remainingRefs = readdirSync(lockPath).filter(f => f.startsWith('ref-'));
    if (remainingRefs.length > 0) return true;
    try { unlinkSync(ticketPath); } catch {}
    try { rmdirSync(lockPath); } catch {}
    return true;
  });
}

export function releaseSessionAll(cwd, owner, sessionId) {
  if (!owner || !sessionId) return false;
  const { dir } = project(cwd);
  const lockPath = join(dir, 'writer.lock');
  const token = sessionTokenFor(owner, sessionId);
  const ticketPath = join(lockPath, token);

  return withControlLock(dir, () => {
    if (!existsSync(ticketPath)) return false;
    try {
      for (const name of readdirSync(lockPath)) {
        if (name.startsWith('ref-')) {
          try { unlinkSync(join(lockPath, name)); } catch {}
        }
      }
      unlinkSync(ticketPath);
      rmdirSync(lockPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return true;
  });
}

// Strip single-quoted POSIX literals (which never perform shell redirection or expansion)
// while tracking double-quoted contexts so apostrophes inside "..." never mask active shell syntax.
function stripSingleQuotedLiterals(cmd) {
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
        out += ch + cmd[i + 1];
        i += 1;
      } else if (ch === '"') {
        quote = null;
        out += ch;
      } else {
        // Keep double-quoted characters intact so active shell syntax (`$(...)`, backticks) is never hidden.
        out += ch;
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
  return quote !== null ? null : out;
}

// Strict single-invocation read-only shell classifier (fail-closed to mutating on any doubt).
export function isReadOnlyShellCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return false;
  // Disallow multiline commands outright (fail-closed).
  if (/[\n\r]/.test(s)) return false;
  const unquoted = stripSingleQuotedLiterals(s);
  if (unquoted === null) return false;
  // Allow a single leading `cd <dir> && ` ONLY for anchored read-only auditor CLIs (no pipes, redirects, subshells, or extra chaining).
  const cdLeadRe = /^cd\s+(?:"[^"`$\\;\n\r|&><]+"|'[^'\n\r]+'|[^\s;&|><`$'"]+)\s*&&\s*/;
  const cdMatch = cdLeadRe.exec(s);
  const effectiveCmd = cdMatch ? s.slice(cdMatch[0].length).trim() : s;
  const effectiveUnquoted = stripSingleQuotedLiterals(effectiveCmd);
  if (effectiveUnquoted === null) return false;
  if (/[><;|&`]|\$\(/.test(effectiveUnquoted)) return false;

  // Single-pass quote-aware masker (handles mixed quotes & apostrophes inside double quotes).
  const maskAllQuoted = (str) => {
    let out = '';
    let quote = null;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (quote === "'") {
        if (ch === "'") { quote = null; out += ch; }
      } else if (quote === '"') {
        if (ch === '\\' && i + 1 < str.length) { i += 1; }
        else if (ch === '"') { quote = null; out += ch; }
      } else if (ch === '\\' && i + 1 < str.length) {
        out += ch + str[i + 1];
        i += 1;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
      } else {
        out += ch;
      }
    }
    return quote !== null ? '' : out;
  };
  const effectiveFlagsOnly = maskAllQuoted(effectiveCmd);

  // Anchored read-only cross-family auditor invocations (safe with or without a single leading `cd <dir> &&`).
  const isVibeReadOnly =
    /^(?:\/[^\s]+\/)?vibe\b/.test(effectiveFlagsOnly) &&
    /--enabled-tools\s+read_file(?:\s|$)/.test(effectiveFlagsOnly) &&
    !/--enabled-tools\s+(?!read_file(?:\s|$))/.test(effectiveFlagsOnly) &&
    /--approval-policy\s+ask(?:\s|$)/.test(effectiveFlagsOnly) &&
    !/--approval-policy\s+(?!ask(?:\s|$))/.test(effectiveFlagsOnly) &&
    !/(?:^|\s|['"])(?:-o|--output-file|--output-dir|--worktree|--add-dir|--write|--save|--ledger|-i\b|--in-place)\b/.test(effectiveCmd);
  if (isVibeReadOnly) return true;

  if (
    !/(?:^|\s|['"])(?:-o|--output|--output-file|--write|--save|--ledger|-i\b|--in-place|--pre\b|--pre-glob\b)\b/.test(effectiveCmd)
  ) {
    if (/^(?:\/[^\s]+\/)?codex\s+(?:review\b|exec\b.*(?:-s|--sandbox)\s+read-only\b)/.test(effectiveCmd)) return true;
    if (/^(?:\/[^\s]+\/)?dsh\b.*--permission-mode\s+read-only\b/.test(effectiveCmd)) return true;
    // Strictly allow-list read-only brain subcommands (end-anchored on state/policy queries so policy init/quorum/set-role and health reset are NEVER classified read-only).
    if (/^(?:\/[^\s]+\/)?(?:agent-governor\s+brain|brain-coordinator)\s+(?:(?:audit|council)(?:\s|$)|(?:status|context|lock-status|health|models(?:\s+--json)?|policy(?:\s+show)?)$)/.test(effectiveCmd)) {
      return true;
    }
  }

  // Disallow unquoted redirections, subshells, pipes, backgrounding (&), or chaining for all other commands.
  if (/[><;|&`]|\$\(/.test(unquoted)) return false;

  // Reject output-writing or external-preprocessor flags on any command (quoted or unquoted, F-02).
  if (/(?:^|\s|['"])(?:-o|--output|--output-file|--write|-i\b|--in-place|--pre\b|--pre-glob\b)\b/.test(s)) return false;

  // Safe git read-only subcommands (no branch creation, no tag creation, no -c hooks).
  const gitBase = '^(?:\\/[^\\s]+\\/)?git(?:\\s+(?:-C\\s+\\S+|--no-pager|-P|--literal-pathspecs))*\\s+';
  if (new RegExp(`${gitBase}(?:status|diff|log|show|rev-parse|ls-files)(?:\\s|$)`).test(s)) return true;
  if (new RegExp(`${gitBase}remote\\s+-v$`).test(s)) return true;
  if (new RegExp(`${gitBase}branch(?:\\s+(?:-a|-r|-v|-vv|--list|--show-current))*$`).test(s)) return true;
  if (new RegExp(`${gitBase}tag\\s+(?:-l|--list)$`).test(s)) return true;

  // Pure read-only inspection utilities (no -exec, no -delete).
  if (/^(?:\/[^\s]+\/)?(?:ls|pwd|which|whoami|uname|cat|head|tail|wc|stat|file|realpath|readlink|rg|grep)(?:\s|$)/.test(s)) {
    return true;
  }

  return false;
}

export function saveCheckpoint(cwd, value, filename = 'handoff.json') {
  const { dir } = project(cwd);
  const path = join(dir, filename);
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

export function handoff(cwd) {
  const { root, dir } = project(cwd);
  const checkpoint = join(dir, 'handoff.json');
  const ledger = join(root, '.dsh', 'dialogue.md');
  const nativePath = join(dir, 'antigravity.json');
  const native = existsSync(nativePath) ? JSON.parse(readFileSync(nativePath, 'utf8')) : null;
  if (!native && !existsSync(checkpoint) && !existsSync(ledger)) {
    throw Error('No project checkpoint or dialogue.md for this worktree');
  }
  return {
    root,
    native,
    checkpoint: existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, 'utf8')) : null,
    dialogue: existsSync(ledger) ? readFileSync(ledger, 'utf8') : null,
    head: git(root, 'rev-parse', 'HEAD'),
    revision: revision(root),
    changes: git(root, 'status', '--short', '--untracked-files=all'),
    auditor: 'codex',
  };
}

export function acceptHandoff(context, targetOwner = 'DEEPSEEK') {
  if (!context.dialogue) return false;
  const owner = parseDiskLock(context.dialogue);
  if ([targetOwner, 'NONE'].includes(owner)) return false;
  if (owner !== 'GEMINI' || !(context.native || context.checkpoint?.source === 'antigravity')) {
    throw Error('Project ledger has not released its writer: ' + owner);
  }
  const path = join(context.root, '.dsh', 'dialogue.md');
  const status = /^##[ \t]+Status[ \t]*\r?$\n[\s\S]*?(?=^##[ \t]|(?![\s\S]))/mi;
  if (!status.test(context.dialogue)) throw Error('Missing project Status block');
  const updated = context.dialogue.replace(status, block =>
    block
      .replace(/^(-[ \t]+DISK_LOCK:[ \t]*)GEMINI\b/m, `$1${targetOwner}`)
      .replace(/^(-[ \t]+NEXT:[ \t]*)\S+/m, `$1${targetOwner}`),
  );
  if (parseDiskLock(updated) !== targetOwner || readFileSync(path, 'utf8') !== context.dialogue) {
    throw Error('Ledger changed during handoff');
  }
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, updated, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
  context.dialogue = updated;
  return true;
}

export function transferLedgerOwner(context, fromOwner, toOwner) {
  if (!context?.dialogue || !fromOwner || !toOwner || fromOwner === toOwner) return false;
  const path = join(context.root, '.dsh', 'dialogue.md');
  if (!existsSync(path) || readFileSync(path, 'utf8') !== context.dialogue) return false;
  const statusRe = /^##[ \t]+Status[ \t]*\r?$\n[\s\S]*?(?=^##[ \t]|(?![\s\S]))/mi;
  let updated = null;
  if (statusRe.test(context.dialogue)) {
    updated = context.dialogue.replace(statusRe, block =>
      block
        .replace(new RegExp(`^(-[ \\t]+DISK_LOCK:[ \\t]*)${fromOwner}\\b`, 'm'), `$1${toOwner}`)
        .replace(new RegExp(`^(-[ \\t]+NEXT:[ \\t]*)${fromOwner}\\b`, 'm'), `$1${toOwner}`),
    );
  } else {
    const turnLines = [...context.dialogue.matchAll(/^#\d+[ \t]*\|[^\r\n]*/gm)];
    if (turnLines.length === 0) return false;
    const last = turnLines[turnLines.length - 1];
    const replacedLast = last[0]
      .replace(new RegExp(`(\\bDISK_LOCK:[ \\t]*)${fromOwner}\\b`), `$1${toOwner}`)
      .replace(new RegExp(`(\\bNEXT:[ \\t]*)${fromOwner}\\b`), `$1${toOwner}`);
    updated = context.dialogue.slice(0, last.index) + replacedLast + context.dialogue.slice(last.index + last[0].length);
  }
  if (!updated || parseDiskLock(updated) !== toOwner) return false;
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, updated, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
  context.dialogue = updated;
  return true;
}

export function revision(cwd) {
  const hash = createHash('sha256');
  const add = value => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    hash.update(String(data.length) + ':');
    hash.update(data);
  };
  const query = (...args) => execFileSync('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 });
  add(query('rev-parse', 'HEAD'));
  for (const args of [['diff', '--cached'], ['diff']]) {
    add(query(...args, '--binary', '--no-ext-diff', '--no-textconv'));
  }
  const paths = query('ls-files', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean);
  for (const name of paths) {
    const path = join(cwd, name);
    const stat = lstatSync(path);
    add(name);
    add(String(stat.mode));
    if (stat.isSymbolicLink()) {
      add(readlinkSync(path));
      continue;
    }
    if (!stat.isFile()) throw Error('Cannot verify untracked entry: ' + name);
    const content = createHash('sha256');
    const buffer = Buffer.allocUnsafe(65536);
    const fd = openSync(path, 'r');
    try {
      let n;
      while ((n = readSync(fd, buffer)) > 0) content.update(buffer.subarray(0, n));
    } finally {
      closeSync(fd);
    }
    add(content.digest());
  }
  return hash.digest('hex');
}

export function lockStatus(cwd) {
  const { dir: baseDir } = project(cwd);
  return withControlLock(baseDir, () => {
    const dir = join(baseDir, 'writer.lock');
    if (!existsSync(dir)) return null;
    const entries = readdirSync(dir);
    const tickets = entries.filter(f => !f.startsWith('ref-'));
    const refs = entries.filter(f => f.startsWith('ref-'));
    if (tickets.length !== 1) throw Error('Incomplete writer record; inspect ' + dir);
    const token = tickets[0];
    return { ...JSON.parse(readFileSync(join(dir, token), 'utf8')), token, activeRefs: refs.length };
  });
}

export function finishHandoff(context, targetOwner = 'DEEPSEEK') {
  const path = join(context.root, '.dsh', 'dialogue.md');
  if (!existsSync(path) || readFileSync(path, 'utf8') !== context.dialogue) return;
  const updated = context.dialogue.replace(
    /^##[ \t]+Status[ \t]*\r?$\n[\s\S]*?(?=^##[ \t]|(?![\s\S]))/mi,
    block =>
      block
        .replace(new RegExp(`^(-[ \\t]+DISK_LOCK:[ \\t]*)${targetOwner}\\b`, 'm'), '$1NONE')
        .replace(new RegExp(`^(-[ \\t]+NEXT:[ \\t]*)${targetOwner}\\b`, 'm'), '$1HUMANO'),
  );
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, updated, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
