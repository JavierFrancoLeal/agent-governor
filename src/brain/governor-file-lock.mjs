/**
 * Cross-process exclusive lock for small governor state files (quotas, quota reservations).
 * The lock is a directory containing a single owner record; stale locks are reclaimed only
 * when every recorded owner PID is dead and the directory is older than staleMs.
 */
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function withGovernorFileLock(targetPath, fn, { timeoutMs = 2000, staleMs = 5000 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const lockDir = `${targetPath}.lock`;
  const token = randomUUID();
  const ownerName = `owner.${token}`;
  const ownerFile = join(lockDir, ownerName);
  const tmpOwner = `${targetPath}.owner.${token}`;
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let locked = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const dirIno = statSync(lockDir).ino;
      writeFileSync(tmpOwner, JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: 'wx' });
      renameSync(tmpOwner, ownerFile);
      const curEntries = readdirSync(lockDir);
      if (statSync(lockDir).ino !== dirIno || curEntries.length !== 1 || curEntries[0] !== ownerName) {
        try { unlinkSync(ownerFile); } catch {}
        sleepSync(8);
        continue;
      }
      locked = true;
      break;
    } catch (err) {
      try { unlinkSync(tmpOwner); } catch {}
      if (err.code === 'ENOENT') {
        sleepSync(8);
        continue;
      }
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > staleMs) {
          const entries = readdirSync(lockDir);
          const allDead = entries.every((name) => {
            try {
              const meta = JSON.parse(readFileSync(join(lockDir, name), 'utf8'));
              return !isPidAlive(meta?.pid);
            } catch (err) {
              return err?.code === 'ENOENT';
            }
          });
          if (allDead) {
            for (const name of entries) {
              try { unlinkSync(join(lockDir, name)); } catch {}
            }
            try { rmdirSync(lockDir); continue; } catch {}
          }
        }
      } catch {}
      sleepSync(8);
    }
  }
  if (!locked) throw new Error(`Timed out waiting for governor file lock: ${targetPath}`);
  try {
    return fn();
  } finally {
    try { unlinkSync(ownerFile); } catch {}
    try { rmdirSync(lockDir); } catch {}
  }
}
