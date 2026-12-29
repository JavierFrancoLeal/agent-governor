/**
 * @forensic-contract
 * @id L-CODEX-02
 * @origin 6-brain Layer-0 deterministic capability inventory for front-line Flash routing (2026-12-29)
 * @invariant Deterministically probes local CLI availability and auth status at 0 tokens (no secrets returned) and enforces tool precedence CLI -> API -> browser before delegating to browser automation.
 * @blast-radius read-only-probes
 * @golden-test test/three-layer-governance.test.mjs
 */

import { spawnSync } from 'node:child_process';

const DEFAULT_PROBES = Object.freeze([
  { id: 'gh', bin: 'gh', authArgs: ['auth', 'status'], kind: 'cli-external' },
  { id: 'git', bin: 'git', authArgs: ['--version'], kind: 'cli-local' },
  { id: 'codex', bin: 'codex', authArgs: ['--version'], kind: 'brain-cli' },
  { id: 'dsh', bin: 'dsh', authArgs: ['--version'], kind: 'brain-cli' },
  { id: 'mcode', bin: 'mcode', authArgs: ['--version'], kind: 'brain-cli' },
  { id: 'vibe', bin: 'vibe', authArgs: ['--version'], kind: 'brain-cli' },
  { id: 'kimi', bin: 'kimi', authArgs: ['--version'], kind: 'brain-cli' },
]);

export function probeLocalCapabilityInventory({ probes = DEFAULT_PROBES, timeoutMs = 2000, runner = spawnSync } = {}) {
  const tools = [];
  for (const p of probes) {
    if (!p || typeof p.bin !== 'string' || !p.bin.trim()) continue;
    let available = false;
    let authenticated = false;
    try {
      const res = runner(p.bin, Array.isArray(p.authArgs) ? p.authArgs : ['--version'], {
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (res && !res.error) {
        available = true;
        authenticated = res.status === 0;
      }
    } catch {
      available = false;
      authenticated = false;
    }
    tools.push({
      id: p.id || p.bin,
      bin: p.bin,
      kind: p.kind || 'cli',
      available,
      authenticated,
    });
  }
  return {
    schemaVersion: 'capability-inventory-v1',
    precedence: ['authenticated-cli', 'prefilled-url-or-api', 'browser-subagent'],
    tools,
  };
}

export function formatCapabilityInventoryForPrompt(inventory) {
  const tools = Array.isArray(inventory?.tools) ? inventory.tools : [];
  const ready = tools.filter((t) => t.available && t.authenticated).map((t) => t.id);
  const unauth = tools.filter((t) => t.available && !t.authenticated).map((t) => t.id);
  return `[CAPABILITY INVENTORY (0-token)] Precedence: CLI -> API -> browser. Ready: ${ready.join(', ') || 'none'}${unauth.length ? ` | Unauth: ${unauth.join(', ')}` : ''}.`;
}
