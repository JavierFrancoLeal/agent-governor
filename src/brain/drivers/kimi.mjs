// Stratum-0 (3RI) isolated harness driver for Kimi Code CLI (`kimi` 2.x).
// Zero-dependency plug-and-play driver for Kimi when installed locally.
import fs from 'node:fs';
import path from 'node:path';

export const kimiDriver = {
  id: 'kimi',
  family: 'moonshot',
  bin: 'kimi',
  versionArgs: ['--version'],
  auditMode: 'silo-prompt-stdin',
  candidatePaths({ homeDir = '' } = {}) {
    if (!homeDir) return [];
    return [
      path.join(homeDir, '.kimi-code', 'bin', 'kimi'),
      path.join(homeDir, '.local', 'bin', 'kimi'),
    ];
  },
  knownQuirks: [
    'Installed at $HOME/.kimi-code/bin/kimi; uses `-p --stdin --output-format text -m <model>` (cannot combine --prompt with --plan).',
    'Skips retiring (`kimi-for-coding`) and 2x highspeed models in config.toml by default.',
  ],
  checkInvariants({ homeDir = '' } = {}) {
    const issues = [];
    const cfg = path.join(homeDir, '.kimi-code', 'config.toml');
    if (homeDir && !fs.existsSync(cfg)) {
      issues.push({
        code: 'KIMI_NOT_LOGGED_IN',
        severity: 'warn',
        message: 'Missing $HOME/.kimi-code/config.toml (run `kimi login` to authenticate Kimi Code).',
      });
    }
    return issues;
  },
};
