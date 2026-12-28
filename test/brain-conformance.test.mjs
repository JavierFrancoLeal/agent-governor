import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleMcpToolCall } from '../src/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');

test('BC1: agent-governor brain conformance runs runner fail-closed and integrates with MCP', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bc1-'));
  const srcDir = path.join(tmp, 'src');
  const confDir = path.join(tmp, 'conformance');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(confDir, { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'conformance.mjs'),
    [
      'import fs from "node:fs";',
      'const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));',
      'process.stdout.write(JSON.stringify({ provider: spec.provider, verdict: "CONFORMANT", exitCode: 0, fingerprint: "C1:PASS", summary: { PASS: 1, FAIL: 0, UNKNOWN: 0 }, results: [] }) + "\\n");',
      'process.exit(0);',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(confDir, 'minimax.json'), JSON.stringify({ provider: 'minimax', checks: [] }));

  const env = { ...process.env, TRASUNTO_SELFCHECK_ROOT: tmp };
  const prevRoot = process.env.TRASUNTO_SELFCHECK_ROOT;
  process.env.TRASUNTO_SELFCHECK_ROOT = tmp;
  try {
    // Valid provider via CLI
    const ok = spawnSync(process.execPath, [CLI, 'brain', 'conformance', '--provider', 'minimax', '--json'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.verdict, 'CONFORMANT');
    assert.equal(parsed.provider, 'minimax');

    // Invalid provider rejected fail-closed
    const bad = spawnSync(process.execPath, [CLI, 'brain', 'conformance', '--provider', '../evil'], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(bad.status, 0);

    // Missing spec rejected fail-closed
    const missing = spawnSync(process.execPath, [CLI, 'brain', 'conformance', '--provider', 'unknown-brain'], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr + missing.stdout, /CONFORMANCE_SPEC_NOT_FOUND/);

    // MCP tool returns structured JSON verdict
    const mcpRes = handleMcpToolCall('agent_governor_brain_conformance', { provider: 'minimax' });
    assert.equal(mcpRes.verdict, 'CONFORMANT');
    assert.equal(mcpRes.provider, 'minimax');
  } finally {
    if (prevRoot === undefined) delete process.env.TRASUNTO_SELFCHECK_ROOT;
    else process.env.TRASUNTO_SELFCHECK_ROOT = prevRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
