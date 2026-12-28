// Stratum-0 (3RI) isolated harness driver for Google Antigravity (`agy`).
// Keeps Antigravity-specific quirks (Stop dedup, background audit attribution, headless mode)
// completely outside the agnostic Brain Coordinator core.
import fs from 'node:fs';
import path from 'node:path';

export const antigravityDriver = {
  id: 'antigravity',
  family: 'google',
  bin: 'agy',
  versionArgs: ['--version'],
  auditMode: 'plan',
  knownQuirks: [
    'Stop-gate Attempt #1 block + applyStopDedup Attempt #2 with 0 intervening tool calls displays two replies in UI.',
    'Backgrounded run_command audits (>10s) require reactive wakeup reconciliation to credit lastProAuditStep.',
  ],
  checkInvariants({ homeDir }) {
    const issues = [];
    const dispatchHook = path.join(homeDir, '.gemini', 'config', 'hooks', 'antigravity-dispatch.mjs');
    if (fs.existsSync(dispatchHook)) {
      const src = fs.readFileSync(dispatchHook, 'utf8');
      if (!src.includes('applyStopDedup')) {
        issues.push({
          code: 'antigravity-stop-dedup-missing',
          severity: 'warn',
          message: 'antigravity-dispatch.mjs is missing applyStopDedup protection against UI double-reply loops.',
          fix: 'Sync antigravity-dispatch.mjs from trasunto-dotfiles-governance.',
        });
      }
    }
    return issues;
  },
};
