// Stratum-0 (3RI) isolated harness driver for DeepSeek Harness (`dsh`).
// Prevents dsh 0.4.x headless audits from spawning recursive subagents or burning 100+ bash/read
// steps by enforcing Stratum-0 Cordis patch overlays (audit-pure-diff.yml / audit-readonly.yml).
import fs from 'node:fs';
import path from 'node:path';

export const dshDriver = {
  id: 'dsh',
  family: 'deepseek',
  bin: 'dsh',
  versionArgs: ['--version'],
  auditMode: 'cordis-overlay-silo',
  requiredOverlays: ['flash.yml', 'pro.yml', 'audit-readonly.yml', 'audit-pure-diff.yml'],
  knownQuirks: [
    'dsh >= 0.4.0 enables tool-subagent, tool-subagent-fork, and tool-bash by default in headless profile.',
    'deepseek-v4-pro is a long-CoT model; multi-step file reads multiply latency (~22s/step) — pure-diff single-turn overlay is required for bounded audits.',
  ],
  checkInvariants({ governorHome }) {
    const issues = [];
    const overlaysDir = path.join(governorHome, 'overlays');
    if (fs.existsSync(overlaysDir)) {
      for (const name of ['audit-readonly.yml', 'audit-pure-diff.yml']) {
        const fp = path.join(overlaysDir, name);
        if (!fs.existsSync(fp)) {
          issues.push({
            code: `dsh-overlay-missing-${name.replace(/\.yml$/, '')}`,
            severity: 'warn',
            message: `Missing DSH Stratum-0 audit overlay (${fp}); headless audits may spawn subagents or bash loops.`,
            fix: `Install ${name} into ${overlaysDir}.`,
          });
        }
      }
    }
    return issues;
  },
};
