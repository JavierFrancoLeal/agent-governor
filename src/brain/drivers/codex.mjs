// Stratum-0 (3RI) isolated harness driver for OpenAI Codex CLI (`codex`).
// Encapsulates Codex sandbox constraints, models_cache drift, and effort flags outside the Core.
import fs from 'node:fs';
import path from 'node:path';

export const codexDriver = {
  id: 'codex',
  family: 'openai',
  bin: 'codex',
  versionArgs: ['--version'],
  auditMode: 'read-only-sandbox',
  knownQuirks: [
    'codex exec -s read-only blocks mkdtemp/tmp writes (EPERM), so integration test suites cannot run inside sandbox.',
    'Alpha builds frequently rotate model slugs; adapter retries omitting -m when cached slug is deprecated.',
  ],
  checkInvariants({ homeDir }) {
    const issues = [];
    const cachePath = path.join(homeDir, '.codex', 'models_cache.json');
    if (fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        const models = Array.isArray(parsed?.models) ? parsed.models : [];
        if (models.length === 0) {
          issues.push({
            code: 'codex-empty-catalog',
            severity: 'warn',
            message: 'Codex models_cache.json has 0 models; dynamic tier routing will fall back to account default.',
            fix: 'Run a quick interactive codex session to refresh ~/.codex/models_cache.json.',
          });
        }
      } catch {
        issues.push({
          code: 'codex-corrupt-catalog',
          severity: 'warn',
          message: 'Codex models_cache.json is unreadable or corrupt JSON.',
          fix: 'Delete ~/.codex/models_cache.json and refresh via Codex CLI.',
        });
      }
    }
    return issues;
  },
};
