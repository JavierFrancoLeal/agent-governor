import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONVERSATION_INDEX_SCHEMA_VERSION,
  buildConversationIndex,
  getConversationIndexStats,
  queryRouterMemory,
  redactIndexText,
  resetConversationIndex,
  sanitizeFtsQuery,
  searchConversationIndex,
} from '../src/brain/conversation-index.mjs';

const require = createRequire(import.meta.url);
let SQLITE_AVAILABLE = false;
try {
  SQLITE_AVAILABLE = typeof require('node:sqlite')?.DatabaseSync === 'function';
} catch {
  SQLITE_AVAILABLE = false;
}
const SQLITE_SKIP = !SQLITE_AVAILABLE && 'node:sqlite requires Node >= 22.5';

function makeConv(harness, rawId, messages, { cwd = '/repo/demo', startedAt = '2026-12-24T12:00:00.000Z' } = {}) {
  return {
    schemaVersion: 'trasunto-conversation-v1',
    sourceHarness: harness,
    rawSessionId: rawId,
    canonicalSessionId: `${harness}:${rawId}`,
    sourcePath: `/fake/${harness}/${rawId}.jsonl`,
    cwd,
    startedAt,
    messageCount: messages.length,
    messages: messages.map((m, idx) => ({ idx, role: m.role, timestamp: startedAt, text: m.text })),
  };
}

test('sanitizeFtsQuery safely handles punctuation, operators, and quotes', () => {
  assert.equal(sanitizeFtsQuery(''), '');
  assert.equal(sanitizeFtsQuery('   '), '');
  const q1 = sanitizeFtsQuery('foo-bar "unclosed C++ OR NEAR');
  assert.ok(q1.length > 0);
  // Every term must be double-quoted and free of bare FTS5 operators
  assert.equal(q1.includes('OR'), false);
  assert.equal(q1.includes('NEAR'), false);
  assert.match(q1, /^"[^"]+"(\s+"[^"]+")*$/);
});

test('redactIndexText strips bearer tokens, API keys, URL creds, and PEM blocks', () => {
  const dirty =
    'url=https://user:pass@example.com/a?api_key=secret123 auth="Bearer abcdefghijklmnop" key=sk-1234567890abcdef -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
  const clean = redactIndexText(dirty);
  assert.equal(clean.includes('user:pass@'), false);
  assert.equal(clean.includes('secret123'), false);
  assert.equal(clean.includes('abcdefghijklmnop'), false);
  assert.equal(clean.includes('sk-1234567890abcdef'), false);
  assert.equal(clean.includes('BEGIN PRIVATE KEY'), false);
});

