import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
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
import { dirname, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

// Short-lived control spin-lock to serialize writer.lock ticket+ref transitions atomically.
// Uses POSIX linkSync(tmpWithPid, ctl) so the lock and its owner PID are published in a single
// atomic syscall (zero window between lock creation and PID publication).
function withControlLock(dir, fn) {
  const ctl = join(dir, 'writer.lock.ctl');
  const deadline = Date.now() + 2000;
  let acquired = false;
  const tmp = `${ctl}.tmp-${randomUUID()}`;
  writeFileSync(tmp, String(process.pid), { mode: 0o600, flag: 'wx' });
  try {
    while (Date.now() < deadline) {
      try {
        linkSync(tmp, ctl);
        acquired = true;
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          const st = lstatSync(ctl);
          if (Date.now() - st.mtimeMs > 5000) {
            // Serialize stale ctl reaping via atomic linkSync(tmp, reapLock).
            // Never auto-unlink reapLock from another process: that would create a second-order
            // TOCTOU race. Only the reapLock owner unlinks it in finally (fail-closed on SIGKILL).
            const reapLock = `${ctl}.reap`;
            let gotReap = false;
            try {
              linkSync(tmp, reapLock);
              gotReap = true;
            } catch {}
            if (gotReap) {
              try {
                const curSt = lstatSync(ctl);
                // Legacy directory-based writer.lock.ctl is left fail-closed here (never renamed
                // automatically, avoiding races with pre-upgrade holders); operator recovery via
                // brain recover --writers-stopped cleans abandoned control locks explicitly.
                if (Date.now() - curSt.mtimeMs > 5000 && curSt.isFile()) {
                  let rawPid = null;
                  try {
                    rawPid = readFileSync(ctl, 'utf8').trim();
                  } catch (err) {
                    if (err?.code === 'ENOENT') continue;
                    continue;
                  }
                  const holderPid = Number(rawPid);
                  if (!Number.isSafeInteger(holderPid) || holderPid < 1 || isPidDead(holderPid)) {
                    // Re-verify inode matches curSt so we never unlink a newly acquired ctl.
                    try {
                      if (lstatSync(ctl).ino === curSt.ino) unlinkSync(ctl);
                    } catch {}
                    continue;
                  }
                }
              } finally {
                try { unlinkSync(reapLock); } catch {}
              }
            }
          }
        } catch {}
        sleepSync(8);
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
  if (!acquired) throw Error('Timed out waiting for writer lock control mutex');
  try {
    return fn();
  } finally {
    try { unlinkSync(ctl); } catch {}
  }
}

// Operator-only escape hatch invoked by `brain recover <token> --writers-stopped` (or
// `brain recover --control-lock --writers-stopped` when no writer ticket exists) to unwedge an
// abandoned control reap lock or control lock left behind by a SIGKILLed process.
// When expectedToken is provided, validates writer.lock/<token> and dead ticket PID BEFORE
// touching any control lock file. Always checks age (>10s) and inode stability before unlinking.
export function recoverControlLock(cwd, expectedToken, { allowNoTicket = false } = {}) {
  const { dir } = project(cwd);
  if (!allowNoTicket) {
    if (!expectedToken || typeof expectedToken !== 'string' || /[/\\]/.test(expectedToken) || expectedToken === '.' || expectedToken === '..') {
      return false;
    }
    const ticketPath = join(dir, 'writer.lock', expectedToken);
    try {
      const tst = lstatSync(ticketPath);
      if (!tst.isFile()) return false;
      const ticket = JSON.parse(readFileSync(ticketPath, 'utf8'));
      if (!isPidDead(ticket?.pid)) return false;
    } catch {
      return false;
    }
  }
  const ctl = join(dir, 'writer.lock.ctl');
  const reapLock = `${ctl}.reap`;
  let removed = 0;
  try {
    const rst = lstatSync(reapLock);
    if (rst.isFile() && Date.now() - rst.mtimeMs > 10000) {
      const rpid = Number(readFileSync(reapLock, 'utf8').trim());
      if ((!Number.isSafeInteger(rpid) || rpid < 1 || isPidDead(rpid)) && lstatSync(reapLock).ino === rst.ino) {
        unlinkSync(reapLock);
        removed += 1;
      }
    }
  } catch {}
  let hadFileCtl = false;
  try {
    const cst = lstatSync(ctl);
    if (cst.isDirectory() && Date.now() - cst.mtimeMs > 10000) {
      let holderPid = NaN;
      try { holderPid = Number(readFileSync(join(ctl, 'pid'), 'utf8').trim()); } catch {}
      if (!Number.isSafeInteger(holderPid) || holderPid < 1 || isPidDead(holderPid)) {
        try { unlinkSync(join(ctl, 'pid')); } catch {}
        try { rmdirSync(ctl); removed += 1; } catch {}
      }
    } else if (cst.isFile() && Date.now() - cst.mtimeMs > 10000) {
      let holderPid = NaN;
      try { holderPid = Number(readFileSync(ctl, 'utf8').trim()); } catch {}
      if (!Number.isSafeInteger(holderPid) || holderPid < 1 || isPidDead(holderPid)) {
        hadFileCtl = true;
      }
    }
  } catch {}
  if (hadFileCtl) {
    // Drive serialized stale file-based writer.lock.ctl reaping through withControlLock so any
    // caller of recoverControlLock clears abandoned file-based control locks safely without TOCTOU.
    try { withControlLock(dir, () => {}); } catch {}
    if (!existsSync(ctl)) removed += 1;
  }
  return removed > 0;
}

export function project(cwd, { allowNonGit = false } = {}) {
  if (cwd && typeof cwd === 'object' && cwd.root && cwd.dir && (cwd.gitDir || cwd.isGit === false)) {
    mkdirSync(cwd.dir, { recursive: true, mode: 0o700 });
    return cwd;
  }
  try {
    const lines = git(cwd, 'rev-parse', '--show-toplevel', '--absolute-git-dir').split(/\r?\n/).filter(Boolean);
    const root = realpathSync(lines[0]);
    const gitDir = lines[1];
    const dir = join(gitDir, 'brain-coordinator');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let unbornHead = false;
    if (allowNonGit) {
      try {
        git(root, 'rev-parse', '--verify', 'HEAD');
      } catch {
        unbornHead = true;
      }
    }
    return { root, dir, gitDir, isGit: !unbornHead, ...(unbornHead ? { unbornHead: true } : {}) };
  } catch (err) {
    if (!allowNonGit) throw err;
    const root = realpathSync(cwd);
    const key = createHash('sha256').update(root).digest('hex').slice(0, 16);
    const dir = join(process.env.AGENT_GOVERNOR_HOME || join(homedir(), '.agent-governor'), 'nongit', key);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { root, dir, gitDir: null, isGit: false };
  }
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

const DEFAULT_STALE_LOCK_GRACE_MS = 10 * 60 * 1000;

function staleLockGraceMs() {
  const raw = Number(process.env.BRAIN_LOCK_STALE_GRACE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALE_LOCK_GRACE_MS;
}

function isPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

// Deterministic stale-lock auto-reclaim (called strictly inside withControlLock):
// Preserves I4 (a delegated child command may outlive a dead host):
//   - Auto-reclaims ONLY when refs.length === 0 (zero in-flight authorized tool calls),
//     ticket.pidKind === 'host', ticket.pid is verifiably dead (ESRCH), and idle >= grace window.
//   - Never auto-reclaims any lock with active step refs (refs.length > 0), legacy locks,
//     live PIDs, symlinks, corrupt JSON, unknown entries, or if lock-reclaims.jsonl append fails
//     (in which case the atomic rename is rolled back).
function tryAutoReclaimStaleLock(dir, lockPath, reclaimedBy) {
  if (process.env.BRAIN_LOCK_AUTO_RECLAIM === '0') return false;
  try {
    if (!lstatSync(lockPath).isDirectory()) return false;
    const names = readdirSync(lockPath);
    const tickets = [];
    const refs = [];
    for (const name of names) {
      if (name.startsWith('ref-')) refs.push(name);
      else if (/^[a-f0-9-]{32,64}$/.test(name)) tickets.push(name);
      else return false;
    }
    if (tickets.length !== 1) return false;
    // I4: active step refs represent authorized tool calls whose delegated child processes may
    // outlive a dead host; never auto-reclaim a lock while any step ref exists.
    if (refs.length > 0) return false;

    const ticketName = tickets[0];
    const ticketPath = join(lockPath, ticketName);
    const ticketStat = lstatSync(ticketPath);
    if (!ticketStat.isFile()) return false;
    const ticket = JSON.parse(readFileSync(ticketPath, 'utf8'));
    const hostPid = Number.isSafeInteger(ticket?.hostPid) && ticket.hostPid > 1 ? ticket.hostPid : ticket?.pid;
    if (!ticket || typeof ticket !== 'object' || ticket.pidKind !== 'host' || !isPidDead(hostPid)) return false;

    let latestActivityMs = ticketStat.mtimeMs;
    const createdMs = Date.parse(ticket.createdAt);
    if (Number.isFinite(createdMs) && createdMs > latestActivityMs) {
      latestActivityMs = createdMs;
    }

    const now = Date.now();
    const graceMs = staleLockGraceMs();
    if (!Number.isFinite(latestActivityMs) || now - latestActivityMs < graceMs) return false;

    // Atomically move writer.lock aside FIRST so a partial cleanup can never wedge
    // writer.lock. If appendFileSync throws, roll back the rename and fail closed.
    const retiredPath = join(dir, `writer.lock.reclaimed-${randomUUID()}`);
    renameSync(lockPath, retiredPath);

    const entry = {
      at: new Date(now).toISOString(),
      reclaimedToken: ticketName,
      deadOwner: ticket.owner ?? null,
      deadSessionId: ticket.sessionId ?? null,
      deadPid: hostPid,
      refCount: 0,
      idleMs: now - latestActivityMs,
      graceMs,
      reclaimedBy,
    };
    try {
      appendFileSync(join(dir, 'lock-reclaims.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch {
      try { renameSync(retiredPath, lockPath); } catch {}
      return false;
    }

    try {
      try { unlinkSync(join(retiredPath, ticketName)); } catch {}
      try { rmdirSync(retiredPath); } catch {}
    } catch {}
    return true;
  } catch {
    return false;
  }
}

function writeFileAtomic(filePath, content) {
  // Stage temp file in parent coordDir (same filesystem, outside writer.lock) so a SIGKILL
  // before renameSync can never leave a phantom ref-* entry inside writer.lock.
  const tmp = join(dirname(dirname(filePath)), `.ref-tmp-${randomUUID()}`);
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

// Never reclaim a lock on PID alone: the delegated child may outlive the desktop.
// Only auto-reclaims if refs.length === 0, pidKind === 'host', hostPid is verifiably
// dead (ESRCH), and idle beyond the grace window.
export function acquireWriter(cwd, owner, token = randomUUID(), meta = {}) {
  const { dir, gitDir } = project(cwd);
  const path = join(dir, 'writer.lock');
  if (!/^[a-f0-9-]{32,64}$/.test(token)) throw Error('Invalid lock token');
  return withControlLock(dir, () => {
    assertNoLegacyWriterLock(gitDir);
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') {
        if (tryAutoReclaimStaleLock(dir, path, { owner, pid: process.pid })) {
          mkdirSync(path, { mode: 0o700 });
        } else {
          throw Error('Another writer holds ' + path);
        }
      } else {
        throw error;
      }
    }
    let writerEpoch = 0;
    try {
      writerEpoch = nextWriterEpoch(dir);
      const record = { ...meta, owner, pid: process.pid, pidKind: 'process', writerEpoch, createdAt: new Date().toISOString() };
      writeFileSync(join(path, token), JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      try { rmdirSync(path); } catch {}
      throw error;
    }
    let released = false;
    return Object.assign(
      () => {
        if (released) return false;
        const ok = releaseWriter(cwd, token, { expectedEpoch: writerEpoch });
        released = true;
        return ok;
      },
      { token, writerEpoch },
    );
  });
}

export function releaseWriter(cwd, token, options = {}) {
  if (!/^[a-f0-9-]{32,64}$/.test(token)) throw Error('Invalid lock token');
  const { dir } = project(cwd);
  const path = join(dir, 'writer.lock');
  return withControlLock(dir, () => {
    const ticketPath = join(path, token);
    if (!existsSync(ticketPath)) return false;
    let ticket = null;
    try {
      ticket = JSON.parse(readFileSync(ticketPath, 'utf8'));
    } catch {
      return false;
    }
    const hasExpectedEpoch = options && Object.prototype.hasOwnProperty.call(options, 'expectedEpoch');
    const ticketEpoch = Number.isSafeInteger(ticket?.writerEpoch) && ticket.writerEpoch > 0 ? ticket.writerEpoch : 0;
    // Any ticket carrying a positive writerEpoch requires matching expectedEpoch (or explicit force)
    // so a stale deterministic session token cannot release a subsequent acquisition.
    if (ticketEpoch > 0 && !hasExpectedEpoch && options?.force !== true) return false;
    if (hasExpectedEpoch) {
      const expectedEpoch = Number(options.expectedEpoch);
      if (ticketEpoch !== expectedEpoch) return false;
    }
    // Refuse cross-process release unless explicitly authorized by operator dead-PID recovery
    // (brain recover --writers-stopped) or force: true, preventing another session from releasing
    // an active lock via lockStatus().token + expectedEpoch even when a hook child PID has exited.
    if (ticket?.pid !== process.pid && options?.force !== true && options?.requireDeadTicketPid !== true) {
      return false;
    }
    if (options?.requireDeadTicketPid === true) {
      if (!Number.isSafeInteger(ticket?.pid) || ticket.pid <= 1) return false;
      try {
        process.kill(ticket.pid, 0);
        return false;
      } catch (err) {
        if (err?.code !== 'ESRCH') return false;
      }
    }
    if (
      Object.hasOwn(options || {}, 'expectedNodeId') &&
      (typeof options.expectedNodeId !== 'string' || !options.expectedNodeId.trim() || ticket?.nodeId !== options.expectedNodeId)
    ) {
      return false;
    }
    if (options?.requireProcessLock === true && ticket?.pidKind !== 'process') {
      return false;
    }
    if (options?.requireNoActiveRefs === true && existsSync(path)) {
      for (const name of readdirSync(path)) {
        if (name.startsWith('ref-')) return false;
      }
    }
    const notAfter = Number(options?.notAfter || 0);
    if ((notAfter > 0 || options?.requireDeadTicketPid === true) && existsSync(path)) {
      for (const name of readdirSync(path)) {
        if (!name.startsWith('ref-')) continue;
        const rp = join(path, name);
        if (notAfter > 0) {
          try {
            const st = statSync(rp);
            if (Math.max(st.mtimeMs, st.ctimeMs) >= notAfter) return false;
          } catch {}
        }
        try {
          const ref = JSON.parse(readFileSync(rp, 'utf8'));
          if (notAfter > 0 && Number(ref?.at) >= notAfter) return false;
          if (options?.requireDeadTicketPid === true && Number.isSafeInteger(ref?.pid) && ref.pid > 1 && !isPidDead(ref.pid)) {
            return false;
          }
          if (Array.isArray(ref?.leases)) {
            for (const l of ref.leases) {
              if (!l || typeof l !== 'object') continue;
              if (notAfter > 0 && Number(l.at) >= notAfter) return false;
              if (options?.requireDeadTicketPid === true && Number.isSafeInteger(l.pid) && l.pid > 1 && !isPidDead(l.pid)) {
                return false;
              }
            }
          }
        } catch {
          // Operator-attested --writers-stopped recovery stays the escape hatch for corrupt/unreadable refs.
          continue;
        }
      }
    }
    // Retire the entire lock directory atomically via renameSync inside withControlLock so a
    // non-file residue or failure never leaves writer.lock in a half-deleted state without a ticket.
    const retiredPath = join(dir, `writer.lock.released-${randomUUID()}`);
    try {
      renameSync(path, retiredPath);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    try {
      for (const name of readdirSync(retiredPath)) {
        try { unlinkSync(join(retiredPath, name)); } catch {}
      }
      rmdirSync(retiredPath);
    } catch {}
    return true;
  });
}

// Reentrant per-(owner, sessionId) writer lock serialized via control mutex:
// supports parallel tool calls within the same root session while strictly denying any other session or app.
export function acquireSessionWriter(cwd, { owner, app = 'unknown', sessionId, stepId = 'turn', holderPid, pidKind } = {}) {
  if (!owner || !sessionId) throw Error('Missing owner or sessionId for session writer lock');
  const { dir, gitDir } = project(cwd);
  const lockPath = join(dir, 'writer.lock');
  const token = sessionTokenFor(owner, sessionId);
  const ticketPath = join(lockPath, token);
  const refPath = join(lockPath, refFileFor(stepId));
  // Short-lived hooks (e.g. PreToolUse) keep pid: process.pid so manual `brain recover` works
  // even while the desktop/host process stays alive, and record the verified long-lived host PID
  // separately in `hostPid` (with pidKind: 'host') for stale-lock auto-reclaim liveness checks.
  const validHolder = holderPid !== undefined && Number.isSafeInteger(holderPid) && holderPid > 1;
  const recordedPid = process.pid;
  const recordedHostPid = pidKind === 'host' && validHolder ? holderPid : null;
  const recordedPidKind = recordedHostPid !== null ? 'host' : 'process';

  return withControlLock(dir, () => {
    assertNoLegacyWriterLock(gitDir);
    if (existsSync(lockPath)) {
      if (existsSync(ticketPath)) {
        const parsed = JSON.parse(readFileSync(ticketPath, 'utf8'));
        if (parsed.owner === owner && parsed.sessionId === sessionId) {
          const leaseId = randomUUID();
          const now = Date.now();
          const newLease = { id: leaseId, pid: recordedPid, pidKind: recordedPidKind, at: now };
          let prevLeases = [];
          if (existsSync(refPath)) {
            try {
              const prev = JSON.parse(readFileSync(refPath, 'utf8'));
              if (Array.isArray(prev?.leases) && prev.leases.length > 0) {
                prevLeases = prev.leases.map((item) =>
                  typeof item === 'string'
                    ? { id: item, pid: prev.pid ?? null, pidKind: prev.pidKind ?? 'process', at: prev.at ?? now }
                    : item,
                );
              } else {
                const n = Number.isSafeInteger(prev?.count) && prev.count > 0 ? prev.count : 1;
                prevLeases = Array.from({ length: n }, () => ({
                  id: `legacy-${randomUUID()}`,
                  pid: prev?.pid ?? null,
                  pidKind: prev?.pidKind ?? 'process',
                  at: prev?.at ?? now,
                }));
              }
            } catch {
              prevLeases = [{ id: `legacy-${randomUUID()}`, pid: null, pidKind: 'process', at: now }];
            }
          }
          const nextLeases = [...prevLeases, newLease];
          // Refresh the ticket's host liveness anchor and activity timestamp BEFORE publishing
          // the new lease in refPath so an ENOSPC/write failure never strands an unreleased lease.
          writeFileAtomic(
            ticketPath,
            JSON.stringify({
              ...parsed,
              ...(recordedHostPid !== null ? { hostPid: recordedHostPid, pidKind: 'host' } : {}),
              updatedAt: new Date(now).toISOString(),
            }),
          );
          writeFileAtomic(
            refPath,
            JSON.stringify({ stepId: String(stepId), pid: recordedPid, pidKind: recordedPidKind, count: nextLeases.length, leases: nextLeases, at: now }),
          );
          const currentEpoch = Number.isSafeInteger(parsed.writerEpoch) && parsed.writerEpoch > 0 ? parsed.writerEpoch : 0;
          let released = false;
          return Object.assign(
            () => {
              if (released) return false;
              const ok = releaseSessionStep(cwd, owner, sessionId, stepId, { expectedEpoch: currentEpoch, leaseId });
              released = true;
              return ok;
            },
            {
              token,
              writerEpoch: currentEpoch,
              reentrant: true,
            },
          );
        }
      }
      if (!tryAutoReclaimStaleLock(dir, lockPath, { owner, app, sessionId, pid: recordedPid })) {
        throw Error('Another writer holds ' + lockPath);
      }
    }

    mkdirSync(lockPath, { mode: 0o700 });
    let writerEpoch = 0;
    const leaseId = randomUUID();
    try {
      writerEpoch = nextWriterEpoch(dir);
      const record = {
        owner,
        app,
        sessionId,
        pid: recordedPid,
        ...(recordedHostPid !== null ? { hostPid: recordedHostPid } : {}),
        pidKind: recordedPidKind,
        writerEpoch,
        createdAt: new Date().toISOString(),
      };
      writeFileSync(ticketPath, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      const now = Date.now();
      writeFileAtomic(
        refPath,
        JSON.stringify({
          stepId: String(stepId),
          pid: recordedPid,
          pidKind: recordedPidKind,
          count: 1,
          leases: [{ id: leaseId, pid: recordedPid, pidKind: recordedPidKind, at: now }],
          at: now,
        }),
      );
    } catch (error) {
      try { unlinkSync(refPath); } catch {}
      try { unlinkSync(ticketPath); } catch {}
      try { rmdirSync(lockPath); } catch {}
      throw error;
    }
    let released = false;
    return Object.assign(
      () => {
        if (released) return false;
        const ok = releaseSessionStep(cwd, owner, sessionId, stepId, { expectedEpoch: writerEpoch, leaseId });
        released = true;
        return ok;
      },
      {
        token,
        writerEpoch,
        reentrant: false,
      },
    );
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
    if (options && Object.prototype.hasOwnProperty.call(options, 'expectedEpoch')) {
      const expectedEpoch = Number(options.expectedEpoch);
      try {
        const ticket = JSON.parse(readFileSync(ticketPath, 'utf8'));
        const ticketEpoch = Number.isSafeInteger(ticket?.writerEpoch) && ticket.writerEpoch > 0 ? ticket.writerEpoch : 0;
        if (ticketEpoch !== expectedEpoch) return false;
      } catch {
        return false;
      }
    }
    const refPath = join(lockPath, refFileFor(stepId));
    // A step whose own reference does not exist was never acquired: its hook may still be in flight,
    // so nothing was released for it and the caller must not record it as released.
    if (!existsSync(refPath)) return false;
    // A reference created after the caller started belongs to a hook that is still in flight: it must
    // survive, or a second writer could enter the worktree while the tool call runs.
    const notBefore = Number(options?.notBefore || 0);
    if (notBefore > 0) {
      try {
        // Check both mtimeMs and ctimeMs: atomic renameSync updates ctimeMs at publication time
        // even if the temp file was written before notBefore.
        const st = statSync(refPath);
        if (Math.max(st.mtimeMs, st.ctimeMs) >= notBefore) return false;
      } catch {
        return false;
      }
    }
    let curRef = null;
    try {
      curRef = JSON.parse(readFileSync(refPath, 'utf8'));
    } catch {
      return false;
    }
    if (notBefore > 0) {
      if (Number.isFinite(curRef?.at) && curRef.at >= notBefore) return false;
      if (Array.isArray(curRef?.leases) && curRef.leases.some((item) => Number.isFinite(item?.at) && item.at >= notBefore)) return false;
    }
    const leaseId = typeof options?.leaseId === 'string' && options.leaseId ? options.leaseId : null;
    const leaseIdOf = (item) => (typeof item === 'string' ? item : item?.id);
    if (leaseId) {
      if (!Array.isArray(curRef?.leases) || !curRef.leases.some((item) => leaseIdOf(item) === leaseId)) return false;
      const nextLeases = curRef.leases.filter((item) => leaseIdOf(item) !== leaseId);
      if (nextLeases.length > 0) {
        const last = nextLeases[nextLeases.length - 1];
        const nextPid = typeof last === 'object' && last !== null ? (last.pid ?? null) : (curRef.pid ?? null);
        writeFileAtomic(refPath, JSON.stringify({ ...curRef, pid: nextPid, count: nextLeases.length, leases: nextLeases }));
        return true;
      }
    } else {
      const curCount = Array.isArray(curRef?.leases)
        ? curRef.leases.length
        : Number.isSafeInteger(curRef?.count) && curRef.count > 1
          ? curRef.count
          : 1;
      // Without a leaseId, never guess which lease to drop from a multi-lease ref.
      if (curCount > 1) return false;
    }
    const refName = refFileFor(stepId);
    const otherRefs = readdirSync(lockPath).filter(f => f.startsWith('ref-') && f !== refName);
    if (otherRefs.length === 0) {
      // Retire the entire lock directory atomically in a single renameSync inside withControlLock:
      // if renameSync fails (e.g. EPERM), both ticketPath and refPath stay intact for retry;
      // if it succeeds, no half-deleted state (ticket without ref or ref without ticket) can occur.
      const retiredPath = join(dir, `writer.lock.released-${randomUUID()}`);
      try {
        renameSync(lockPath, retiredPath);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        return false;
      }
      try {
        for (const name of readdirSync(retiredPath)) {
          try { unlinkSync(join(retiredPath, name)); } catch {}
        }
        rmdirSync(retiredPath);
      } catch {}
      return true;
    }
    try {
      unlinkSync(refPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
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

const NONGIT_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build']);
const NONGIT_HARD_MAX_FILES = 50000;
const NONGIT_MAX_FILE_BYTES = 256 * 1024;

function resolveSymlinkWithinRoot(root, absPath, relPath) {
  let targetResolved = '';
  try {
    targetResolved = realpathSync(absPath);
  } catch {
    // Dangling symlink: resolve link target relative to parent directory
    const rawLink = readlinkSync(absPath);
    targetResolved = resolve(dirname(absPath), rawLink);
  }
  const withinRoot = targetResolved === root || targetResolved.startsWith(root + sep);
  if (!withinRoot) {
    const err = new Error(`PLAIN_WORKSPACE_SYMLINK_ESCAPE: symlink "${relPath}" escapes workspace root "${root}" -> "${targetResolved}"`);
    err.code = 'PLAIN_WORKSPACE_SYMLINK_ESCAPE';
    throw err;
  }
  return targetResolved;
}

function hashFileSha256(absPath, size) {
  const h = createHash('sha256');
  if (size <= NONGIT_MAX_FILE_BYTES) {
    h.update(readFileSync(absPath));
  } else {
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    const fd = openSync(absPath, 'r');
    try {
      let bytesRead;
      while ((bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
        h.update(chunkBuf.subarray(0, bytesRead));
      }
    } finally {
      closeSync(fd);
    }
  }
  return h.digest('hex');
}

/**
 * Pillar C: Build a deterministic, sorted SHA-256 manifest for a non-git ("plain") workspace.
 * Rejects any symlink that escapes the workspace root (fail-closed).
 */
export function buildPlainWorkspaceManifest(cwd) {
  const root = realpathSync(cwd);
  const files = [];
  const walk = (relDir) => {
    const absDir = relDir ? join(root, relDir) : root;
    const names = readdirSync(absDir).sort();
    for (const name of names) {
      if (name === '.DS_Store') continue;
      const relPath = relDir ? `${relDir}/${name}` : name;
      const absPath = join(root, relPath);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        // Fail-closed: reject any symlink whose resolved target escapes the workspace root.
        resolveSymlinkWithinRoot(root, absPath, relPath);
        if (files.length >= NONGIT_HARD_MAX_FILES) {
          throw Error(`Plain workspace exceeds fail-closed manifest cap (${NONGIT_HARD_MAX_FILES} files): ${root}`);
        }
        const linkTarget = readlinkSync(absPath);
        files.push({
          path: relPath,
          type: 'symlink',
          mode: st.mode,
          size: linkTarget.length,
          sha256: createHash('sha256').update(`symlink:${linkTarget}`).digest('hex'),
        });
      } else if (st.isDirectory()) {
        if (NONGIT_SKIP_DIRS.has(name)) continue;
        walk(relPath);
      } else if (st.isFile()) {
        if (files.length >= NONGIT_HARD_MAX_FILES) {
          throw Error(`Plain workspace exceeds fail-closed manifest cap (${NONGIT_HARD_MAX_FILES} files): ${root}`);
        }
        files.push({
          path: relPath,
          type: 'file',
          mode: st.mode,
          size: st.size,
          sha256: hashFileSha256(absPath, st.size),
        });
      }
    }
  };
  walk('');
  files.sort((a, b) => a.path.localeCompare(b.path));
  const workspaceId = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const digest = createHash('sha256')
    .update(JSON.stringify({ v: 'plain-v1', root, files }))
    .digest('hex');

  return {
    workspace_type: 'plain',
    workspace_id: workspaceId,
    root,
    file_count: files.length,
    files,
    digest,
    created_at: new Date().toISOString(),
  };
}

function realpathDeepest(targetPath) {
  let cur = resolve(targetPath);
  const trailing = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    trailing.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''));
    cur = parent;
  }
  let base = cur;
  try {
    base = realpathSync(cur);
  } catch {
    base = cur;
  }
  return trailing.length > 0 ? join(base, ...trailing) : base;
}

export function plainBaselinePathFor(root, { storeDir = '' } = {}) {
  const realRoot = realpathSync(root);
  const workspaceId = createHash('sha256').update(realRoot).digest('hex').slice(0, 16);
  const baseDir = resolve(
    storeDir ||
      process.env.AGENT_GOVERNOR_NONGIT_DIR ||
      join(process.env.AGENT_GOVERNOR_HOME || join(homedir(), '.agent-governor'), 'nongit')
  );
  // F07: Canonicalize the full target path (including <workspaceId> subdir) so symlinked subdirs cannot escape back into root.
  const baselinePath = realpathDeepest(join(baseDir, workspaceId, 'baseline.json'));
  if (baselinePath === realRoot || baselinePath.startsWith(realRoot + sep)) {
    throw new Error(`PLAIN_BASELINE_INSIDE_WORKSPACE: external baseline store must live outside "${realRoot}"`);
  }
  return { workspaceId, baselinePath };
}

export function initPlainWorkspaceBaseline(cwd, { storeDir = '' } = {}) {
  const manifest = buildPlainWorkspaceManifest(cwd);
  const { workspaceId, baselinePath } = plainBaselinePathFor(manifest.root, { storeDir });
  mkdirSync(dirname(baselinePath), { recursive: true, mode: 0o700 });
  const tmp = `${baselinePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, baselinePath);
  return {
    workspace_type: 'plain',
    workspace_id: workspaceId,
    root: manifest.root,
    baselinePath,
    manifest,
  };
}

export function verifyPlainWorkspaceBaseline(cwd, { storeDir = '' } = {}) {
  const manifest = buildPlainWorkspaceManifest(cwd);
  const { workspaceId, baselinePath } = plainBaselinePathFor(manifest.root, { storeDir });
  if (!existsSync(baselinePath)) {
    return {
      ok: false,
      reason: 'PLAIN_BASELINE_MISSING',
      workspace_type: 'plain',
      workspace_id: workspaceId,
      root: manifest.root,
      baselinePath,
      manifest,
    };
  }
  let baseline;
  try {
    const st = lstatSync(baselinePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'PLAIN_BASELINE_CORRUPT',
        workspace_type: 'plain',
        workspace_id: workspaceId,
        root: manifest.root,
        baselinePath,
        manifest,
      };
    }
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch {
    return {
      ok: false,
      reason: 'PLAIN_BASELINE_CORRUPT',
      workspace_type: 'plain',
      workspace_id: workspaceId,
      root: manifest.root,
      baselinePath,
      manifest,
    };
  }
  const expectedBaselineDigest = Array.isArray(baseline?.files)
    ? createHash('sha256').update(JSON.stringify({ v: 'plain-v1', root: baseline.root, files: baseline.files })).digest('hex')
    : '';
  if (
    !baseline ||
    baseline.workspace_type !== 'plain' ||
    baseline.root !== manifest.root ||
    !Array.isArray(baseline.files) ||
    !/^[a-f0-9]{64}$/.test(String(baseline.digest || '')) ||
    baseline.digest !== expectedBaselineDigest
  ) {
    return {
      ok: false,
      reason: 'PLAIN_BASELINE_CORRUPT',
      workspace_type: 'plain',
      workspace_id: workspaceId,
      root: manifest.root,
      baselinePath,
      manifest,
    };
  }

  const baseMap = new Map(baseline.files.map((f) => [f.path, f]));
  const curMap = new Map(manifest.files.map((f) => [f.path, f]));
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [p, cur] of curMap.entries()) {
    const prev = baseMap.get(p);
    if (!prev) added.push(p);
    else if (prev.sha256 !== cur.sha256 || prev.type !== cur.type) modified.push(p);
  }
  for (const p of baseMap.keys()) {
    if (!curMap.has(p)) deleted.push(p);
  }

  return {
    ok: true,
    workspace_type: 'plain',
    workspace_id: workspaceId,
    root: manifest.root,
    baselinePath,
    baselineDigest: baseline.digest,
    manifest,
    diff: { added, modified, deleted },
  };
}

function nonGitRevision(cwd) {
  const root = realpathSync(cwd);
  const hash = createHash('sha256');
  const add = value => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    hash.update(String(data.length) + ':');
    hash.update(data);
  };
  add('non-git-v2');
  add(root);
  const entries = [];
  const walk = (relDir) => {
    const absDir = relDir ? join(root, relDir) : root;
    const names = readdirSync(absDir).sort();
    for (const name of names) {
      if (name === '.DS_Store') continue;
      const relPath = relDir ? `${relDir}/${name}` : name;
      const absPath = join(root, relPath);
      const st = lstatSync(absPath);
      if (st.isDirectory()) {
        if (NONGIT_SKIP_DIRS.has(name)) continue;
        walk(relPath);
      } else {
        if (entries.length >= NONGIT_HARD_MAX_FILES) {
          throw Error(`Non-git workspace exceeds fail-closed revision cap (${NONGIT_HARD_MAX_FILES} files): ${root}`);
        }
        entries.push({ relPath, absPath, st });
      }
    }
  };
  walk('');
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  for (const { relPath, absPath, st } of entries) {
    add(relPath);
    add(String(st.mode));
    if (st.isSymbolicLink()) {
      add(readlinkSync(absPath));
    } else if (st.isFile()) {
      add(String(st.size));
      if (st.size <= NONGIT_MAX_FILE_BYTES) {
        add(readFileSync(absPath));
      } else {
        // Stream-hash full file content even above 256 KiB so content changes can never collide.
        const fd = openSync(absPath, 'r');
        try {
          let bytesRead;
          while ((bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
            hash.update(chunkBuf.subarray(0, bytesRead));
          }
        } finally {
          closeSync(fd);
        }
      }
    }
  }
  return hash.digest('hex');
}

export function revision(cwd, { allowNonGit = false } = {}) {
  const hash = createHash('sha256');
  const add = value => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    hash.update(String(data.length) + ':');
    hash.update(data);
  };
  const query = (...args) => execFileSync('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    add(query('rev-parse', 'HEAD'));
  } catch (err) {
    if (!allowNonGit) throw err;
    const baseRev = nonGitRevision(cwd);
    try {
      // F01: unborn HEAD git repo — fold staged index (`ls-files --stage`) into revision so `git add` invalidates prior votes.
      const gitDir = query('rev-parse', '--absolute-git-dir').toString('utf8').trim();
      if (gitDir) {
        const idxPath = join(gitDir, 'index');
        const idxBytes = existsSync(idxPath) ? readFileSync(idxPath) : Buffer.alloc(0);
        return createHash('sha256').update(baseRev).update('\0').update(idxBytes).digest('hex');
      }
    } catch {
      // Genuine non-git directory
    }
    return baseRev;
  }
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
