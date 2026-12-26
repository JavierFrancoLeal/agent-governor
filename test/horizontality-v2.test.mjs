import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');
const HOOK = path.join(ROOT, 'src', 'hooks', 'minimax-dispatch.mjs');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(dir) {
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello world\n');
  return dir;
}

test('H1 (#loop-001): ADAPTER_CAPABILITIES & getAdapterContract expose Adapter Contract v2', async () => {
  const adapters = await import('../src/brain/adapters.mjs');
  assert.equal(typeof adapters.getAdapterContract, 'function');
  assert.ok(adapters.ADAPTER_CAPABILITIES && typeof adapters.ADAPTER_CAPABILITIES === 'object');

  const mcode = adapters.getAdapterContract('mcode');
  assert.equal(mcode.supportsNoPtc, true);
  assert.equal(mcode.supportsStructuredJson, true);
  assert.equal(mcode.supportsFileRead, true);
  assert.equal(mcode.supportsDiffReview, true);

  const vibe = adapters.getAdapterContract({ app: 'vibe' });
  assert.equal(vibe.supportsNoPtc, false);
  assert.equal(vibe.maxTurns, 10);
  assert.equal(vibe.timeoutSec, 90);
});

test('H2 (#loop-001): mcode exec passes --no-ptc and audit falls back to diff-file --no-ptc when review is unperformed', async () => {
  const home = mkTmp('ag-h2-home-');
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const callsLog = path.join(home, 'calls.jsonl');
  fs.writeFileSync(path.join(binDir, 'mcode'), [
    '#!' + process.execPath,
    'import fs from "node:fs";',
    'const argv = process.argv.slice(2);',
    'const stdin = fs.readFileSync(0, "utf8");',
    `fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ argv, stdin }) + "\\n");`,
    'if (argv[0] === "exec" && argv[1] === "review") {',
    '  process.stdout.write(JSON.stringify({ output: { type: "review.result", verdict: "pass", summary: "Review could not be performed: every read-only investigation path was denied.", findings: [] } }));',
    '} else if (argv.includes("--output-schema")) {',
    '  if (process.env.FAKE_PROSE_FALLBACK === "1") {',
    '    process.stdout.write("Round 1 ended with:\\nVERDICT: REJECT\\n\\nNo issues remain.\\n\\nVERDICT: PASS\\n");',
    '  } else {',
    '    process.stdout.write(JSON.stringify({ output: { type: "review.result", verdict: "pass", summary: "Inspected diff for a.txt and new-module.mjs.", findings: [] } }));',
    '  }',
    '} else if (argv.includes("--no-ptc")) {',
    '  process.stdout.write("OK\\n");',
    '} else {',
    '  process.stdout.write("MISSING_NO_PTC\\n");',
    '}',
  ].join('\n'), { mode: 0o755 });

  const repo = initRepo(mkTmp('ag-h2-repo-'));
  fs.writeFileSync(path.join(repo, 'new-module.mjs'), 'export const UNTRACKED_SENTINEL = 42;\n');
  const prevHome = process.env.HOME;
  const prevStrict = process.env.MINIMAX_STRICT_NO_PTC;
  const prevFallback = process.env.MINIMAX_REVIEW_DIFF_FALLBACK;
  const prevDepth = process.env.BRAIN_AUDITOR_DEPTH;
  const prevOrigin = process.env.DUAL_BRAIN_ORIGIN;
  const prevProse = process.env.FAKE_PROSE_FALLBACK;
  process.env.HOME = home;
  delete process.env.MINIMAX_STRICT_NO_PTC;
  delete process.env.MINIMAX_REVIEW_DIFF_FALLBACK;
  delete process.env.BRAIN_AUDITOR_DEPTH;
  delete process.env.DUAL_BRAIN_ORIGIN;
  delete process.env.FAKE_PROSE_FALLBACK;
  try {
    const adapters = await import('../src/brain/adapters.mjs');
    const { defaultPolicy } = await import('../src/brain/policy.mjs');
    const spec = defaultPolicy().adapters.minimax;

    const execOut = await adapters.invokeAdapter('minimax', spec, {
      mode: 'execute',
      root: repo,
      prompt: 'Echo ok',
      tier: 'standard',
    });
    assert.match(execOut, /^OK$/);

    const auditOut = await adapters.invokeAdapter('minimax', spec, {
      mode: 'audit',
      root: repo,
      prompt: 'Independent cross-family read-only audit (CLEAN-ROOM SILO). Inspect the diff.',
      tier: 'standard',
    });
    assert.match(auditOut, /VERDICT: PASS\s*$/);

    const calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(calls.length, 3, 'execute + blocked review + diff-file --no-ptc fallback');
    assert.ok(calls[0].argv.includes('--no-ptc'), 'execute mode must pass --no-ptc');
    assert.ok(calls[1].argv.includes('review'), 'default audit tries review first');
    assert.ok(calls[2].argv.includes('--no-ptc'), 'fallback audit must pass --no-ptc');
    assert.ok(calls[2].argv.includes('--output-schema'), 'F1 (I2): fallback audit must request structured review.result JSON');
    assert.ok(!calls[2].argv.includes('review'), 'fallback audit must use mcode exec, not review');
    const cwdIdx = calls[2].argv.indexOf('--cwd');
    assert.notEqual(calls[2].argv[cwdIdx + 1], repo, 'P1-1: fallback audit must run in an isolated clean-room cwd, not repo root');
    assert.match(calls[2].stdin, /hello world/, 'fallback audit prompt must carry unified diff');
    assert.match(calls[2].stdin, /UNTRACKED_SENTINEL/, 'P1-3: fallback audit prompt must include untracked file contents');

    // Direct diff-file mode skips review completely
    process.env.MINIMAX_REVIEW_DIFF_FALLBACK = '1';
    const directOut = await adapters.invokeAdapter('minimax', spec, {
      mode: 'audit',
      root: repo,
      prompt: 'Independent cross-family read-only audit (CLEAN-ROOM SILO). Inspect the diff.',
      tier: 'standard',
    });
    assert.match(directOut, /VERDICT: PASS\s*$/);

    // F1 (I2): raw prose with quoted VERDICT lines in fallback MUST normalize to UNPARSED
    process.env.FAKE_PROSE_FALLBACK = '1';
    const proseOut = await adapters.invokeAdapter('minimax', spec, {
      mode: 'audit',
      root: repo,
      prompt: 'Independent cross-family read-only audit (CLEAN-ROOM SILO). Inspect the diff.',
      tier: 'standard',
    });
    assert.match(proseOut, /VERDICT: UNPARSED\s*$/, 'prose fallback must never emit PASS or REJECT');

    const calls2 = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(calls2.length, 5, 'direct diff-file fallbacks must skip review');
    assert.ok(calls2[3].argv.includes('--no-ptc'));
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevStrict === undefined) delete process.env.MINIMAX_STRICT_NO_PTC; else process.env.MINIMAX_STRICT_NO_PTC = prevStrict;
    if (prevFallback === undefined) delete process.env.MINIMAX_REVIEW_DIFF_FALLBACK; else process.env.MINIMAX_REVIEW_DIFF_FALLBACK = prevFallback;
    if (prevDepth === undefined) delete process.env.BRAIN_AUDITOR_DEPTH; else process.env.BRAIN_AUDITOR_DEPTH = prevDepth;
    if (prevOrigin === undefined) delete process.env.DUAL_BRAIN_ORIGIN; else process.env.DUAL_BRAIN_ORIGIN = prevOrigin;
    if (prevProse === undefined) delete process.env.FAKE_PROSE_FALLBACK; else process.env.FAKE_PROSE_FALLBACK = prevProse;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('H3: Turn-0 preflight detects beta.ptc: true + MINIMAX_STRICT_NO_PTC !== "0" in context & pretool', () => {
  const home = mkTmp('ag-h3-home-');
  const minimaxDir = path.join(home, '.minimax');
  fs.mkdirSync(minimaxDir, { recursive: true });
  const cfgPath = path.join(minimaxDir, 'config.yaml');
  fs.writeFileSync(cfgPath, 'defaultModel: minimax/MiniMax-M4\nbeta:\n  ptc: true\n');

  const env = { ...process.env, HOME: home, AGENT_GOVERNOR_ROOT: ROOT };
  delete env.MINIMAX_STRICT_NO_PTC;

  const ctxConflict = spawnSync(process.execPath, [HOOK, 'context'], {
    input: '{}',
    encoding: 'utf8',
    env,
  });
  assert.equal(ctxConflict.status, 0);
  assert.match(ctxConflict.stdout, /PTC CONFLICT/i);
  assert.match(ctxConflict.stdout, /beta\.ptc:\s*false/i);

  const preConflict = spawnSync(process.execPath, [HOOK, 'pretool'], {
    input: JSON.stringify({ session_id: 's1', tool_name: 'run_code', tool_input: { code: 'return 1;' } }),
    encoding: 'utf8',
    env,
  });
  assert.equal(preConflict.status, 2);
  assert.match(preConflict.stderr, /beta\.ptc:\s*true/i);

  // Flow-style YAML (P2-2) must also be detected
  fs.writeFileSync(cfgPath, 'defaultModel: minimax/MiniMax-M4\nbeta: { ptc: true }\n');
  const ctxFlow = spawnSync(process.execPath, [HOOK, 'context'], {
    input: '{}',
    encoding: 'utf8',
    env,
  });
  assert.equal(ctxFlow.status, 0);
  assert.match(ctxFlow.stdout, /PTC CONFLICT/i);

  // Fixing config.yaml clears the Turn-0 warning
  fs.writeFileSync(cfgPath, 'defaultModel: minimax/MiniMax-M4\nbeta:\n  ptc: false\n');
  const ctxClean = spawnSync(process.execPath, [HOOK, 'context'], {
    input: '{}',
    encoding: 'utf8',
    env,
  });
  assert.equal(ctxClean.status, 0);
  assert.doesNotMatch(ctxClean.stdout, /PTC CONFLICT/i);
  fs.rmSync(home, { recursive: true, force: true });
});

test('H4 (#loop-002): mechanical 2-round Round Cap freezes after 2 rejected rounds and emits 3-option card', async () => {
  const st = await import('../src/hooks/brain-coordinator-state.mjs');
  assert.equal(st.MAX_AUDIT_ROUNDS, 2);
  const state = st.defaultState();
  assert.equal(st.isRoundCapFrozen(state), false);

  st.recordAuditRound(state, { verdict: 'veto', revision: 'rev-1' });
  assert.equal(state.roundCap.rejectedRounds, 1);
  assert.equal(st.isRoundCapFrozen(state), false);

  st.recordAuditRound(state, { verdict: 'veto', revision: 'rev-2' });
  assert.equal(state.roundCap.rejectedRounds, 2);
  assert.equal(st.isRoundCapFrozen(state), true);

  const card = st.buildRoundCapEscalationCard(state);
  assert.equal(card.frozen, true);
  assert.equal(card.options.length, 3);
  assert.match(card.summary, /Round Cap/i);

  // A PASS resets the counter and unfreezes
  st.recordAuditRound(state, { verdict: 'vote', revision: 'rev-3' });
  assert.equal(state.roundCap.rejectedRounds, 0);
  assert.equal(st.isRoundCapFrozen(state), false);

  // P1-2 enforcement: commit-guard freezes file writes and stop-guard emits 3-option card when roundCap.frozen === true
  const stateDir = mkTmp('ag-h4-state-');
  const convId = 'roundcap-conv';
  const frozenState = st.defaultState();
  st.recordAuditRound(frozenState, { verdict: 'veto', revision: 'rev-1' });
  st.recordAuditRound(frozenState, { verdict: 'veto', revision: 'rev-2' });
  fs.writeFileSync(path.join(stateDir, `${convId}.json`), JSON.stringify(frozenState));
  const guardEnv = { ...process.env, AGENT_GOVERNOR_STATE_DIR: stateDir };
  delete guardEnv.BRAIN_AUDITOR_DEPTH;
  delete guardEnv.DUAL_BRAIN_ORIGIN;
  const commitGuard = path.join(ROOT, 'src', 'hooks', 'brain-coordinator-commit-guard.mjs');
  const stopGuard = path.join(ROOT, 'src', 'hooks', 'brain-coordinator-stop-guard.mjs');
  const cgRes = spawnSync(process.execPath, [commitGuard], {
    input: JSON.stringify({ conversationId: convId, cwd: ROOT, toolCall: { name: 'edit_file', args: { Path: path.join(ROOT, 'src', 'index.mjs') } } }),
    encoding: 'utf8',
    env: guardEnv,
  });
  assert.equal(cgRes.status, 0);
  const cgOut = JSON.parse(cgRes.stdout);
  assert.equal(cgOut.decision, 'force_ask');
  assert.match(cgOut.reason, /ROUND CAP/i);

  const sgRes = spawnSync(process.execPath, [stopGuard], {
    input: JSON.stringify({ conversationId: convId, cwd: ROOT, terminationReason: 'NO_TOOL_CALL', fullyIdle: true }),
    encoding: 'utf8',
    env: guardEnv,
  });
  assert.equal(sgRes.status, 0);
  const sgOut = JSON.parse(sgRes.stdout);
  assert.equal(sgOut.decision, 'continue');
  assert.match(sgOut.reason, /ROUND CAP/i);
  assert.match(sgOut.reason, /1\).*2\).*3\)/);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('H5: agent-governor brain use-executor switches executor, rotates same-family auditor, and blocks PTC conflict', () => {
  const home = mkTmp('ag-h5-home-');
  const govHome = path.join(home, '.agent-governor');
  const minimaxDir = path.join(home, '.minimax');
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(govHome, { recursive: true });
  fs.mkdirSync(minimaxDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  for (const bin of ['mcode', 'codex', 'dsh']) {
    fs.writeFileSync(path.join(binDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
    version: 2,
    activeAdapters: ['antigravity', 'codex', 'dsh', 'mistral-vibe', 'minimax'],
    roles: { executor: 'antigravity', auditor: 'minimax', arbiter: 'dsh' },
  }));
  const cfgPath = path.join(minimaxDir, 'config.yaml');
  fs.writeFileSync(cfgPath, 'beta:\n  ptc: true\n');

  const env = { ...process.env, HOME: home, AGENT_GOVERNOR_HOME: govHome };
  delete env.MINIMAX_STRICT_NO_PTC;

  // Read-only adapter rejected
  const ro = spawnSync(process.execPath, [CLI, 'brain', 'use-executor', 'mistral-vibe'], { encoding: 'utf8', env });
  assert.notEqual(ro.status, 0);

  // PTC conflict blocks switching to minimax by default
  const blocked = spawnSync(process.execPath, [CLI, 'brain', 'use-executor', 'minimax'], { encoding: 'utf8', env });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr + blocked.stdout, /PTC_CONFLICT|beta\.ptc/i);

  // Clearing beta.ptc lets switch succeed and auto-rotates same-family auditor away from minimax
  fs.writeFileSync(cfgPath, 'beta:\n  ptc: false\n');
  const ok = spawnSync(process.execPath, [CLI, 'brain', 'use-executor', 'minimax'], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.switchedTo, 'minimax');
  assert.equal(parsed.previousExecutor, 'antigravity');
  assert.ok(parsed.roles.auditor.id, 'P2-1: auditor.id must be non-null');
  assert.notEqual(parsed.roles.auditor.id, 'minimax');
  assert.notEqual(parsed.roles.auditor.spec.family, 'minimax');
  assert.equal(parsed.contract.supportsNoPtc, true);
  assert.ok(parsed.briefing.length > 0);

  const saved = JSON.parse(fs.readFileSync(path.join(govHome, 'policy.json'), 'utf8'));
  assert.equal(saved.roles.executor, 'minimax');
  assert.notEqual(saved.roles.auditor, 'minimax');

  // P1-4: refuses to persist when no independent cross-family auditor is available
  fs.writeFileSync(path.join(govHome, 'policy.json'), JSON.stringify({
    version: 2,
    activeAdapters: ['minimax'],
    roles: { executor: 'antigravity', auditor: 'minimax', arbiter: 'dsh' },
  }));
  const noAud = spawnSync(process.execPath, [CLI, 'brain', 'use-executor', 'minimax'], { encoding: 'utf8', env });
  assert.notEqual(noAud.status, 0);
  assert.match(noAud.stderr + noAud.stdout, /NO_INDEPENDENT_AUDITOR/);
  const unchanged = JSON.parse(fs.readFileSync(path.join(govHome, 'policy.json'), 'utf8'));
  assert.equal(unchanged.roles.executor, 'antigravity', 'policy.json must not change on failed quorum check');

  fs.rmSync(home, { recursive: true, force: true });
});
