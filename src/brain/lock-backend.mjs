import { hostname } from 'node:os';
import { acquireWriter, lockStatus, project, releaseWriter, revision } from './coordinator.mjs';

export const LOCK_BACKEND_INTERFACE = Object.freeze(['acquire', 'renew', 'publish', 'release', 'status']);

/**
 * Validates monotonic CAS fencing tokens (Kleppmann / distributed-lease invariant).
 * Any incoming write/renew carrying an epoch older than the storage's current epoch
 * MUST be rejected to prevent split-brain zombie overwrites.
 */
export function validateFencingToken(currentEpoch, incomingEpoch) {
  const cur = Number(currentEpoch);
  const inc = Number(incomingEpoch);
  if (!Number.isSafeInteger(cur) || cur < 0) {
    return { ok: false, reason: 'INVALID_CURRENT_EPOCH', currentEpoch: cur, incomingEpoch: inc };
  }
  if (!Number.isSafeInteger(inc) || inc <= 0 || !Number.isSafeInteger(inc + 1)) {
    return { ok: false, reason: 'INVALID_INCOMING_EPOCH', currentEpoch: cur, incomingEpoch: inc };
  }
  if (inc < cur) {
    return { ok: false, reason: 'STALE_FENCING_TOKEN', currentEpoch: cur, incomingEpoch: inc };
  }
  return {
    ok: true,
    reason: 'VALID',
    currentEpoch: cur,
    incomingEpoch: inc,
    nextEpoch: inc + 1,
  };
}

export function assertLockBackend(backend) {
  if (!backend || typeof backend !== 'object' || typeof backend.kind !== 'string' || !backend.kind.trim()) {
    throw new Error('INVALID_LOCK_BACKEND: backend must expose a non-empty kind string');
  }
  for (const method of LOCK_BACKEND_INTERFACE) {
    if (typeof backend[method] !== 'function') {
      throw new Error(`INVALID_LOCK_BACKEND: missing required method "${method}"`);
    }
  }
  return backend;
}

/**
 * Default zero-dependency single-machine POSIX backend wrapping coordinator.mjs.
 * Exposes the same 4-method lease + fencing-token contract required for a future
 * multi-machine DistributedLeaseBackend (Redis/etcd/Postgres + Git CAS).
 */
export function createLocalPosixBackend({ nodeId = hostname() } = {}) {
  const resolvedNodeId = typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : hostname();
  const backend = {
    kind: 'local-posix',
    nodeId: resolvedNodeId,

    acquire({ cwd, owner, token, meta = {} } = {}) {
      const resolvedRoot = project(cwd).root;
      const releaseFn = acquireWriter(resolvedRoot, owner, token, { ...meta, nodeId: resolvedNodeId });
      let released = false;
      return {
        kind: 'local-posix',
        nodeId: resolvedNodeId,
        root: resolvedRoot,
        token: releaseFn.token,
        fencingToken: releaseFn.writerEpoch,
        acquiredAt: new Date().toISOString(),
        release: () => {
          if (released) return false;
          const ok = backend.release({
            cwd: resolvedRoot,
            token: releaseFn.token,
            fencingToken: releaseFn.writerEpoch,
          });
          if (ok) released = true;
          return ok;
        },
      };
    },

    renew({ cwd, token, fencingToken } = {}) {
      const current = lockStatus(cwd);
      if (!current) {
        return { ok: false, reason: 'LOCK_NOT_HELD', nodeId: resolvedNodeId, checkedAt: new Date().toISOString() };
      }
      if (
        current.token !== token ||
        current.nodeId !== resolvedNodeId ||
        current.pidKind !== 'process' ||
        current.pid !== process.pid
      ) {
        return {
          ok: false,
          reason: current.token !== token ? 'LOCK_TOKEN_MISMATCH' : current.pid !== process.pid ? 'LOCK_PID_MISMATCH' : 'LOCK_NODE_MISMATCH',
          nodeId: resolvedNodeId,
          holderOwner: current.owner || null,
          checkedAt: new Date().toISOString(),
        };
      }
      const currentEpoch = Number(current.writerEpoch || 0);
      const check = validateFencingToken(currentEpoch, fencingToken);
      if (!check.ok || currentEpoch !== Number(fencingToken)) {
        return {
          ok: false,
          reason: check.ok ? 'EPOCH_MISMATCH' : check.reason,
          nodeId: resolvedNodeId,
          currentEpoch,
          incomingEpoch: Number(fencingToken),
          checkedAt: new Date().toISOString(),
        };
      }
      return {
        ok: true,
        reason: 'RENEWED',
        nodeId: resolvedNodeId,
        fencingToken: currentEpoch,
        checkedAt: new Date().toISOString(),
      };
    },

    publish({ cwd, token, fencingToken, expectedRevision = '', action = null } = {}) {
      const renewed = backend.renew({ cwd, token, fencingToken });
      if (!renewed.ok) {
        return {
          ok: false,
          reason: renewed.reason,
          nodeId: resolvedNodeId,
          fencingToken: Number(fencingToken),
        };
      }
      const resolvedRoot = project(cwd).root;
      const currentRevision = revision(resolvedRoot);
      if (expectedRevision && currentRevision !== expectedRevision) {
        return {
          ok: false,
          reason: 'REVISION_MISMATCH',
          nodeId: resolvedNodeId,
          fencingToken: renewed.fencingToken,
          expectedRevision,
          currentRevision,
        };
      }
      const result = typeof action === 'function'
        ? action({ root: resolvedRoot, fencingToken: renewed.fencingToken, revision: currentRevision })
        : null;
      if (result && typeof result.then === 'function') {
        throw new Error('PUBLISH_ACTION_MUST_BE_SYNC: LockBackend.publish() requires a synchronous atomic action');
      }
      const postRenew = backend.renew({ cwd, token, fencingToken });
      if (!postRenew.ok) {
        return {
          ok: false,
          reason: 'LEASE_LOST_DURING_PUBLISH',
          nodeId: resolvedNodeId,
          fencingToken: renewed.fencingToken,
        };
      }
      return {
        ok: true,
        reason: 'PUBLISHED',
        nodeId: resolvedNodeId,
        fencingToken: postRenew.fencingToken,
        verifiedRevision: currentRevision,
        postRevision: revision(resolvedRoot),
        result,
      };
    },

    release({ cwd, token, fencingToken } = {}) {
      const check = validateFencingToken(0, fencingToken);
      if (!check.ok) {
        return false;
      }
      return releaseWriter(cwd, token, {
        expectedEpoch: check.incomingEpoch,
        expectedNodeId: resolvedNodeId,
        requireProcessLock: true,
        requireNoActiveRefs: true,
      });
    },

    status({ cwd } = {}) {
      try {
        const st = lockStatus(cwd);
        if (!st) return null;
        return {
          ...st,
          backend: 'local-posix',
          nodeId: st.nodeId || resolvedNodeId,
          fencingToken: st.writerEpoch || 0,
        };
      } catch {
        return null;
      }
    },
  };
  return assertLockBackend(backend);
}
