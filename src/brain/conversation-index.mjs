/**
 * @forensic-contract
 * @id AG-IDX-001
 * @origin brain-coordinator-layer3-conversation-index
 * @invariant Zero-dependency local SQLite/FTS5 index over redacted trasunto-conversation-v1 exports; parameterized SQL only, 0600 DB permissions, safe FTS5 query escaping, incremental mtime/size/sha256 sync, and bounded router memory recall
 * @blast-radius local-fs, zero-network, no-shell
 * @golden-test typeof sanitizeFtsQuery === "function" -> true
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveGovernorHome } from './health.mjs';

export const CONVERSATION_INDEX_SCHEMA_VERSION = 'conversation-index-v1';
export const DEFAULT_EXPORTS_DIR = join(homedir(), '.trasunto', 'exports');
export const DEFAULT_INDEX_DB_PATH = join(resolveGovernorHome(), 'conversations-fts.sqlite');

const require = createRequire(import.meta.url);
let cachedSqliteMod = undefined;

function getSqliteModule() {
  if (cachedSqliteMod !== undefined) return cachedSqliteMod;
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedSqliteMod = mod;
      return cachedSqliteMod;
    }
  } catch {
    // Node < 22.5 or sqlite disabled
  }
  cachedSqliteMod = null;
  return null;
}

const SECRET_PATTERNS = [
  [/([a-z][a-z0-9+.-]*:\/\/)([^\s/]+)@/gi, '$1<REDACTED>@'],
  [/([?&](?:[a-z0-9_]*(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|id[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|signature|token|secret|password|passwd|key|auth)|accessKeyId|X-Amz-Signature)=)[^&\s]+/gi, '$1<REDACTED>'],
  [/("(?:[a-z0-9_]*(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|id[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd))"\s*:\s*")(?:\\.|[^"\\])*(")/gi, '$1<REDACTED>$2'],
  [/(\b(?:[A-Z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|CLIENT_SECRET|ID_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*)\s*=\s*")(?:\\.|[^"\\])*(")/gi, '$1<REDACTED>$2'],
  [/(\b(?:[A-Z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|CLIENT_SECRET|ID_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*)\s*=\s*')(?:\\.|[^'\\])*(')/gi, '$1<REDACTED>$2'],
  [/(Authorization\s*:\s*(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<REDACTED>'],
  [/(x-api-key\s*:\s*)[^\s,;]+/gi, '$1<REDACTED>'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<REDACTED>'],
  [/(\b(?:[A-Z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|CLIENT_SECRET|ID_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*)\s*=\s*)[^\s"';&]+/gi, '$1<REDACTED>'],
  [/\b(?:AKIA[0-9A-Z]{16}|sk[-_](?:live_|test_)?[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|glpat-[a-zA-Z0-9_-]{16,}|npm_[a-zA-Z0-9]{20,}|hf_[a-zA-Z0-9]{20,}|AIza[a-zA-Z0-9_-]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '<REDACTED>'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, '<REDACTED_PRIVATE_KEY>'],
];

const ALLOWED_INDEX_TABLES = new Set([
  'index_meta',
  'file_manifest',
  'sessions',
  'messages',
  'messages_fts',
  'messages_fts_data',
  'messages_fts_idx',
  'messages_fts_content',
  'messages_fts_docsize',
  'messages_fts_config',
]);

function assertOwnedOrEmptyDb(db, dbPath) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => String(r.name));
  for (const name of tables) {
    if (!ALLOWED_INDEX_TABLES.has(name)) {
      throw new Error(`REFUSED_FOREIGN_SQLITE_DB: ${dbPath} (unexpected table: ${name})`);
    }
  }
  if (tables.length > 0) {
    if (!tables.includes('index_meta')) {
      throw new Error(`REFUSED_FOREIGN_SQLITE_DB: ${dbPath} (missing index_meta ownership marker)`);
    }
    const meta = db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get();
    if (!meta || meta.value !== CONVERSATION_INDEX_SCHEMA_VERSION) {
      throw new Error(`REFUSED_FOREIGN_SQLITE_DB: ${dbPath} (schema_version=${meta?.value ?? 'missing'})`);
    }
  }
  return tables;
}

const FTS_RESERVED_OPERATORS = new Set(['AND', 'OR', 'NOT', 'NEAR']);

export function redactIndexText(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

export function sanitizeFtsQuery(raw, { mode = 'all' } = {}) {
  const tokens = String(raw || '')
    .split(/[^\p{L}\p{N}_]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !FTS_RESERVED_OPERATORS.has(t));
  if (tokens.length === 0) return '';
  const unique = [...new Set(tokens)].slice(0, 16);
  const joiner = mode === 'any' ? ' OR ' : ' ';
  return unique.map((t) => `"${t}"`).join(joiner);
}

function tightenDbPermissions(dbPath) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      try {
        chmodSync(p, 0o600);
      } catch {
        // best effort on filesystems without POSIX modes
      }
    }
  }
}

function openIndexDb(dbPath, { readonly = false } = {}) {
  const sqlite = getSqliteModule();
  if (!sqlite) {
    throw new Error('SQLITE_UNAVAILABLE: node:sqlite requires Node.js >= 22.5.0');
  }
  if (readonly) {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    assertOwnedOrEmptyDb(db, dbPath);
  } catch (err) {
    db.close();
    throw err;
  }
  db.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE IF NOT EXISTS index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file_manifest (
      source_path TEXT PRIMARY KEY,
      source_mtime_ms REAL NOT NULL,
      source_size INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      session_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      canonical_session_id TEXT PRIMARY KEY,
      source_harness TEXT NOT NULL,
      raw_session_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_mtime_ms REAL NOT NULL,
      source_size INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      cwd TEXT,
      started_at TEXT,
      message_count INTEGER NOT NULL,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      canonical_session_id TEXT NOT NULL,
      source_harness TEXT NOT NULL,
      msg_idx INTEGER NOT NULL,
      role TEXT NOT NULL,
      timestamp TEXT,
      cwd TEXT,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(canonical_session_id);
    CREATE INDEX IF NOT EXISTS idx_messages_harness_role ON messages(source_harness, role);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      canonical_session_id,
      source_harness,
      role,
      cwd,
      text,
      content='messages',
      content_rowid='id',
      tokenize='unicode61'
    );
  `);
  db.prepare('INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)').run(
    'schema_version',
    CONVERSATION_INDEX_SCHEMA_VERSION,
  );
  tightenDbPermissions(dbPath);
  return db;
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function collectJsonlFiles(dir, out = [], scanErrors = [], depth = 0) {
  if (depth > 4) {
    scanErrors.push({ path: dir, error: 'SCAN_DEPTH_EXCEEDED' });
    return { files: out, scanErrors };
  }
  if (!dir) {
    if (depth === 0) scanErrors.push({ path: '', error: 'EXPORTS_DIR_EMPTY' });
    return { files: out, scanErrors };
  }
  if (!existsSync(dir)) {
    if (depth === 0) scanErrors.push({ path: dir, error: 'EXPORTS_DIR_NOT_FOUND' });
    return { files: out, scanErrors };
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    scanErrors.push({ path: dir, error: err.message });
    return { files: out, scanErrors };
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      scanErrors.push({ path: full, error: 'SYMLINK_SKIPPED' });
      continue;
    }
    if (ent.isDirectory()) {
      collectJsonlFiles(full, out, scanErrors, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      try {
        const st = statSync(full);
        out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
      } catch (err) {
        scanErrors.push({ path: full, error: err.message });
      }
    }
  }
  return { files: out, scanErrors };
}

function deleteSessionRows(db, canonicalSessionId) {
  const existingRows = db
    .prepare('SELECT id, canonical_session_id, source_harness, role, cwd, text FROM messages WHERE canonical_session_id = ?')
    .all(canonicalSessionId);
  const ftsDelete = db.prepare(
    "INSERT INTO messages_fts(messages_fts, rowid, canonical_session_id, source_harness, role, cwd, text) VALUES ('delete', ?, ?, ?, ?, ?, ?)",
  );
  for (const r of existingRows) {
    ftsDelete.run(r.id, r.canonical_session_id, r.source_harness, r.role, r.cwd || '', r.text);
  }
  db.prepare('DELETE FROM messages WHERE canonical_session_id = ?').run(canonicalSessionId);
  db.prepare('DELETE FROM sessions WHERE canonical_session_id = ?').run(canonicalSessionId);
}

function insertConversation(db, conv, { sourcePath = '', mtimeMs = 0, size = 0, contentHash = '', nowIso = new Date().toISOString() } = {}) {
  const canonicalId = String(conv.canonicalSessionId || '').trim();
  const harness = String(conv.sourceHarness || 'unknown').trim().toLowerCase();
  const rawId = String(conv.rawSessionId || canonicalId).trim();
  if (!canonicalId) return 0;

  deleteSessionRows(db, canonicalId);

  const cwd = conv.cwd ? String(conv.cwd) : '';
  const messages = Array.isArray(conv.messages) ? conv.messages : [];
  db.prepare(
    `INSERT INTO sessions (
      canonical_session_id, source_harness, raw_session_id, source_path,
      source_mtime_ms, source_size, content_hash, cwd, started_at, message_count, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    canonicalId,
    harness,
    rawId,
    sourcePath || String(conv.sourcePath || ''),
    mtimeMs,
    size,
    contentHash || sha256Text(JSON.stringify(conv)),
    cwd || null,
    conv.startedAt || null,
    messages.length,
    nowIso,
  );

  const msgInsert = db.prepare(
    'INSERT INTO messages (canonical_session_id, source_harness, msg_idx, role, timestamp, cwd, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const ftsInsert = db.prepare(
    'INSERT INTO messages_fts (rowid, canonical_session_id, source_harness, role, cwd, text) VALUES (?, ?, ?, ?, ?, ?)',
  );

  let inserted = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'unknown').trim().toLowerCase();
    const rawText = typeof m.text === 'string' ? m.text : String(m.text ?? '');
    const redacted = redactIndexText(rawText).trim();
    if (!redacted) continue;
    const rawIdx = Number(m.idx ?? i);
    const msgIdx = Number.isFinite(rawIdx) ? rawIdx : i;
    const ts = typeof m.timestamp === 'string' ? m.timestamp : null;
    const res = msgInsert.run(canonicalId, harness, msgIdx, role, ts, cwd, redacted);
    ftsInsert.run(res.lastInsertRowid, canonicalId, harness, role, cwd, redacted);
    inserted += 1;
  }
  return inserted;
}

export function indexConversations(conversations = [], { dbPath = DEFAULT_INDEX_DB_PATH } = {}) {
  const db = openIndexDb(dbPath);
  const nowIso = new Date().toISOString();
  let indexedSessions = 0;
  let indexedMessages = 0;
  try {
    db.exec('BEGIN');
    for (const conv of conversations) {
      if (!conv || typeof conv !== 'object' || !conv.canonicalSessionId) continue;
      indexedMessages += insertConversation(db, conv, { nowIso });
      indexedSessions += 1;
    }
    db.exec('COMMIT');
    tightenDbPermissions(dbPath);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
  return {
    ok: true,
    schemaVersion: CONVERSATION_INDEX_SCHEMA_VERSION,
    dbPath,
    indexedSessions,
    indexedMessages,
  };
}

export function buildConversationIndex({
  exportsDir = DEFAULT_EXPORTS_DIR,
  dbPath = DEFAULT_INDEX_DB_PATH,
  prune = false,
} = {}) {
  const db = openIndexDb(dbPath);
  const nowIso = new Date().toISOString();
  const { files, scanErrors } = collectJsonlFiles(exportsDir);
  // Reverse lexical order so highest source_path deterministically claims duplicate session IDs first.
  files.sort((a, b) => b.path.localeCompare(a.path));
  const livePaths = new Set(files.map((f) => f.path));

  let indexedSessions = 0;
  let skippedUnchanged = 0;
  let indexedMessages = 0;
  let prunedSessions = 0;
  const errors = [...scanErrors];

  try {
    const existingRows = db
      .prepare('SELECT canonical_session_id, source_path, source_mtime_ms, source_size, content_hash FROM sessions')
      .all();
    const manifestRows = db
      .prepare('SELECT source_path, source_mtime_ms, source_size, content_hash, session_count FROM file_manifest')
      .all();
    const manifestByPath = new Map(manifestRows.map((m) => [m.source_path, m]));
    const existingByPath = new Map();
    for (const r of existingRows) {
      if (!existingByPath.has(r.source_path)) existingByPath.set(r.source_path, []);
      existingByPath.get(r.source_path).push(r);
    }
    const touchedIds = new Set();
    const pendingFileRemovals = [];
    const upsertManifest = db.prepare(
      'INSERT OR REPLACE INTO file_manifest (source_path, source_mtime_ms, source_size, content_hash, session_count) VALUES (?, ?, ?, ?, ?)',
    );

    db.exec('BEGIN');
    for (const file of files) {
      const prevRows = existingByPath.get(file.path) || [];
      const manifest = manifestByPath.get(file.path) || null;
      const manifestMatches = Boolean(manifest) &&
        manifest.source_mtime_ms === file.mtimeMs &&
        manifest.source_size === file.size &&
        prevRows.length === manifest.session_count;
      if (manifestMatches) {
        for (const p of prevRows) touchedIds.add(p.canonical_session_id);
        skippedUnchanged += prevRows.length;
        continue;
      }
      let raw;
      try {
        raw = readFileSync(file.path, 'utf8');
      } catch (err) {
        for (const p of prevRows) touchedIds.add(p.canonical_session_id);
        errors.push({ path: file.path, error: err.message });
        continue;
      }
      const contentHash = sha256Text(raw);
      const manifestHashMatches = Boolean(manifest) &&
        manifest.content_hash === contentHash &&
        prevRows.length === manifest.session_count;
      if (manifestHashMatches) {
        const updateMeta = db.prepare(
          'UPDATE sessions SET source_mtime_ms = ?, source_size = ?, indexed_at = ? WHERE canonical_session_id = ?',
        );
        for (const p of prevRows) {
          updateMeta.run(file.mtimeMs, file.size, nowIso, p.canonical_session_id);
          touchedIds.add(p.canonical_session_id);
        }
        upsertManifest.run(file.path, file.mtimeMs, file.size, contentHash, manifest.session_count);
        skippedUnchanged += prevRows.length;
        continue;
      }

      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const parsedConvs = [];
      let fileParseOk = true;
      for (const line of lines) {
        try {
          const conv = JSON.parse(line);
          if (!conv || typeof conv !== 'object' || !String(conv.canonicalSessionId || '').trim()) {
            throw new Error('MISSING_CANONICAL_SESSION_ID');
          }
          if (!Array.isArray(conv.messages)) {
            throw new Error('INVALID_CONVERSATION_MESSAGES_ARRAY');
          }
          for (const msg of conv.messages) {
            if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
              throw new Error('INVALID_CONVERSATION_MESSAGE_ENTRY');
            }
          }
          parsedConvs.push(conv);
        } catch (err) {
          fileParseOk = false;
          errors.push({ path: file.path, error: err.message });
        }
      }

      if (!fileParseOk || (parsedConvs.length === 0 && prevRows.length > 0)) {
        if (fileParseOk && parsedConvs.length === 0 && prevRows.length > 0) {
          errors.push({ path: file.path, error: 'EMPTY_REPLACEMENT' });
        }
        // Keep previous valid rows untouched so a corrupt/empty replacement never wipes good data.
        for (const p of prevRows) touchedIds.add(p.canonical_session_id);
        continue;
      }

      db.exec('SAVEPOINT sp_file');
      try {
        let fileMessages = 0;
        const fileIds = [];
        for (const conv of parsedConvs) {
          const cid = String(conv.canonicalSessionId).trim();
          // Reverse lexical pass guarantees any higher-precedence live file already claimed cid in touchedIds (F05/F02).
          if (touchedIds.has(cid)) {
            fileIds.push(cid);
            continue;
          }
          fileMessages += insertConversation(db, conv, {
            sourcePath: file.path,
            mtimeMs: file.mtimeMs,
            size: file.size,
            contentHash,
            nowIso,
          });
          fileIds.push(cid);
        }
        upsertManifest.run(file.path, file.mtimeMs, file.size, contentHash, fileIds.length);
        db.exec('RELEASE SAVEPOINT sp_file');
        // Defer removal of sessions previously owned by this file until all files are processed,
        // so moving a session between files never deletes the newly reindexed copy (F02).
        const fileIdSet = new Set(fileIds);
        for (const p of prevRows) {
          if (!fileIdSet.has(p.canonical_session_id)) {
            pendingFileRemovals.push(p.canonical_session_id);
          }
        }
        indexedMessages += fileMessages;
        indexedSessions += fileIds.length;
        for (const id of fileIds) touchedIds.add(id);
      } catch (err) {
        db.exec('ROLLBACK TO SAVEPOINT sp_file');
        db.exec('RELEASE SAVEPOINT sp_file');
        for (const p of prevRows) touchedIds.add(p.canonical_session_id);
        errors.push({ path: file.path, error: err.message });
      }
    }

    for (const id of pendingFileRemovals) {
      if (!touchedIds.has(id)) {
        deleteSessionRows(db, id);
        prunedSessions += 1;
      }
    }

    // Refuse global prune on incomplete scans OR mismatched/unrecorded exportsDir (fail-closed).
    const resolvedExportsDir = exportsDir ? resolve(exportsDir) : '';
    const storedExportsRow = db.prepare("SELECT value FROM index_meta WHERE key = 'exports_dir'").get();
    const storedExportsDir = storedExportsRow?.value ? String(storedExportsRow.value) : '';
    const hadPriorSessions = existingRows.length > 0;
    if (resolvedExportsDir && !storedExportsDir && !hadPriorSessions && existsSync(resolvedExportsDir)) {
      db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('exports_dir', ?)").run(resolvedExportsDir);
    }
    const effectiveStoredExportsDir = storedExportsDir || (!hadPriorSessions && existsSync(resolvedExportsDir) ? resolvedExportsDir : '');
    const exportsDirMatches = Boolean(effectiveStoredExportsDir) && effectiveStoredExportsDir === resolvedExportsDir;
    if (prune && scanErrors.length === 0 && !exportsDirMatches) {
      errors.push({ path: exportsDir, error: storedExportsDir ? 'EXPORTS_DIR_MISMATCH' : 'EXPORTS_DIR_UNRECORDED' });
    }
    if (prune && scanErrors.length === 0 && exportsDirMatches) {
      for (const [srcPath, rows] of existingByPath.entries()) {
        if (!srcPath || livePaths.has(srcPath)) continue;
        for (const row of rows) {
          if (!touchedIds.has(row.canonical_session_id)) {
            deleteSessionRows(db, row.canonical_session_id);
            prunedSessions += 1;
          }
        }
      }
      const deleteManifest = db.prepare('DELETE FROM file_manifest WHERE source_path = ?');
      for (const srcPath of manifestByPath.keys()) {
        if (!livePaths.has(srcPath)) deleteManifest.run(srcPath);
      }
    }
    db.exec('COMMIT');
    tightenDbPermissions(dbPath);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }

  return {
    ok: errors.length === 0,
    schemaVersion: CONVERSATION_INDEX_SCHEMA_VERSION,
    exportsDir,
    dbPath,
    discoveredFiles: files.length,
    indexedSessions,
    skippedUnchanged,
    indexedMessages,
    prunedSessions,
    errors,
  };
}

export function searchConversationIndex(
  query,
  {
    dbPath = DEFAULT_INDEX_DB_PATH,
    harness = '',
    role = '',
    session = '',
    cwd = '',
    limit = 10,
    matchMode = 'all',
  } = {},
) {
  if (!existsSync(dbPath)) {
    return {
      ok: false,
      error: 'INDEX_NOT_FOUND',
      dbPath,
      query: String(query || ''),
      sanitizedQuery: '',
      hits: [],
    };
  }
  const sanitized = sanitizeFtsQuery(query, { mode: matchMode });
  if (!sanitized) {
    return {
      ok: true,
      dbPath,
      query: String(query || ''),
      sanitizedQuery: '',
      hits: [],
    };
  }

  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
  const clauses = ['messages_fts MATCH ?'];
  const params = [sanitized];

  if (harness && harness !== 'all') {
    clauses.push('m.source_harness = ?');
    params.push(String(harness).trim().toLowerCase());
  }
  if (role && role !== 'all') {
    clauses.push('m.role = ?');
    params.push(String(role).trim().toLowerCase());
  }
  if (session) {
    clauses.push('m.canonical_session_id = ?');
    params.push(String(session).trim());
  }
  if (cwd) {
    clauses.push('m.cwd LIKE ?');
    params.push(`%${String(cwd).trim()}%`);
  }
  params.push(safeLimit);

  let db;
  try {
    db = openIndexDb(dbPath, { readonly: true });
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'SQLITE_UNAVAILABLE',
      dbPath,
      query: String(query || ''),
      sanitizedQuery: sanitized,
      hits: [],
    };
  }
  try {
    assertOwnedOrEmptyDb(db, dbPath);
    const sql = `
      SELECT
        m.canonical_session_id AS canonicalSessionId,
        m.source_harness AS sourceHarness,
        m.msg_idx AS msgIdx,
        m.role AS role,
        m.timestamp AS timestamp,
        m.cwd AS cwd,
        snippet(messages_fts, 4, '[', ']', '…', 18) AS snippet,
        bm25(messages_fts) AS rank
      FROM messages_fts
      JOIN messages m ON m.id = messages_fts.rowid
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank ASC
      LIMIT ?
    `;
    const hits = db.prepare(sql).all(...params).map((r) => ({
      canonicalSessionId: r.canonicalSessionId,
      sourceHarness: r.sourceHarness,
      msgIdx: r.msgIdx,
      role: r.role,
      timestamp: r.timestamp || null,
      cwd: r.cwd || null,
      snippet: r.snippet,
      rank: Number(Number(r.rank).toFixed(4)),
    }));
    return {
      ok: true,
      dbPath,
      query: String(query || ''),
      sanitizedQuery: sanitized,
      hits,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'SQLITE_QUERY_FAILED',
      dbPath,
      query: String(query || ''),
      sanitizedQuery: sanitized,
      hits: [],
    };
  } finally {
    db.close();
  }
}

export function getConversationIndexStats({ dbPath = DEFAULT_INDEX_DB_PATH } = {}) {
  if (!existsSync(dbPath)) {
    return { exists: false, dbPath, sessionCount: 0, messageCount: 0, byHarness: {} };
  }
  let db;
  try {
    db = openIndexDb(dbPath, { readonly: true });
  } catch (err) {
    return { exists: true, ok: false, error: err?.message || 'SQLITE_UNAVAILABLE', dbPath, sessionCount: 0, messageCount: 0, byHarness: {} };
  }
  try {
    assertOwnedOrEmptyDb(db, dbPath);
    const sessionCount = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    const messageCount = db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const rows = db.prepare('SELECT source_harness AS harness, COUNT(*) AS sessions FROM sessions GROUP BY source_harness').all();
    const byHarness = Object.fromEntries(rows.map((r) => [r.harness, r.sessions]));
    const meta = db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get();
    return {
      exists: true,
      schemaVersion: meta?.value || CONVERSATION_INDEX_SCHEMA_VERSION,
      dbPath,
      sizeBytes: statSync(dbPath).size,
      sessionCount,
      messageCount,
      byHarness,
    };
  } catch (err) {
    return { exists: true, ok: false, error: err?.message || 'SQLITE_QUERY_FAILED', dbPath, sessionCount: 0, messageCount: 0, byHarness: {} };
  } finally {
    db.close();
  }
}

export function queryRouterMemory(
  query,
  {
    dbPath = DEFAULT_INDEX_DB_PATH,
    harness = '',
    maxHits = 3,
    maxChars = 600,
  } = {},
) {
  if (!existsSync(dbPath) || !String(query || '').trim()) {
    return { available: false, dbPath, hits: [] };
  }
  let res;
  try {
    const limit = Math.max(1, Math.min(10, maxHits));
    res = searchConversationIndex(query, { dbPath, harness, limit, matchMode: 'all' });
    if (res.ok && res.hits.length === 0) {
      res = searchConversationIndex(query, { dbPath, harness, limit, matchMode: 'any' });
    }
  } catch {
    return { available: false, dbPath, hits: [] };
  }
  if (!res.ok) return { available: false, dbPath, hits: [] };

  const compact = [];
  let usedChars = 0;
  for (const h of res.hits) {
    const budget = Math.max(0, maxChars - usedChars);
    if (budget < 40) break;
    const snip = String(h.snippet || '').replace(/\s+/g, ' ').trim().slice(0, Math.min(180, budget));
    compact.push({
      id: h.canonicalSessionId,
      harness: h.sourceHarness,
      role: h.role,
      snippet: snip,
    });
    usedChars += snip.length;
  }
  return { available: true, dbPath, hits: compact };
}

export function resetConversationIndex({ dbPath = DEFAULT_INDEX_DB_PATH } = {}) {
  if (!existsSync(dbPath)) {
    return { reset: false, dbPath };
  }
  // Refuse to delete arbitrary files or foreign SQLite DBs (F02).
  let verified = false;
  try {
    const db = openIndexDb(dbPath, { readonly: true });
    try {
      const tables = assertOwnedOrEmptyDb(db, dbPath);
      if (tables.includes('index_meta')) {
        const meta = db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get();
        verified = meta?.value === CONVERSATION_INDEX_SCHEMA_VERSION;
      }
    } finally {
      db.close();
    }
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new Error(`REFUSED_RESET_NOT_CONVERSATION_INDEX: ${dbPath}`);
  }
  let removed = false;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      unlinkSync(p);
      removed = true;
    }
  }
  return { reset: removed, dbPath };
}
