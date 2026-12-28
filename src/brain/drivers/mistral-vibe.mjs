// Stratum-0 (3RI) isolated harness driver for Mistral Vibe (`vibe`).
// Encapsulates Vibe 3.2.x namespaced tool flags (file_system.bash, agents.spawn) and catalog drift.
import fs from 'node:fs';
import path from 'node:path';

export const mistralVibeDriver = {
  id: 'mistral-vibe',
  family: 'mistral',
  bin: 'vibe',
  versionArgs: ['--version'],
  auditMode: 'smart-approve-readonly',
  disabledAuditTools: [
    'bash',
    'file_system.bash',
    'git_bash',
    'powershell',
    'write_file',
    'edit',
    'agents.spawn',
    'web_fetch',
    'web_search',
  ],
  knownQuirks: [
    'vibe >= 3.2.7 namespaces shell/subagent tools as file_system.bash and agents.spawn; bare --disabled-tools bash does not block file_system.bash.',
    'FREE-plan model_catalog_cache.json may still list mistral-medium-latest even after Vibe CLI deprecates it.',
  ],
  checkInvariants({ homeDir }) {
    const issues = [];
    const cachePath = path.join(homeDir, '.vibe', 'model_catalog_cache.json');
    if (fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length === 0) {
          issues.push({
            code: 'vibe-empty-catalog',
            severity: 'warn',
            message: 'Mistral Vibe model_catalog_cache.json is empty.',
            fix: 'Run `vibe` once to refresh ~/.vibe/model_catalog_cache.json.',
          });
        }
      } catch {
        issues.push({
          code: 'vibe-corrupt-catalog',
          severity: 'warn',
          message: 'Mistral Vibe model_catalog_cache.json is corrupt JSON.',
          fix: 'Remove ~/.vibe/model_catalog_cache.json and re-run `vibe`.',
        });
      }
    }
    return issues;
  },
};
