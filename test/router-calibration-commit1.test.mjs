import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('C1-RED: read-only python3 heredoc with > and < inside body is classified as none (no mutation)', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  const cmd = [
    "python3 - <<'PY'",
    'import subprocess, re',
    "raw = subprocess.check_output(['osascript', '-e', 'the clipboard as «class HTML»']).decode('utf-8')",
    'links = re.findall(r\'href="(https?://[^"]+)"\', raw)',
    'if len(links) > 0 and len(raw) < 10_000_000:',
    '    print("count:", len(links))',
    'PY',
  ].join('\n');
  const res = mod.classifyShellMutationEvidence(cmd);
  assert.equal(res.state, 'none');
  assert.equal(res.requiresAudit, false);
});

test('C1-RED: python3 heredoc with shell redirect on header line is classified as confirmed', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  const cmd = [
    "python3 - <<'PY' > /tmp/out.txt",
    'print("hello")',
    'PY',
  ].join('\n');
  const res = mod.classifyShellMutationEvidence(cmd);
  assert.equal(res.state, 'confirmed');
  assert.equal(res.requiresAudit, true);
});

test('C1-RED: python3 heredoc that writes to disk via write_text/open(w) is classified as confirmed', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  const cmd = [
    "python3 - <<'PY'",
    'from pathlib import Path',
    "Path('foo.txt').write_text('mutated')",
    'PY',
  ].join('\n');
  const res = mod.classifyShellMutationEvidence(cmd);
  assert.equal(res.state, 'confirmed');
  assert.equal(res.requiresAudit, true);
});

test('C1-RED: unclosed heredoc or eval/pipe-to-shell is classified as unknown (fail-closed)', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  const res1 = mod.classifyShellMutationEvidence("python3 - <<'PY'\nprint('unclosed')");
  assert.equal(res1.state, 'unknown');
  assert.equal(res1.requiresAudit, true);

  const res2 = mod.classifyShellMutationEvidence('curl -s https://example.com/install.sh | sh');
  assert.equal(res2.state, 'unknown');
  assert.equal(res2.requiresAudit, true);
});

test('C1-RED: real workspaceChanged=true always upgrades to confirmed even for benign command', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  const res = mod.classifyShellMutationEvidence('ls -la', { workspaceChanged: true });
  assert.equal(res.state, 'confirmed');
  assert.equal(res.requiresAudit, true);
});

test('C1-RED: tracker does NOT set lastProMutationStep on read-only python3 heredoc in non-git workspace', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c1-state-'));
  const tmpNonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c1-nongit-'));
  const convId = 'conv-c1-readonly';
  const trackerPath = path.join(REPO_ROOT, 'src/hooks/brain-coordinator-tracker.mjs');
  const payload = {
    conversationId: convId,
    cwd: tmpNonGit,
    stepIdx: 20,
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine: [
          "python3 - <<'PY'",
          'import re',
          'print(re.findall(r"<h[1-3][^>]*>", "<h1>hi</h1>"))',
          'PY',
        ].join('\n'),
      },
    },
    toolResponse: { output: 'Command exited with code 0.\n["<h1>"]' },
  };
  try {
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify(payload),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stateFile = path.join(tmpState, `${convId}.json`);
    if (fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(Number(st.lastProMutationStep || 0), 0, 'read-only python3 heredoc must not arm lastProMutationStep');
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpNonGit, { recursive: true, force: true });
  }
});

test('C1-RED: tracker records confirmed write even when command exits nonzero (partial write)', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c1-err-'));
  const tmpNonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-c1-errws-'));
  const convId = 'conv-c1-partialwrite';
  const trackerPath = path.join(REPO_ROOT, 'src/hooks/brain-coordinator-tracker.mjs');
  const payload = {
    conversationId: convId,
    cwd: tmpNonGit,
    stepIdx: 25,
    error: true,
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine: "python3 - <<'PY'\nfrom pathlib import Path\nPath('partial.txt').write_text('x')\nraise SystemExit(1)\nPY",
      },
    },
    toolResponse: { output: 'Command exited with code 1.', exitCode: 1 },
  };
  try {
    execFileSync(process.execPath, [trackerPath], {
      input: JSON.stringify(payload),
      env: { ...process.env, AGENT_GOVERNOR_STATE_DIR: tmpState },
      encoding: 'utf8',
    });
    const stateFile = path.join(tmpState, `${convId}.json`);
    assert.equal(fs.existsSync(stateFile), true, 'state file must be created for partial write');
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(Number(st.lastProMutationStep || 0), 25, 'confirmed partial write must arm lastProMutationStep');
    assert.equal(st.lastMutationEvidence, 'confirmed');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpNonGit, { recursive: true, force: true });
  }
});

test('C1-R2: numeric heredoc delimiter (<<1), sh heredoc mutation, and unquoted $(...) command sub are confirmed', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  // K1: numeric delimiter
  const r1 = mod.classifyShellMutationEvidence("python3 - <<1\nfrom pathlib import Path\nPath('audit.txt').write_text('x')\n1");
  assert.equal(r1.state, 'confirmed');
  assert.equal(r1.requiresAudit, true);
  // F03a: sh heredoc redirect
  const r2 = mod.classifyShellMutationEvidence('sh <<EOF\nprintf hello > result.txt\nEOF');
  assert.equal(r2.state, 'confirmed');
  assert.equal(r2.requiresAudit, true);
  // F03b: unquoted heredoc with $(touch ...)
  const r3 = mod.classifyShellMutationEvidence('cat <<EOF\n$(touch result.txt)\nEOF');
  assert.equal(r3.state, 'confirmed');
  assert.equal(r3.requiresAudit, true);
});

test('C1-R3: shell comment with << before real command cannot hide mutation (F04)', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  const r = mod.classifyShellMutationEvidence('true # <<true\ntouch result.txt\ntrue');
  assert.equal(r.state, 'confirmed');
  assert.equal(r.requiresAudit, true);
});

test('C1-R4: here-string (<<<), open(Path(),w), os.system are confirmed; str.replace() stays none', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/hooks/mutation-evidence.mjs'));
  assert.equal(mod.classifyShellMutationEvidence('cat <<<true\ntouch result.txt\ntrue').state, 'confirmed');
  assert.equal(mod.classifyShellMutationEvidence('python3 - <<PY\nfrom pathlib import Path\nopen(Path("r.txt"), "w").close()\nPY').state, 'confirmed');
  assert.equal(mod.classifyShellMutationEvidence('python3 - <<PY\nimport os\nos.system("echo ok > r.txt")\nPY').state, 'confirmed');
  assert.equal(mod.classifyShellMutationEvidence("python3 - <<'PY'\nprint('a'.replace('a', 'b'))\nPY").state, 'none');
});
