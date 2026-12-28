// Stratum-0 (3RI) isolated harness driver for MiniMax Code (`mcode`).
// Encapsulates --no-ptc enforcement, minimax-code host binary identification, and daemon hook quirks.
import fs from 'node:fs';
import path from 'node:path';

export const minimaxDriver = {
  id: 'minimax',
  family: 'minimax',
  bin: 'mcode',
  versionArgs: ['--version'],
  auditMode: 'structured-json-review',
  knownHostBinaries: ['mcode', 'minimax', 'minimax-code', 'minimax-desktop'],
  knownQuirks: [
    'mcode runs hooks from a background daemon that may not inherit BRAIN_AUDITOR_READONLY=1; never cancel an active mcode review mid-turn.',
    'Pre-existing SQLite sessions retain their original beta.ptc flag; open a fresh session after changing ~/.minimax/config.yaml.',
  ],
  checkInvariants({ homeDir }) {
    const issues = [];
    const cfgPath = path.join(homeDir, '.minimax', 'config.yaml');
    if (fs.existsSync(cfgPath)) {
      const src = fs.readFileSync(cfgPath, 'utf8');
      if (/\bptc\s*:\s*true\b/i.test(src) && process.env.MINIMAX_STRICT_NO_PTC !== '0') {
        issues.push({
          code: 'minimax-ptc-driver-conflict',
          severity: 'warn',
          message: '~/.minimax/config.yaml has beta.ptc: true while MINIMAX_STRICT_NO_PTC is active.',
          fix: 'Set beta.ptc: false in ~/.minimax/config.yaml and start a new MiniMax session.',
        });
      }
    }
    return issues;
  },
};
