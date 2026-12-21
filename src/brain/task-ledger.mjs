/**
 * @forensic-contract
 * @id GOV-LEDGER-001
 * @origin CoDesigned-With-Founder-Codex-DSH (Fase-0-Chronological-Task-Ledger)
 * @invariant Append-only, SHA-256 hash-chained chronological per-task event ledger (0 LLM tokens) capturing taskId, worktree, baseRevision, candidateHash, writerEpoch, policyVersion, actor, family, gate decisions, audit verdicts, and human close events with deterministic tamper detection.
 * @blast-radius local-fs, zero-network
 * @golden-test verifyTaskLedgerChain(ledgerPath).valid -> true
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const TASK_LEDGER_SCHEMA_VERSION = 'task-ledger.v1';

const GENESIS_HASH = '0'.repeat(64);

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function withLedgerLock(ledgerPath, fn) {
  mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const lockDir = `${ledgerPath}.lock`;
  const token = randomUUID();
  const ownerName = `owner.${token}`;
  const ownerFile = join(lockDir, ownerName);
  const tmpOwner = `${ledgerPath}.owner.${token}`;
  const deadline = Date.now() + 2000;
  let locked = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const dirIno = statSync(lockDir).ino;
      writeFileSync(tmpOwner, JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: 'wx' });
      try {
        renameSync(tmpOwner, ownerFile);
      } catch (renameErr) {
        try { unlinkSync(tmpOwner); } catch {}
        throw renameErr;
      }
      const curEntries = readdirSync(lockDir);
      if (statSync(lockDir).ino !== dirIno || curEntries.length !== 1 || curEntries[0] !== ownerName) {
        try { unlinkSync(ownerFile); } catch {}
        sleepSync(8);
        continue;
      }
      locked = true;
      break;
    } catch (err) {
      try { unlinkSync(tmpOwner); } catch {}
      if (err.code === 'ENOENT') {
        sleepSync(8);
        continue;
      }
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 5000) {
          const entries = readdirSync(lockDir);
          if (entries.length === 0) {
            try { rmdirSync(lockDir); continue; } catch {}
          } else {
            let anyAlive = false;
            const deadFiles = [];
            for (const name of entries) {
              const p = join(lockDir, name);
              let raw;
              try {
                raw = readFileSync(p, 'utf8');
              } catch (readErr) {
                if (readErr?.code !== 'ENOENT') anyAlive = true;
                continue;
              }
              try {
                const meta = JSON.parse(raw);
                if (isPidAlive(meta?.pid)) {
                  anyAlive = true;
                } else {
                  deadFiles.push(p);
                }
              } catch {
                deadFiles.push(p);
              }
            }
            if (!anyAlive && deadFiles.length > 0) {
              let removedAny = false;
              for (const p of deadFiles) {
                try { unlinkSync(p); removedAny = true; } catch {}
              }
              if (removedAny) {
                try { rmdirSync(lockDir); continue; } catch {}
              }
            }
          }
        }
      } catch {}
      sleepSync(8);
    }
  }
  if (!locked) throw new Error('Timed out waiting for task ledger lock');
  try {
    return fn();
  } finally {
    try { unlinkSync(ownerFile); } catch {}
    try { rmdirSync(lockDir); } catch {}
  }
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function hashEntry(payload) {
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

function readRawLines(ledgerPath) {
  if (!ledgerPath || !existsSync(ledgerPath)) return [];
  return readFileSync(ledgerPath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
}

export function appendTaskEvent(
  ledgerPath,
  {
    taskId = '',
    worktree = '',
    baseRevision = '',
    candidateHash = '',
    writerEpoch = undefined,
    policyVersion = 2,
    actor = '',
    family = '',
    eventType = 'EVENT',
    decision = '',
    verdict = '',
    reason = '',
    durationMs = null,
    meta = null,
    timestamp = new Date().toISOString(),
  } = {},
) {
  if (!ledgerPath) throw new Error('ledgerPath is required');
  return withLedgerLock(ledgerPath, () => {
    const lines = readRawLines(ledgerPath);
    const normalizedTaskId = String(taskId || '');
    const hasExplicitEpoch = writerEpoch !== undefined && writerEpoch !== null;
    let prevHash = GENESIS_HASH;
    let seq = 1;
    let prevMaxEpoch = 0;
    if (lines.length > 0) {
      let last;
      try {
        last = JSON.parse(lines[lines.length - 1]);
      } catch {
        throw new Error('LEDGER_CORRUPT_TAIL:invalid_json');
      }
      if (!last || typeof last !== 'object' || Array.isArray(last) || typeof last.entryHash !== 'string' || !last.entryHash) {
        throw new Error('LEDGER_CORRUPT_TAIL:missing_entry_hash');
      }
      prevHash = last.entryHash;
      seq = Number.isFinite(last.seq) ? last.seq + 1 : lines.length + 1;

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object') continue;
          if (!normalizedTaskId || parsed.taskId === normalizedTaskId) {
            if (Number.isFinite(parsed.writerEpoch) && parsed.writerEpoch > prevMaxEpoch) {
              prevMaxEpoch = parsed.writerEpoch;
            }
          }
        } catch {
          // Corrupt earlier lines are surfaced by verifyTaskLedgerChain
        }
      }
    }

    const normalizedEpoch = hasExplicitEpoch
      ? (Number.isFinite(writerEpoch) ? writerEpoch : 0)
      : prevMaxEpoch;
    if (hasExplicitEpoch && normalizedEpoch < prevMaxEpoch) {
      throw new Error(`STALE_WRITER_EPOCH:expected>=${prevMaxEpoch},got=${normalizedEpoch}`);
    }

    const body = {
      schemaVersion: TASK_LEDGER_SCHEMA_VERSION,
      seq,
      timestamp: String(timestamp),
      prevHash,
      taskId: normalizedTaskId,
      worktree: String(worktree || ''),
      baseRevision: String(baseRevision || ''),
      candidateHash: String(candidateHash || ''),
      writerEpoch: normalizedEpoch,
      policyVersion: Number.isFinite(policyVersion) ? policyVersion : 2,
      actor: String(actor || ''),
      family: String(family || ''),
      eventType: String(eventType || 'EVENT'),
      decision: String(decision || ''),
      verdict: String(verdict || ''),
      reason: String(reason || ''),
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
      meta: meta && typeof meta === 'object' ? meta : null,
    };

    const normalizedBody = JSON.parse(JSON.stringify(body));
    const entry = { ...normalizedBody, entryHash: hashEntry(normalizedBody) };
    appendFileSync(ledgerPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    return entry;
  });
}

export function readTaskLedger(ledgerPath, { taskId = '' } = {}) {
  const entries = [];
  for (const line of readRawLines(ledgerPath)) {
    try {
      const parsed = JSON.parse(line);
      if (!taskId || parsed.taskId === taskId) entries.push(parsed);
    } catch {
      // Skip unparseable lines here; verifyTaskLedgerChain reports corruption strictly.
    }
  }
  return entries;
}

export function verifyTaskLedgerChain(ledgerPath) {
  const lines = readRawLines(ledgerPath);
  if (lines.length === 0) return { valid: true, count: 0, error: null };

  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return { valid: false, count: i, error: `Corrupt JSON at line ${i + 1}` };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, count: i, error: `Non-object JSON entry at line ${i + 1}` };
    }
    if (parsed.prevHash !== expectedPrev) {
      return { valid: false, count: i, error: `Broken prevHash link at line ${i + 1}` };
    }
    const { entryHash, ...body } = parsed;
    const expectedHash = hashEntry(body);
    if (entryHash !== expectedHash) {
      return { valid: false, count: i, error: `Hash mismatch at line ${i + 1}` };
    }
    expectedPrev = entryHash;
  }

  return { valid: true, count: lines.length, error: null };
}

export function summarizeTaskTimeline(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  let latestCandidate = '';
  let maxWriterEpoch = 0;
  let gateDenials = 0;
  let reworks = 0;
  let closed = false;
  const writers = new Set();

  const CANDIDATE_EVENTS = new Set(['EXECUTE', 'REWORK', 'INTAKE', 'PLAN', 'COMMIT', 'CANDIDATE_CHANGED']);
  let lastCandidateIdx = -1;
  for (let i = 0; i < list.length; i += 1) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    if (e.candidateHash && CANDIDATE_EVENTS.has(e.eventType)) {
      if (e.eventType !== 'CANDIDATE_CHANGED' || e.candidateHash !== latestCandidate) {
        latestCandidate = e.candidateHash;
        lastCandidateIdx = i;
      }
    }
    if (Number.isFinite(e.writerEpoch) && e.writerEpoch > maxWriterEpoch) maxWriterEpoch = e.writerEpoch;
    if (e.eventType === 'EXECUTE' && e.actor) writers.add(e.actor);
    if (e.decision === 'deny' || e.decision === 'force_ask' || (e.decision === 'continue' && e.eventType === 'STOP_GATE')) gateDenials += 1;
    if (e.eventType === 'REWORK' || /^(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)$/i.test(String(e.verdict || ''))) reworks += 1;
    if (e.eventType === 'CLOSE' || e.eventType === 'ACCEPT') closed = true;
  }

  const verifiedFamilies = new Set();
  if (lastCandidateIdx === -1) {
    for (const e of list) {
      if (!e || typeof e !== 'object' || e.eventType !== 'AUDIT_VERDICT' || !e.candidateHash) continue;
      if (e.candidateHash !== latestCandidate) {
        latestCandidate = e.candidateHash;
        verifiedFamilies.clear();
      }
      if (/^(?:PASS|APPROVE|OK)$/i.test(String(e.verdict || '')) && e.family) {
        verifiedFamilies.add(e.family);
      } else if (/^(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)$/i.test(String(e.verdict || ''))) {
        verifiedFamilies.clear();
      }
    }
  } else {
    for (let i = lastCandidateIdx + 1; i < list.length; i += 1) {
      const e = list[i];
      if (!e || typeof e !== 'object') continue;
      if (e.eventType !== 'AUDIT_VERDICT') continue;
      if (!latestCandidate || e.candidateHash !== latestCandidate) continue;
      if (/^(?:PASS|APPROVE|OK)$/i.test(String(e.verdict || '')) && e.family) {
        verifiedFamilies.add(e.family);
      } else if (/^(?:REJECT|BLOCK|FAIL|REQUEST_CHANGES)$/i.test(String(e.verdict || ''))) {
        verifiedFamilies.clear();
      }
    }
  }

  return {
    totalEvents: list.length,
    latestCandidate,
    maxWriterEpoch,
    writers: [...writers],
    verifiedFamilies: [...verifiedFamilies],
    gateDenials,
    reworks,
    closed,
  };
}
