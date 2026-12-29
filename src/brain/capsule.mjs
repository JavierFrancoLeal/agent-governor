// Portable Capsule Builder — enforces explicit separation between:
// - shared (Continuity mode): PUBLIC artifacts + PRIVATE/narrative handoff context for executor lineage.
// - silo (Clean-Room mode): PUBLIC artifacts ONLY (objective, head, revision, changes); strips executor report/dialogue.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { lockStatus, parseDiskLock, project, revision } from './coordinator.mjs';
import { loadPolicy, resolveRoles } from './policy.mjs';
import { isAdapterAvailable } from './adapters.mjs';
import { loadHealth, summarizeHealth } from './health.mjs';
import { listResolvedModels } from './models.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trimEnd();
}

export function buildCapsule(cwd, { isolation = 'shared', executorOverride = '', auditorOverride = '', tier = 'frontier', allowNonGit = false } = {}) {
  const mode = isolation === 'silo' ? 'silo' : 'shared';
  const { root, dir, isGit = true } = project(cwd, { allowNonGit });
  const policy = loadPolicy(root);
  const health = loadHealth();
  const roles = resolveRoles(policy, {
    executorOverride,
    auditorOverride,
    tier,
    health,
    isAvailable: isAdapterAvailable,
  });

  const nativePath = join(dir, 'antigravity.json');
  const checkpointPath = join(dir, 'handoff.json');
  const ledgerPath = join(root, '.dsh', 'dialogue.md');

  const native = existsSync(nativePath) ? JSON.parse(readFileSync(nativePath, 'utf8')) : null;
  const checkpoint = existsSync(checkpointPath) ? JSON.parse(readFileSync(checkpointPath, 'utf8')) : null;
  let dialogue = null;
  if (existsSync(ledgerPath)) {
    const realLedger = realpathSync(ledgerPath);
    const relLedger = relative(root, realLedger);
    if (!relLedger.startsWith('..') && !isAbsolute(relLedger)) {
      dialogue = readFileSync(realLedger, 'utf8');
    }
  }
  const ledgerOwner = dialogue ? parseDiskLock(dialogue) : null;

  const rawLock = isGit ? lockStatus(root) : null;
  const safeLock = rawLock
    ? { owner: rawLock.owner, app: rawLock.app || null, activeRefs: rawLock.activeRefs, createdAt: rawLock.createdAt || null }
    : null;

  const publicArtifacts = {
    isolation: mode,
    root,
    isGit,
    head: isGit ? git(root, 'rev-parse', 'HEAD') : 'non-git',
    revision: revision(root, { allowNonGit: !isGit }),
    changes: isGit ? git(root, 'status', '--short', '--untracked-files=all') : '',
    objective: native?.objective || checkpoint?.objective || '',
    lock: safeLock,
    ledgerOwner,
    roles: {
      executor: roles.executor.id,
      auditor: roles.auditor.id,
      arbiter: roles.arbiter.id || 'vacant',
    },
    resolvedModels: listResolvedModels(policy),
    health: summarizeHealth(),
  };

  if (mode === 'silo') {
    // Clean-Room invariant: NEVER include executor narrative, dialogue, or prior report.
    return publicArtifacts;
  }

  return {
    ...publicArtifacts,
    continuity: {
      native,
      checkpoint,
      dialogue,
    },
  };
}
