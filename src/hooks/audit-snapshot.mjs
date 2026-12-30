import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const { revision } = await import("../brain/coordinator.mjs");

// Resolve without creating coordinator metadata in the audited worktree.
export function auditSnapshot(cwd) {
  if (!cwd) return null;
  try {
    const dir = fs.realpathSync(cwd);
    if (!fs.statSync(dir).isDirectory()) return null;
    let top = dir;
    while (!fs.existsSync(path.join(top, '.git'))) {
      const parent = path.dirname(top);
      if (parent === top) return { root: dir, rev: revision(dir, { allowNonGit: true }), isGit: false };
      top = parent;
    }
    const root = fs.realpathSync(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim());
    try {
      return { root, rev: revision(root), isGit: true };
    } catch {
      // Only a verified unborn HEAD (a fresh `git init` with zero commits) may fall back to
      // the deterministic plain-workspace hash. A corrupt index or racing deleted file must
      // return null so the audit fails closed instead of being credited on a false plain hash.
      let unborn = false;
      try {
        execFileSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { stdio: 'ignore' });
      } catch {
        try {
          execFileSync('git', ['-C', root, 'symbolic-ref', '-q', 'HEAD'], { stdio: 'ignore' });
          const count = execFileSync('git', ['-C', root, 'rev-list', '--all', '--count'], {
            encoding: 'utf8',
          }).trim();
          unborn = count === '0';
        } catch {
          unborn = false;
        }
      }
      if (!unborn) return null;
      return { root, rev: revision(root, { allowNonGit: true }), isGit: false, unbornHead: true };
    }
  } catch {
    return null;
  }
}
