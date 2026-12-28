import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { acquireSessionWriter, acquireWriter, lockStatus, releaseSessionStep, releaseWriter, sessionTokenFor } from '../src/brain/coordinator.mjs';

const DEAD_PID = 999991;

function initRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-reclaim-'));
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'init\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return dir;
}

function seedLock(repo, { owner = 'MINIMAX', sessionId = 'sess-dead', pid = DEAD_PID, pidKind = 'host', ageMs = 20 * 60 * 1000, refs = [] } = {}) {
  const coordDir = path.join(repo, '.git', 'brain-coordinator');
  const lockDir = path.join(coordDir, 'writer.lock');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const token = sessionTokenFor(owner, sessionId);
  const ts = new Date(Date.now() - ageMs);
  const ticketPath = path.join(lockDir, token);
  const ticketBody = { owner, app: 'minimax', sessionId, pid, writerEpoch: 1, createdAt: ts.toISOString() };
  if (pidKind) ticketBody.pidKind = pidKind;
  fs.writeFileSync(
    ticketPath,
    JSON.stringify(ticketBody),
    { mode: 0o600 },
  );
  fs.utimesSync(ticketPath, ts, ts);
  for (let i = 0; i < refs.length; i += 1) {
    const r = refs[i];
    const refPath = path.join(lockDir, `ref-dead00000000000000000${i}`);
    if (typeof r === 'string') {
      fs.writeFileSync(refPath, r, { mode: 0o600 });
    } else {
      const rTs = new Date(Date.now() - (r.ageMs ?? ageMs));
      const refBody = { stepId: `s-${i}`, pid: r.pid, at: rTs.getTime() };
      const rKind = 'pidKind' in r ? r.pidKind : pidKind;
      if (rKind) refBody.pidKind = rKind;
      fs.writeFileSync(refPath, JSON.stringify(refBody), { mode: 0o600 });
      fs.utimesSync(refPath, rTs, rTs);
    }
  }
  return { coordDir, lockDir, token };
}

