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
    return { root, rev: revision(root), isGit: true };
  } catch {
    return null;
  }
}
