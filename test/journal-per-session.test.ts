import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { createSessionJournalSink, mountJournalPath, readRecentMountJournal,
  readRecentSessionJournal, sessionJournalPath } from '../src/journal-file.js';
import { resolveSessionStorage } from '../src/storage.js';


function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-journal-'));
}

function lines(path: string): readonly Readonly<Record<string, unknown>>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/u).filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Readonly<Record<string, unknown>>);
}

test('a session record lands in its session folder and a mount record in the mount journal', () => {
  const root = scratch();
  try {
    const legacy = join(root, 'cremator-events.jsonl');
    writeFileSync(legacy, '{"kind":"legacy","atMs":1,"sessionId":"old"}\n', 'utf8');
    const before = readFileSync(legacy, 'utf8');

    const sink = createSessionJournalSink(root);
    sink({ kind: 'tier-hijack-prune', atMs: 10, sessionId: 'ses_one', reading: 42 });
    sink({ kind: 'mounted', atMs: 11, storageRoot: root });

    const sessionFile = sessionJournalPath(root, 'ses_one');
    assert.equal(sessionFile,
      join(dirname(resolveSessionStorage(root, 'ses_one').databasePath), 'cremator-events.jsonl'),
      'the journal sits beside the session ledger');
    const sessionRows = lines(sessionFile);
    assert.equal(sessionRows.length, 1);
    assert.deepEqual(sessionRows[0], {
      kind: 'tier-hijack-prune', atMs: 10, sessionId: 'ses_one', reading: 42,
    }, 'the record shape is unchanged');
    assert.equal(lines(mountJournalPath(root)).length, 1);
    assert.equal(lines(mountJournalPath(root))[0]?.['kind'], 'mounted');
    assert.equal(readFileSync(legacy, 'utf8'), before, 'the old shared file is byte-identical');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a fresh session creates its own journal, and the reader sees only that session', () => {
  const root = scratch();
  try {
    const sink = createSessionJournalSink(root);
    sink({ kind: 'prune-threshold', atMs: 1, sessionId: 'ses_a', reading: 1 });
    sink({ kind: 'prune-threshold', atMs: 2, sessionId: 'ses_a', reading: 2 });
    sink({ kind: 'prune-threshold', atMs: 3, sessionId: 'ses_a', reading: 3 });
    sink({ kind: 'prune-threshold', atMs: 4, sessionId: 'ses_b', reading: 4 });
    sink({ kind: 'prune-threshold', atMs: 5, sessionId: 'ses_b', reading: 5 });

    assert.notEqual(sessionJournalPath(root, 'ses_a'), sessionJournalPath(root, 'ses_b'));
    assert.ok(existsSync(sessionJournalPath(root, 'ses_b')), 'the second session has its own file');

    const recent = readRecentSessionJournal(root, 'ses_a', 2);
    assert.deepEqual(recent.map((row) => row['reading']), [2, 3], 'the last two rows of A');
    assert.deepEqual(readRecentSessionJournal(root, 'ses_b', 10).map((row) => row['reading']), [4, 5]);
    assert.deepEqual(readRecentSessionJournal(root, 'missing', 10), []);
    assert.deepEqual(readRecentMountJournal(root, 10), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the reader ignores a torn last line and returns the complete rows', () => {
  const root = scratch();
  try {
    const path = sessionJournalPath(root, 'ses_torn');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path,
      '{"kind":"a","atMs":1,"sessionId":"ses_torn"}\n'
      + '{"kind":"b","atMs":2,"sessionId":"ses_torn"}\n'
      + '{"kind":"c","atMs":3,"sess', 'utf8');
    assert.deepEqual(readRecentSessionJournal(root, 'ses_torn', 10).map((row) => row['kind']),
      ['a', 'b'], 'the torn line is not a record');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an unsafe session id is refused and the sink drops the record', () => {
  const root = scratch();
  try {
    assert.throws(() => sessionJournalPath(root, '../escape'), /not a safe directory name/u);
    const sink = createSessionJournalSink(root);
    assert.doesNotThrow(() => sink({ kind: 'prune-threshold', atMs: 1, sessionId: '../escape' }));
    assert.deepEqual(lines(mountJournalPath(root)), [], 'no mount row was invented for it');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

runSuite('test/journal-per-session.test.ts');