test('buildConversationIndex indexes exported 5-harness JSONL files incrementally with FTS5 search and pruning', { skip: SQLITE_SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-conv-index-'));
  const exportsDir = join(dir, 'exports');
  const dbPath = join(dir, 'state', 'conversations.sqlite');
  mkdirSync(exportsDir, { recursive: true, mode: 0o700 });

  try {
    const samples = [
      makeConv('antigravity', 'a1', [
        { role: 'user', text: 'Build unified host-state.json quota alerts' },
        { role: 'assistant', text: 'Using Bearer supersecret1234567890 and off-peak UTC discount window.' },
      ]),
      makeConv('codex', 'c1', [
        { role: 'user', text: 'Fix mutex epoch race condition in coordinator' },
        { role: 'assistant', text: 'Added atomic owner.<uuid> lock verification with unit test.' },
      ]),
      makeConv('dsh', 'd1', [
        { role: 'user', text: 'Evaluate Solow unit-drive architecture gate' },
        { role: 'assistant', text: 'Tripartite engine separates 3R CPU from 4R probabilistic brains.' },
      ]),
      makeConv('minimax', 'm1', [
        { role: 'user', text: 'Wire strict no-ptc fallback for mcode exec review' },
        { role: 'assistant', text: 'Structured JSON verdict parsed without prose veto.' },
      ]),
      makeConv('vibe', 'v1', [
        { role: 'user', text: 'Audit diff-only read-only approval policy in Mistral Vibe' },
        { role: 'assistant', text: 'Bounded read_file flags prevent turn_limit denials.' },
      ]),
    ];

    for (const conv of samples) {
      const safe = conv.canonicalSessionId.replace(/[^a-zA-Z0-9._-]+/g, '_');
      writeFileSync(join(exportsDir, `${safe}.jsonl`), JSON.stringify(conv) + '\n', { mode: 0o600 });
    }

    const first = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(first.ok, true);
    assert.equal(first.schemaVersion, CONVERSATION_INDEX_SCHEMA_VERSION);
    assert.equal(first.indexedSessions, 5);
    assert.equal(first.skippedUnchanged, 0);
    assert.equal(first.indexedMessages, 10);
    assert.ok(existsSync(dbPath));
    assert.equal(statSync(dbPath).mode & 0o777, 0o600);

    // Second run skips all 5 unchanged files
    const second = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(second.indexedSessions, 0);
    assert.equal(second.skippedUnchanged, 5);

    // FTS5 search across harnesses
    const hitQuota = searchConversationIndex('host-state quota', { dbPath });
    assert.equal(hitQuota.ok, true);
    assert.equal(hitQuota.hits.length, 1);
    assert.equal(hitQuota.hits[0].sourceHarness, 'antigravity');
    assert.equal(hitQuota.hits[0].canonicalSessionId, 'antigravity:a1');

    // Secret was redacted before entering SQLite FTS5
    const secretHit = searchConversationIndex('supersecret1234567890', { dbPath });
    assert.equal(secretHit.hits.length, 0);

    // Role and harness filters work
    const codexUser = searchConversationIndex('mutex', { dbPath, harness: 'codex', role: 'user' });
    assert.equal(codexUser.hits.length, 1);
    const codexAsst = searchConversationIndex('mutex', { dbPath, harness: 'codex', role: 'assistant' });
    assert.equal(codexAsst.hits.length, 0);

    // Punctuation-heavy query never throws FTS5 syntax error
    const tricky = searchConversationIndex('no-ptc "mcode++ OR NEAR', { dbPath });
    assert.equal(tricky.ok, true);
    assert.ok(tricky.hits.some((h) => h.sourceHarness === 'minimax'));

    // Router memory helper enforces compact character ceiling
    const mem = queryRouterMemory('Tripartite Solow architecture', { dbPath, maxHits: 2, maxChars: 220 });
    assert.equal(mem.available, true);
    assert.ok(mem.hits.length >= 1);
    assert.ok(JSON.stringify(mem.hits).length <= 360);

    // Stats report all 5 harnesses
    const stats = getConversationIndexStats({ dbPath });
    assert.equal(stats.exists, true);
    assert.equal(stats.sessionCount, 5);
    assert.equal(stats.messageCount, 10);
    assert.equal(Object.keys(stats.byHarness).length, 5);

    // Removing a file and rebuilding with prune removes it from SQLite + FTS5
    unlinkSync(join(exportsDir, 'vibe_v1.jsonl'));
    const pruned = buildConversationIndex({ exportsDir, dbPath, prune: true });
    assert.equal(pruned.prunedSessions, 1);
    const afterPrune = searchConversationIndex('Mistral Vibe', { dbPath });
    assert.equal(afterPrune.hits.length, 0);

    // Reset removes index cleanly
    const reset = resetConversationIndex({ dbPath });
    assert.equal(reset.reset, true);
    assert.equal(existsSync(dbPath), false);
    assert.equal(queryRouterMemory('anything', { dbPath }).available, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F1/F2/F3/F4/F7 regressions: rename-prune, corrupt-replace rollback, multi-session prune, safe reset, Unicode FTS5', { skip: SQLITE_SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-conv-reg-'));
  const exportsDir = join(dir, 'exports');
  const dbPath = join(dir, 'state', 'conversations.sqlite');
  mkdirSync(exportsDir, { recursive: true, mode: 0o700 });

  try {
    // F7: Unicode tokens survive sanitization (Spanish accents + CJK)
    assert.equal(sanitizeFtsQuery('修复 错误'), '"修复" "错误"');
    assert.equal(sanitizeFtsQuery('auditoría búsqueda'), '"auditoría" "búsqueda"');

    // F1: Renaming an export file and pruning keeps the moved session searchable
    const movedConv = makeConv('codex', 'move-1', [
      { role: 'user', text: 'Auditoría unicode 修复 token alpha' },
    ]);
    const oldFile = join(exportsDir, 'one.jsonl');
    const newFile = join(exportsDir, 'two.jsonl');
    writeFileSync(oldFile, JSON.stringify(movedConv) + '\n', { mode: 0o600 });
    assert.equal(buildConversationIndex({ exportsDir, dbPath }).indexedSessions, 1);

    unlinkSync(oldFile);
    writeFileSync(newFile, JSON.stringify(movedConv) + '\n', { mode: 0o600 });
    const afterMove = buildConversationIndex({ exportsDir, dbPath, prune: true });
    assert.equal(afterMove.prunedSessions, 0);
    assert.equal(searchConversationIndex('修复', { dbPath }).hits.length, 1);
    assert.equal(searchConversationIndex('auditoría', { dbPath }).hits.length, 1);

    // F2: Corrupt replacement preserves previous valid rows and does not poison contentHash
    writeFileSync(newFile, JSON.stringify({ ...movedConv, messages: 'NOT_AN_ARRAY' }) + '\n', { mode: 0o600 });
    const badRun = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(badRun.ok, false);
    assert.equal(searchConversationIndex('alpha', { dbPath }).hits.length, 1);
    const badRetry = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(badRetry.ok, false);

    // Object timestamp never crashes valid replacement
    writeFileSync(
      newFile,
      JSON.stringify({
        ...movedConv,
        messages: [{ idx: 0, role: 'user', timestamp: { invalid: true }, text: 'Recovered beta' }],
      }) + '\n',
      { mode: 0o600 },
    );
    const recovered = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(recovered.ok, true);
    assert.equal(searchConversationIndex('Recovered beta', { dbPath }).hits.length, 1);

    // F3: Multi-session JSONL file prunes ALL sessions when removed
    const multiFile = join(exportsDir, 'multi.jsonl');
    const s1 = makeConv('dsh', 'multi-1', [{ role: 'user', text: 'multi_marker_one' }]);
    const s2 = makeConv('dsh', 'multi-2', [{ role: 'user', text: 'multi_marker_two' }]);
    writeFileSync(multiFile, `${JSON.stringify(s1)}\n${JSON.stringify(s2)}\n`, { mode: 0o600 });
    assert.equal(buildConversationIndex({ exportsDir, dbPath }).indexedSessions, 2);
    unlinkSync(multiFile);
    const afterMultiPrune = buildConversationIndex({ exportsDir, dbPath, prune: true });
    assert.equal(afterMultiPrune.prunedSessions, 2);
    assert.equal(searchConversationIndex('multi_marker_one', { dbPath }).hits.length, 0);
    assert.equal(searchConversationIndex('multi_marker_two', { dbPath }).hits.length, 0);

    // F4: resetConversationIndex refuses to unlink non-index files
    const notesPath = join(dir, 'notes.txt');
    writeFileSync(notesPath, 'keep me safe', { mode: 0o600 });
    assert.throws(() => resetConversationIndex({ dbPath: notesPath }), /REFUSED_RESET_NOT_CONVERSATION_INDEX/);
    assert.equal(existsSync(notesPath), true);

    // F02: Moving a session from z.jsonl to a.jsonl while z.jsonl remains with another session keeps the moved session
    const movedBetween = makeConv('codex', 'x-move', [{ role: 'user', text: 'between_files_marker' }]);
    const keepInZ = makeConv('codex', 'z-keep', [{ role: 'user', text: 'z_keep_marker' }]);
    const zFile = join(exportsDir, 'z.jsonl');
    const aFile = join(exportsDir, 'a.jsonl');
    writeFileSync(zFile, JSON.stringify(movedBetween) + '\n', { mode: 0o600 });
    assert.equal(buildConversationIndex({ exportsDir, dbPath }).indexedSessions, 1);
    writeFileSync(aFile, JSON.stringify(movedBetween) + '\n', { mode: 0o600 });
    writeFileSync(zFile, JSON.stringify(keepInZ) + '\n', { mode: 0o600 });
    const afterBetween = buildConversationIndex({ exportsDir, dbPath, prune: true });
    assert.equal(afterBetween.ok, true);
    assert.equal(searchConversationIndex('between_files_marker', { dbPath }).hits.length, 1);
    assert.equal(searchConversationIndex('z_keep_marker', { dbPath }).hits.length, 1);

    // F03: Missing canonicalSessionId rejects replacement without deleting valid copy
    writeFileSync(aFile, JSON.stringify({ schemaVersion: 'trasunto-conversation-v1', messages: [] }) + '\n', { mode: 0o600 });
    const badNoId = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(badNoId.ok, false);
    assert.equal(searchConversationIndex('between_files_marker', { dbPath }).hits.length, 1);

    // F06/F08: Plaintext API_KEY=, quoted passwords with spaces, Bearer inside quotes, and JSON secrets are all redacted
    assert.equal(redactIndexText('API_KEY=fixture-secret-123').includes('fixture-secret-123'), false);
    assert.equal(redactIndexText('OPENAI_TOKEN="quoted-secret-456"').includes('quoted-secret-456'), false);
    assert.equal(redactIndexText('PASSWORD="alpha beta"').includes('beta'), false);
    assert.equal(redactIndexText('TOKEN="Bearer abcdefghijklmnop"').includes('abcdefghijklmnop'), false);
    assert.equal(redactIndexText('{"password":"fixture-pass-123","api_key":"fixture-api-456"}').includes('fixture-pass-123'), false);
    assert.equal(redactIndexText('{"password":"fixture-pass-123","api_key":"fixture-api-456"}').includes('fixture-api-456'), false);
    assert.equal(redactIndexText(JSON.stringify({ password: 'foo"exampletail' })).includes('exampletail'), false);
    assert.equal(redactIndexText('PASSWORD="alpha\\"exampletail"').includes('exampletail'), false);
    assert.equal(redactIndexText('AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE').includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.equal(redactIndexText('stripe=sk_live_51H1234567890abcdef').includes('51H1234567890abcdef'), false);
    assert.equal(redactIndexText('{"access_key":"super_json_key_val"}').includes('super_json_key_val'), false);
    assert.equal(redactIndexText('postgres://admin:pgpass123@db.local/app').includes('pgpass123'), false);
    assert.equal(redactIndexText('Authorization: Basic dXNlcjpwYXNz').includes('dXNlcjpwYXNz'), false);

    // Vibe #3: wrong --exports-dir refuses global prune
    const wrongDir = join(dir, 'wrong-empty-dir');
    mkdirSync(wrongDir, { recursive: true, mode: 0o700 });
    const mismatchRes = buildConversationIndex({ exportsDir: wrongDir, dbPath, prune: true });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.prunedSessions, 0);
    assert.equal(searchConversationIndex('between_files_marker', { dbPath }).hits.length, 1);

    // MiniMax #4: empty file replacement preserves existing session
    writeFileSync(aFile, '   \n', { mode: 0o600 });
    const emptyRep = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(emptyRep.ok, false);
    assert.equal(searchConversationIndex('between_files_marker', { dbPath }).hits.length, 1);

    // Vibe+MiniMax Round-2 P1: DB with sessions but NO recorded exports_dir refuses global prune (fail-closed)
    const unrecDb = join(dir, 'unrecorded.sqlite');
    const { indexConversations } = await import('../src/brain/conversation-index.mjs');
    indexConversations([makeConv('codex', 'seeded-1', [{ role: 'user', text: 'seeded_marker' }])], { dbPath: unrecDb });
    const unrecPrune = buildConversationIndex({ exportsDir: wrongDir, dbPath: unrecDb, prune: true });
    assert.equal(unrecPrune.ok, false);
    assert.equal(unrecPrune.prunedSessions, 0);
    assert.equal(searchConversationIndex('seeded_marker', { dbPath: unrecDb }).hits.length, 1);

    // F04 (astra round 3): empty exportsDir refuses global prune
    const emptyDirRes = buildConversationIndex({ exportsDir: '', dbPath, prune: true });
    assert.equal(emptyDirRes.ok, false);
    assert.equal(emptyDirRes.prunedSessions, 0);

    // F03 (astra round 3): non-empty DB with matching table name 'sessions' but missing index_meta is refused
    const spoofDb = join(dir, 'spoof.sqlite');
    const { DatabaseSync: DbSync3 } = require('node:sqlite');
    const sdb = new DbSync3(spoofDb);
    sdb.exec('CREATE TABLE sessions(id INTEGER); INSERT INTO sessions VALUES(42);');
    sdb.close();
    assert.throws(() => buildConversationIndex({ exportsDir, dbPath: spoofDb }), /REFUSED_FOREIGN_SQLITE_DB/);
    assert.throws(() => resetConversationIndex({ dbPath: spoofDb }), /REFUSED_RESET_NOT_CONVERSATION_INDEX/);
    assert.equal(existsSync(spoofDb), true);

    // F04 (astra round 2): non-object message entries (e.g. [null]) reject replacement without wiping valid messages
    writeFileSync(
      aFile,
      JSON.stringify({ canonicalSessionId: 'codex:x-move', sourceHarness: 'codex', messages: [null] }) + '\n',
      { mode: 0o600 },
    );
    const badNullMsg = buildConversationIndex({ exportsDir, dbPath });
    assert.equal(badNullMsg.ok, false);
    assert.equal(searchConversationIndex('between_files_marker', { dbPath }).hits.length, 1);

    // F03 (astra round 2): SQLite DB with index_meta schema_version != conversation-index-v1 is refused
    const otherMetaDb = join(dir, 'other-meta.sqlite');
    const { DatabaseSync: DbSync2 } = require('node:sqlite');
    const mdb = new DbSync2(otherMetaDb);
    mdb.exec("CREATE TABLE index_meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO index_meta VALUES('schema_version','other-app-v1');");
    mdb.close();
    assert.throws(() => buildConversationIndex({ exportsDir, dbPath: otherMetaDb }), /REFUSED_FOREIGN_SQLITE_DB/);
    assert.throws(() => resetConversationIndex({ dbPath: otherMetaDb }), /REFUSED_RESET_NOT_CONVERSATION_INDEX/);
    assert.equal(existsSync(otherMetaDb), true);

    // F05 (astra round 2): duplicate canonicalSessionId across live files is deterministic (no flip-flop)
    const dupDir = join(dir, 'dup-exports');
    const dupDb = join(dir, 'dup.sqlite');
    mkdirSync(dupDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dupDir, 'a.jsonl'), JSON.stringify(makeConv('codex', 'c1', [{ role: 'user', text: 'dup_alpha' }])) + '\n', { mode: 0o600 });
    writeFileSync(join(dupDir, 'b.jsonl'), JSON.stringify(makeConv('codex', 'c1', [{ role: 'user', text: 'dup_beta' }])) + '\n', { mode: 0o600 });
    for (let i = 0; i < 4; i += 1) {
      buildConversationIndex({ exportsDir: dupDir, dbPath: dupDb, prune: true });
      assert.equal(searchConversationIndex('dup_beta', { dbPath: dupDb }).hits.length, 1);
      assert.equal(searchConversationIndex('dup_alpha', { dbPath: dupDb }).hits.length, 0);
    }

    // F03 (astra): missing exportsDir refuses global prune and reports ok:false
    const missingDir = join(dir, 'does-not-exist');
    const afterMissing = buildConversationIndex({ exportsDir: missingDir, dbPath, prune: true });
    assert.equal(afterMissing.ok, false);
    assert.equal(afterMissing.prunedSessions, 0);
    assert.equal(searchConversationIndex('between_files_marker', { dbPath }).hits.length, 1);

    // F02 (astra): foreign SQLite DB is refused by both build and reset
    const foreignDbPath = join(dir, 'foreign.sqlite');
    const { DatabaseSync } = require('node:sqlite');
    const fdb = new DatabaseSync(foreignDbPath);
    fdb.exec('CREATE TABLE foreign_data (id INTEGER PRIMARY KEY, val TEXT);');
    fdb.close();
    assert.throws(() => buildConversationIndex({ exportsDir, dbPath: foreignDbPath }), /REFUSED_FOREIGN_SQLITE_DB/);
    assert.throws(() => resetConversationIndex({ dbPath: foreignDbPath }), /REFUSED_RESET_NOT_CONVERSATION_INDEX/);
    assert.equal(existsSync(foreignDbPath), true);

    // F05 (astra): deleting b.jsonl after overriding a session from a.jsonl restores a.jsonl's copy
    const f5Dir = join(dir, 'f5-exports');
    const f5Db = join(dir, 'f5.sqlite');
    mkdirSync(f5Dir, { recursive: true, mode: 0o700 });
    const a5 = join(f5Dir, 'a.jsonl');
    const b5 = join(f5Dir, 'b.jsonl');
    const c1a = makeConv('codex', 'c1', [{ role: 'user', text: 'f5_orig_one' }]);
    const c2a = makeConv('codex', 'c2', [{ role: 'user', text: 'f5_keep_two' }]);
    const c1b = makeConv('codex', 'c1', [{ role: 'user', text: 'f5_override_one' }]);
    writeFileSync(a5, `${JSON.stringify(c1a)}\n${JSON.stringify(c2a)}\n`, { mode: 0o600 });
    assert.equal(buildConversationIndex({ exportsDir: f5Dir, dbPath: f5Db }).indexedSessions, 2);
    writeFileSync(b5, JSON.stringify(c1b) + '\n', { mode: 0o600 });
    assert.equal(buildConversationIndex({ exportsDir: f5Dir, dbPath: f5Db, prune: true }).ok, true);
    unlinkSync(b5);
    const restored = buildConversationIndex({ exportsDir: f5Dir, dbPath: f5Db, prune: true });
    assert.equal(restored.ok, true);
    assert.equal(searchConversationIndex('f5_orig_one', { dbPath: f5Db }).hits.length, 1);
    assert.equal(searchConversationIndex('f5_keep_two', { dbPath: f5Db }).hits.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
