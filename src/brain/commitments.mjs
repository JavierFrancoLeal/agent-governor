/**
 * @forensic-contract
 * @id AG-CMT-001
 * @origin brain-coordinator-open-loops
 * @invariant openCount === totalCreated - totalDone - totalDropped; append-only 0600 JSONL; zero external deps
 * @blast-radius pure-fs-governor-home, zero-network, no-shell
 * @golden-test typeof getCommitmentsSummary === "function" -> true
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveGovernorHome } from './health.mjs';

export const DEFAULT_COMMITMENTS_PATH = join(resolveGovernorHome(), 'commitments.jsonl');

function sanitizeId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) throw new Error('Commitment id must be non-empty');
  return cleaned;
}

export function readCommitmentEvents(ledgerPath = DEFAULT_COMMITMENTS_PATH) {
  if (!existsSync(ledgerPath)) return [];
  const raw = readFileSync(ledgerPath, 'utf8');
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed);
      }
    } catch {
      // Skip malformed line without crashing reader
    }
  }
  return events;
}

export function getCommitmentsSummary(ledgerPath = DEFAULT_COMMITMENTS_PATH) {
  const events = readCommitmentEvents(ledgerPath);
  const byId = new Map();
  let totalCreated = 0;
  let totalDone = 0;
  let totalDropped = 0;

  for (const ev of events) {
    if (ev.type === 'OPEN' && ev.id) {
      const id = String(ev.id);
      if (!byId.has(id)) {
        totalCreated += 1;
        byId.set(id, {
          id,
          title: String(ev.title || id),
          owner: String(ev.owner || 'agent'),
          verify: String(ev.verify || ''),
          status: 'OPEN',
          createdAt: ev.createdAt || null,
          closedAt: null,
          evidence: '',
        });
      }
    } else if (ev.type === 'CLOSE' && ev.id) {
      const id = String(ev.id);
      const item = byId.get(id);
      const nextStatus = ev.status === 'DROPPED' ? 'DROPPED' : 'DONE';
      if (item && item.status === 'OPEN') {
        item.status = nextStatus;
        item.closedAt = ev.closedAt || null;
        item.evidence = String(ev.evidence || '');
        if (nextStatus === 'DONE') totalDone += 1;
        else totalDropped += 1;
      }
    }
  }

  const all = [...byId.values()];
  const open = all.filter(c => c.status === 'OPEN');
  return {
    ledgerPath,
    totalCreated,
    totalDone,
    totalDropped,
    openCount: open.length,
    conservationOk: open.length === totalCreated - totalDone - totalDropped,
    open,
    all,
  };
}

export function addCommitment({ id, title, owner = 'agent', verify = '' }, ledgerPath = DEFAULT_COMMITMENTS_PATH) {
  const safeId = sanitizeId(id || title?.slice(0, 32));
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('Commitment title must be non-empty');
  const existing = getCommitmentsSummary(ledgerPath).all.find(c => c.id === safeId);
  if (existing) {
    if (existing.status === 'OPEN') {
      return { added: false, duplicate: true, commitment: existing };
    }
    throw new Error(`Commitment id already exists with status ${existing.status}: ${safeId}`);
  }
  mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const record = {
    type: 'OPEN',
    id: safeId,
    title: cleanTitle,
    owner: String(owner || 'agent').trim(),
    verify: String(verify || '').trim(),
    createdAt: new Date().toISOString(),
  };
  appendFileSync(ledgerPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
  return { added: true, duplicate: false, commitment: { ...record, status: 'OPEN' } };
}

export function closeCommitment(id, status = 'DONE', evidence = '', ledgerPath = DEFAULT_COMMITMENTS_PATH) {
  const safeId = sanitizeId(id);
  const normalizedStatus = String(status || 'DONE').toUpperCase() === 'DROPPED' ? 'DROPPED' : 'DONE';
  const summary = getCommitmentsSummary(ledgerPath);
  const openItem = summary.open.find(c => c.id === safeId);
  if (!openItem) {
    throw new Error(`No OPEN commitment found with id: ${safeId}`);
  }
  mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const record = {
    type: 'CLOSE',
    id: safeId,
    status: normalizedStatus,
    evidence: String(evidence || '').trim(),
    closedAt: new Date().toISOString(),
  };
  appendFileSync(ledgerPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
  return { closed: true, id: safeId, status: normalizedStatus, evidence: record.evidence };
}

export function formatOpenLoopsHint(ledgerPath = DEFAULT_COMMITMENTS_PATH, { maxItems = 6 } = {}) {
  const summary = getCommitmentsSummary(ledgerPath);
  if (summary.openCount === 0) return '';
  const shown = summary.open
    .slice(0, maxItems)
    .map(c => `#${c.id}: ${c.title.slice(0, 72)}`)
    .join(' | ');
  const more = summary.openCount > maxItems ? ` (+${summary.openCount - maxItems} more)` : '';
  return `[OPEN LOOPS (${summary.openCount})] ${shown}${more} — close via \`agent-governor brain commitments done|drop <id>\`.`;
}