test('AR1: auto-reclaims stale lock by default when refs===0, host PID is dead (ESRCH), and older than grace period', () => {
  const repo = initRepo();
  try {
    const { coordDir, token } = seedLock(repo, {
      pid: DEAD_PID,
      ageMs: 15 * 60 * 1000,
      refs: [],
    });

    const rel = acquireSessionWriter(repo, { owner: 'GEMINI', app: 'antigravity', sessionId: 'sess-new', stepId: 'step-1' });
    try {
      const st = lockStatus(repo);
      assert.equal(st.owner, 'GEMINI');
      assert.equal(st.sessionId, 'sess-new');

      const logPath = path.join(coordDir, 'lock-reclaims.jsonl');
      assert.equal(fs.existsSync(logPath), true, 'auto-reclaim must leave an audit trail in lock-reclaims.jsonl');
      const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(entries.length, 1);
      assert.equal(entries[0].reclaimedToken, token);
      assert.equal(entries[0].deadPid, DEAD_PID);
      assert.equal(entries[0].refCount, 0);
      assert.equal(entries[0].reclaimedBy.owner, 'GEMINI');
    } finally {
      rel();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR1b: I4 protection — unconditionally refuses auto-reclaim when active refs exist, even with BRAIN_LOCK_AUTO_RECLAIM=1', () => {
  const repo = initRepo();
  const prev = process.env.BRAIN_LOCK_AUTO_RECLAIM;
  try {
    seedLock(repo, {
      pid: DEAD_PID,
      ageMs: 15 * 60 * 1000,
      refs: [{ pid: DEAD_PID }, { pid: DEAD_PID - 1 }],
    });
    process.env.BRAIN_LOCK_AUTO_RECLAIM = '1';
    assert.throws(
      () => acquireSessionWriter(repo, { owner: 'GEMINI', app: 'antigravity', sessionId: 'sess-new', stepId: 'step-1' }),
      /Another writer holds/,
      'active refs must unconditionally fail closed under I4',
    );
  } finally {
    if (prev === undefined) delete process.env.BRAIN_LOCK_AUTO_RECLAIM;
    else process.env.BRAIN_LOCK_AUTO_RECLAIM = prev;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR2: refuses auto-reclaim when dead lock (refs===0) is younger than 10-minute grace window', () => {
  const repo = initRepo();
  try {
    seedLock(repo, { pid: DEAD_PID, ageMs: 60 * 1000, refs: [] });
    assert.throws(
      () => acquireSessionWriter(repo, { owner: 'GEMINI', app: 'antigravity', sessionId: 'sess-new', stepId: 'step-1' }),
      /Another writer holds/,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR3: refuses auto-reclaim when owner PID is dead and a delegated ref exists', () => {
  const repo = initRepo();
  try {
    seedLock(repo, { pid: DEAD_PID, ageMs: 20 * 60 * 1000, refs: [{ pid: process.pid }] });
    assert.throws(
      () => acquireWriter(repo, 'GEMINI'),
      /Another writer holds/,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR4: refuses auto-reclaim when owner PID is alive even if lock is older than 10 minutes', () => {
  const repo = initRepo();
  try {
    seedLock(repo, { pid: process.pid, ageMs: 60 * 60 * 1000 });
    assert.throws(
      () => acquireWriter(repo, 'GEMINI'),
      /Another writer holds/,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR5: fails closed (refuses auto-reclaim) when any ref file is corrupt or lacks a valid PID', () => {
  const repo = initRepo();
  try {
    seedLock(repo, { pid: DEAD_PID, ageMs: 20 * 60 * 1000, refs: ['{corrupt-json'] });
    assert.throws(
      () => acquireWriter(repo, 'GEMINI'),
      /Another writer holds/,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR6: hook lifecycle — short-lived PreToolUse child exits 0 while host parent stays alive, lock is NOT reclaimed even after 10 min', () => {
  const repo = initRepo();
  try {
    const coordUrl = new URL('../src/brain/coordinator.mjs', import.meta.url).href;
    const childScript = `
      import { acquireSessionWriter } from ${JSON.stringify(coordUrl)};
      acquireSessionWriter(${JSON.stringify(repo)}, {
        owner: 'MINIMAX',
        app: 'minimax',
        sessionId: 'sess-hook-live',
        stepId: 'step-long-cmd',
        holderPid: process.ppid,
        pidKind: 'host',
      });
      process.exit(0);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', childScript], { stdio: 'ignore' });

    // Age ticket to 20 minutes ago and remove ref to exercise the live host PID gate directly (non-vacuous)
    const lockDir = path.join(repo, '.git', 'brain-coordinator', 'writer.lock');
    const oldTs = new Date(Date.now() - 20 * 60 * 1000);
    for (const name of fs.readdirSync(lockDir)) {
      const fp = path.join(lockDir, name);
      if (name.startsWith('ref-')) {
        fs.unlinkSync(fp);
        continue;
      }
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      assert.equal(parsed.hostPid, process.pid, 'hook must record live parent hostPid');
      assert.equal(parsed.pidKind, 'host');
      if (parsed.createdAt) parsed.createdAt = oldTs.toISOString();
      fs.writeFileSync(fp, JSON.stringify(parsed), { mode: 0o600 });
      fs.utimesSync(fp, oldTs, oldTs);
    }

    assert.throws(
      () => acquireWriter(repo, 'GEMINI'),
      /Another writer holds/,
      'live host parent PID must protect in-flight turn from auto-reclaim',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR7: fails closed when holderPid is null (records pidKind: process with process.pid, refs===0) even after 60 minutes', () => {
  const repo = initRepo();
  try {
    const rel = acquireSessionWriter(repo, {
      owner: 'MINIMAX',
      app: 'minimax',
      sessionId: 'sess-null-pid',
      stepId: 'step-1',
      holderPid: null,
    });
    const lockDir = path.join(repo, '.git', 'brain-coordinator', 'writer.lock');
    const oldTs = new Date(Date.now() - 60 * 60 * 1000);
    for (const name of fs.readdirSync(lockDir)) {
      const fp = path.join(lockDir, name);
      if (name.startsWith('ref-')) {
        fs.unlinkSync(fp);
        continue;
      }
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      parsed.pid = DEAD_PID;
      if (parsed.createdAt) parsed.createdAt = oldTs.toISOString();
      fs.writeFileSync(fp, JSON.stringify(parsed), { mode: 0o600 });
      fs.utimesSync(fp, oldTs, oldTs);
    }
    const stBefore = lockStatus(repo);
    assert.equal(stBefore.pidKind, 'process');
    try {
      assert.throws(
        () => acquireWriter(repo, 'GEMINI'),
        /Another writer holds/,
      );
    } finally {
      releaseWriter(repo, rel.token, { expectedEpoch: rel.writerEpoch });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR8: atomic retirement cleans up retired lock directory and leaves zero writer.lock.reclaimed-* residue', () => {
  const repo = initRepo();
  try {
    const { coordDir } = seedLock(repo, { pid: DEAD_PID, ageMs: 25 * 60 * 1000, refs: [] });
    const rel = acquireWriter(repo, 'GEMINI');
    try {
      const entries = fs.readdirSync(coordDir);
      assert.equal(entries.some((e) => e.startsWith('writer.lock.reclaimed-')), false);
      assert.equal(entries.includes('lock-reclaims.jsonl'), true);
    } finally {
      rel();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR11: rolls back writer.lock and refuses reclaim if lock-reclaims.jsonl cannot be written (F2 regression)', () => {
  const repo = initRepo();
  try {
    const { coordDir, token } = seedLock(repo, { pid: DEAD_PID, ageMs: 25 * 60 * 1000, refs: [] });
    // Force EISDIR on appendFileSync
    fs.mkdirSync(path.join(coordDir, 'lock-reclaims.jsonl'), { mode: 0o700 });
    assert.throws(
      () => acquireWriter(repo, 'GEMINI'),
      /Another writer holds/,
      'reclaim must fail closed and roll back if audit log cannot be appended',
    );
    const st = lockStatus(repo);
    assert.equal(st.token, token, 'original writer.lock must be restored intact');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR9: fails closed on legacy locks or acquireWriter locks lacking pidKind: host (refs===0, F1/F3 regression)', () => {
  const repo = initRepo();
  try {
    seedLock(repo, { pid: DEAD_PID, pidKind: null, ageMs: 30 * 60 * 1000, refs: [] });
    assert.throws(
      () => acquireWriter(repo, 'GEMINI'),
      /Another writer holds/,
      'legacy/delegated locks without pidKind: host must never be auto-reclaimed',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR10: brain recover --writers-stopped succeeds on dead-PID lock', () => {
  const repo = initRepo();
  try {
    const { token } = seedLock(repo, { pid: DEAD_PID, pidKind: 'process', ageMs: 60 * 1000, refs: [] });
    const cliPath = new URL('../src/cli.mjs', import.meta.url).pathname;
    const out = execFileSync(
      process.execPath,
      [cliPath, 'brain', 'recover', token, '--writers-stopped'],
      { encoding: 'utf8', cwd: repo },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.recovered, token);
    assert.equal(lockStatus(repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR6b: minimax-dispatch.mjs pretool resolveHostPid() never mistakes the node runner for a host binary', () => {
  const repo = initRepo();
  try {
    const repoRoot = new URL('..', import.meta.url).pathname;
    const hookPath = new URL('../src/hooks/minimax-dispatch.mjs', import.meta.url).pathname;
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-wrapper-test',
      cwd: repo,
      tool_name: 'write',
      tool_input: { file_path: path.join(repo, 'b.txt'), content: 'hi\n' },
    });
    execFileSync(process.execPath, [hookPath, 'pretool'], {
      cwd: repo,
      input: payload,
      env: {
        ...process.env,
        AGENT_GOVERNOR_ROOT: repoRoot,
        MINIMAX_HOOKS_DATA: path.join(repo, '.minimax-hooks-data'),
        BRAIN_AUDITOR_READONLY: '0',
        BRAIN_AUDITOR_DEPTH: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const st = lockStatus(repo);
    assert.ok(st, 'pretool must acquire writer.lock');
    assert.notEqual(st.hostPid, process.pid, 'resolveHostPid must never mistake the node test runner for a known host binary');
    assert.equal(typeof st.pid, 'number', 'recorded pid must always be a valid integer');
    if (st.hostPid === undefined) assert.equal(st.pidKind, 'process');
    releaseWriter(repo, st.token, { expectedEpoch: st.writerEpoch, force: true });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR12: stale release closure from prior writerEpoch cannot release a lock re-acquired after releaseWriter', () => {
  const repo = initRepo();
  try {
    const staleRelease = acquireSessionWriter(repo, {
      owner: 'MINIMAX',
      app: 'minimax',
      sessionId: 'sess-epoch',
      stepId: 'step-same',
    });
    releaseWriter(repo, staleRelease.token, { expectedEpoch: staleRelease.writerEpoch });
    const freshRelease = acquireSessionWriter(repo, {
      owner: 'MINIMAX',
      app: 'minimax',
      sessionId: 'sess-epoch',
      stepId: 'step-same',
    });
    try {
      assert.equal(staleRelease(), false, 'stale release from older writerEpoch must be ignored');
      assert.equal(releaseWriter(repo, staleRelease.token), false, 'bare releaseWriter without expectedEpoch must refuse to release an epoch-fenced lock');
      assert.equal(releaseWriter(repo, staleRelease.token, { expectedEpoch: staleRelease.writerEpoch }), false, 'releaseWriter with old expectedEpoch must fail');
      const st = lockStatus(repo);
      assert.ok(st, 'fresh lock must remain held after stale release attempt');
      assert.equal(st.writerEpoch, freshRelease.writerEpoch);
    } finally {
      freshRelease();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR13: reentrant acquireSessionWriter calls with the same stepId reference-count the step ref (F1 regression)', () => {
  const repo = initRepo();
  try {
    const opts = { owner: 'MINIMAX', sessionId: 's1' };
    const finishFirst = acquireSessionWriter(repo, opts);
    const finishSecond = acquireSessionWriter(repo, opts);
    try {
      assert.equal(finishFirst(), true);
      assert.equal(finishFirst(), false, 'calling the same release closure twice must be a no-op');
      assert.throws(() => acquireWriter(repo, 'GEMINI'), /Another writer holds/, 'second acquisition must keep lock held');
    } finally {
      assert.equal(finishSecond(), true);
      assert.equal(finishSecond(), false);
    }
    assert.equal(lockStatus(repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR6c: minimax-dispatch.mjs pretool resolveHostPid() positively identifies known host binary (minimax-code) via PATH ps shim', () => {
  const repo = initRepo();
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-fakeps-'));
  try {
    const psShim = path.join(fakeBin, 'ps');
    fs.writeFileSync(psShim, '#!/bin/sh\necho "1 minimax-code"\n', { mode: 0o755 });
    const repoRoot = new URL('..', import.meta.url).pathname;
    const hookPath = new URL('../src/hooks/minimax-dispatch.mjs', import.meta.url).pathname;
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-positive-host',
      cwd: repo,
      tool_name: 'write',
      tool_input: { file_path: path.join(repo, 'c.txt'), content: 'ok\n' },
    });
    execFileSync(process.execPath, [hookPath, 'pretool'], {
      cwd: repo,
      input: payload,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH || ''}`,
        AGENT_GOVERNOR_ROOT: repoRoot,
        MINIMAX_HOOKS_DATA: path.join(repo, '.minimax-hooks-data'),
        BRAIN_AUDITOR_READONLY: '0',
        BRAIN_AUDITOR_DEPTH: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const st = lockStatus(repo);
    assert.ok(st, 'pretool must acquire writer.lock');
    assert.equal(st.hostPid, process.pid, 'positive mcode match must record parent hostPid');
    assert.notEqual(st.pid, process.pid, 'ticket pid must remain the short-lived hook pid so brain recover works while host is alive');
    assert.equal(st.pidKind, 'host', 'positive mcode match must set pidKind: host');
    releaseWriter(repo, st.token, { expectedEpoch: st.writerEpoch, force: true });
  } finally {
    fs.rmSync(fakeBin, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR14: releaseSessionStep independently honors ref.at and lease.at against notBefore even when fs mtime/ctime are older', () => {
  const repo = initRepo();
  try {
    const acquired = acquireSessionWriter(repo, { owner: 'MINIMAX', app: 'minimax', sessionId: 'sess-notbefore', stepId: 'step-nb', holderPid: process.pid, pidKind: 'host' });
    const lockDir = path.join(repo, '.git', 'brain-coordinator', 'writer.lock');
    const refName = fs.readdirSync(lockDir).find((f) => f.startsWith('ref-'));
    assert.ok(refName, 'step ref file must exist');
    const refPath = path.join(lockDir, refName);
    const refData = JSON.parse(fs.readFileSync(refPath, 'utf8'));
    const notBefore = Date.now() + 60_000;
    const oldTime = new Date(notBefore - 10_000);

    // Subcase 1: only ref.at >= notBefore (leases[0].at and fs mtime/ctime are older)
    refData.at = notBefore + 1;
    if (Array.isArray(refData.leases) && refData.leases[0]) refData.leases[0].at = notBefore - 10_000;
    fs.writeFileSync(refPath, JSON.stringify(refData));
    fs.utimesSync(refPath, oldTime, oldTime);
    assert.equal(
      releaseSessionStep(repo, 'MINIMAX', 'sess-notbefore', 'step-nb', { notBefore }),
      false,
      'must refuse release when ref.at >= notBefore even if lease.at and mtime/ctime are older'
    );

    // Subcase 2: only leases[0].at >= notBefore (ref.at and fs mtime/ctime are older)
    refData.at = notBefore - 10_000;
    if (Array.isArray(refData.leases) && refData.leases[0]) refData.leases[0].at = notBefore + 1;
    fs.writeFileSync(refPath, JSON.stringify(refData));
    fs.utimesSync(refPath, oldTime, oldTime);
    assert.equal(
      releaseSessionStep(repo, 'MINIMAX', 'sess-notbefore', 'step-nb', { notBefore }),
      false,
      'must refuse release when lease.at >= notBefore even if ref.at and mtime/ctime are older'
    );

    assert.ok(lockStatus(repo), 'writer.lock must still be held after refused releases');
    assert.equal(acquired(), true, 'original owner release closure must still release cleanly');
    assert.equal(lockStatus(repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('AR15: brain recover --writers-stopped unwedges abandoned dead-PID writer.lock.ctl.reap and stale writer.lock.ctl', () => {
  const repo = initRepo();
  try {
    const { token, coordDir } = seedLock(repo, { pid: DEAD_PID, pidKind: 'host', ageMs: 20 * 60 * 1000, refs: [] });
    const ctlPath = path.join(coordDir, 'writer.lock.ctl');
    const reapPath = `${ctlPath}.reap`;
    const oldTime = new Date(Date.now() - 60_000);
    fs.writeFileSync(ctlPath, String(DEAD_PID), { mode: 0o600 });
    fs.utimesSync(ctlPath, oldTime, oldTime);
    fs.writeFileSync(reapPath, String(DEAD_PID), { mode: 0o600 });
    fs.utimesSync(reapPath, oldTime, oldTime);

    const cliPath = new URL('../src/cli.mjs', import.meta.url).pathname;
    const out = execFileSync(process.execPath, [cliPath, 'brain', 'recover', token, '--writers-stopped'], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(out.trim()).recovered, token);
    assert.equal(lockStatus(repo), null);
    assert.equal(fs.existsSync(reapPath), false);
    assert.equal(fs.existsSync(ctlPath), false);

    // Also verify --control-lock --writers-stopped unwedges abandoned dead-PID .ctl + .reap with no ticket
    fs.writeFileSync(ctlPath, String(DEAD_PID), { mode: 0o600 });
    fs.utimesSync(ctlPath, oldTime, oldTime);
    fs.writeFileSync(reapPath, String(DEAD_PID), { mode: 0o600 });
    fs.utimesSync(reapPath, oldTime, oldTime);
    const outCtl = execFileSync(process.execPath, [cliPath, 'brain', 'recover', '--control-lock', '--writers-stopped'], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(outCtl.trim()).recoveredControlLock, true);
    assert.equal(fs.existsSync(reapPath), false);
    assert.equal(fs.existsSync(ctlPath), false);
    assert.equal(lockStatus(repo), null);

    // Also verify standalone stale file-based .ctl (with no .reap) reports recoveredControlLock: true
    fs.writeFileSync(ctlPath, String(DEAD_PID), { mode: 0o600 });
    fs.utimesSync(ctlPath, oldTime, oldTime);
    const outStandalone = execFileSync(process.execPath, [cliPath, 'brain', 'recover', '--control-lock', '--writers-stopped'], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(outStandalone.trim()).recoveredControlLock, true);
    assert.equal(fs.existsSync(ctlPath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
