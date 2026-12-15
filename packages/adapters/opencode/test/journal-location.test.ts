
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import {
  createSessionJournalSink, mountJournalPath, readRecentMountJournal, readRecentSessionJournal,
  sessionJournalPath, sessionJournalSinkKey,
} from '../src/journal-file.js';
import { createOpencodeMount } from '../src/plugin.js';
import { sessionStorage } from '../src/storage.js';
import { minimalConversation, sessionId } from './fixtures.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'opencode-journal-'));
}

function lines(path: string): readonly Readonly<Record<string, unknown>>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/u).filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Readonly<Record<string, unknown>>);
}

test('a durable mount writes each session under its own folder and leaves the old file', async () => {
  const root = scratch();
  try {
    const legacy = join(root, 'opencode-journal.jsonl');
    writeFileSync(legacy, '{"kind":"legacy","atMs":1,"sessionID":"old"}\n', 'utf8');
    const before = readFileSync(legacy, 'utf8');

    const mount = createOpencodeMount({
      storage: { crematorStorageRoot: root },
      journalFile: legacy,
      contextWindowTokens: 400_000,
      pruneThresholdTokens: 100,
    });
    try {
      await mount.transform(sessionId, [...minimalConversation()]);

      const file = sessionJournalPath(root, sessionId);
      assert.equal(file,
        join(dirname(sessionStorage({ kind: 'durable', root }, sessionId).databasePath),
          'journal.jsonl'), 'the journal sits beside the session ledger');
      assert.ok(existsSync(file), 'the session journal stands');
      const rows = lines(file);
      assert.ok(rows.length > 0, 'the session wrote at least one record');
      assert.ok(rows.every((row) => row['sessionID'] === sessionId || row['sessionId'] === sessionId),
        'every row in the session file names that session');

      const mountRows = lines(mountJournalPath(root));
      assert.ok(mountRows.some((row) => row['kind'] === 'mounted'), 'the mount line is in the mount journal');
      assert.ok(mountRows.every((row) => typeof row['sessionID'] !== 'string'
        && typeof row['sessionId'] !== 'string'), 'no session row is in the mount journal');
      const mounted = mountRows.find((row) => row['kind'] === 'mounted');
      assert.equal(mounted?.['journalArchive'], legacy, 'the mounted line names the old file as archive');
      assert.equal(mounted?.['journalFile'], undefined, 'the mounted line does not claim a live file');
      assert.equal(readFileSync(legacy, 'utf8'), before, 'the old shared file is byte-identical');
    } finally { await mount.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a fresh session creates its own journal, and the reader sees only that session', async () => {
  const root = scratch();
  try {
    const mount = createOpencodeMount({
      storage: { crematorStorageRoot: root },
      contextWindowTokens: 400_000,
      pruneThresholdTokens: 100,
    });
    try {
      const second = 'ses_second';
      await mount.transform(sessionId, [...minimalConversation()]);
      await mount.transform(second, [...minimalConversation()]);
      assert.notEqual(sessionJournalPath(root, sessionId), sessionJournalPath(root, second));
      assert.ok(existsSync(sessionJournalPath(root, second)), 'the second session has its own file');

      const recent = readRecentSessionJournal(root, second, 2);
      assert.equal(recent.length, 2, 'the reader returned the requested count');
      assert.ok(recent.every((row) => row['sessionID'] === second || row['sessionId'] === second),
        'the reader never crossed into the first session');
      assert.deepEqual(readRecentSessionJournal(root, 'ses_missing', 10), []);
      assert.ok(readRecentMountJournal(root, 10).some((row) => row['kind'] === 'mounted'));
    } finally { await mount.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the session sink is one identity per root, so a shared mount cannot double-write', () => {
  const root = scratch();
  try {
    assert.equal(createSessionJournalSink(root), createSessionJournalSink(root));
    assert.equal(sessionJournalSinkKey(root), sessionJournalSinkKey(root));
    const sink = createSessionJournalSink(root);
    sink({ kind: 'tool-observed', atMs: 1, sessionID: sessionId });
    sink({ kind: 'mounted', atMs: 2 });
    assert.equal(lines(sessionJournalPath(root, sessionId)).length, 1);
    assert.equal(lines(mountJournalPath(root)).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

runSuite('packages/adapters/opencode/test/journal-location.test.ts');

