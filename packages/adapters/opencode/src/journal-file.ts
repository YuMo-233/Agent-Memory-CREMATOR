/**
 * ISSUE-1428 / ADR-0144: the OpenCode journal's files.
 *
 * A record that names a session is appended to that session's own folder —
 * `<root>/sessions/<session-dir>/journal.jsonl` beside `mount-state.json`,
 * `ledger.sqlite` and `blobs/` — so deleting the session deletes its log, and
 * reading one session never scans another. A record that names no session (the
 * mount's own lines) goes to `<root>/mount-journal.jsonl`. A configured
 * `crematorJournalFile` is not written on a durable mount: it stays where the
 * owner left it as the archive.
 *
 * The line shape does not change: `kind`, `atMs` and the record's fields, one
 * JSON object per line. A failed write is dropped, because the journal is
 * evidence and must never change what the mount does.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRecentJournal } from '@cremator/core';
import { sessionStorage } from './storage.js';
import type { OpencodeJournalSink } from './plugin.js';

/** The session's own journal file, beside its mount state and ledger. */
export const JOURNAL_FILE = 'journal.jsonl';

/** The mount's journal: records that name no session. */
export const MOUNT_JOURNAL_FILE = 'mount-journal.jsonl';

/** How many records a reader returns when the caller names no count. */
export const RECENT_JOURNAL_RECORDS = 50;

/**
 * The journal path for one session. The id is encoded by `sessionStorage`, the
 * same collision-free encoder the ledger uses, so the journal sits beside the
 * ledger it belongs to. An unsafe id throws the storage error rather than
 * selecting another directory.
 */
export function sessionJournalPath(root: string, sessionId: string): string {
  return join(dirname(sessionStorage({ kind: 'durable', root }, sessionId).databasePath), JOURNAL_FILE);
}

/** The journal path for records that name no session. */
export function mountJournalPath(root: string): string {
  return join(root, MOUNT_JOURNAL_FILE);
}

/**
 * The fan-out key of the session sink. It is stable for one root, so a shared
 * mount writes each record once even when two activations hold the same root.
 */
export function sessionJournalSinkKey(root: string): string {
  return `session-journal:${root}`;
}

const sinks = new Map<string, OpencodeJournalSink>();

/**
 * The default sink of a durable mount. Every record is routed by its own
 * `sessionID`/`sessionId`: a non-empty string selects that session's file,
 * anything else selects the mount file. The returned sink is one object per
 * root, so a caller that asks twice does not create a second identity.
 */
export function createSessionJournalSink(root: string): OpencodeJournalSink {
  const existing = sinks.get(root);
  if (existing !== undefined) return existing;
  const made = new Set<string>();
  const sink: OpencodeJournalSink = (record) => {
    try {
      const sessionId = record['sessionID'] ?? record['sessionId'];
      const path = typeof sessionId === 'string' && sessionId !== ''
        ? sessionJournalPath(root, sessionId)
        : mountJournalPath(root);
      const dir = dirname(path);
      if (!made.has(dir)) {
        mkdirSync(dir, { recursive: true });
        made.add(dir);
      }
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // A session directory that vanished, or a failed mkdir/append, drops the
      // line: evidence only, never control flow.
    }
  };
  sinks.set(root, sink);
  return sink;
}

/** The most recent records of one session, read from that session's own file. */
export function readRecentSessionJournal(root: string, sessionId: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(sessionJournalPath(root, sessionId), limit);
}

/** The most recent mount records, read from the mount journal. */
export function readRecentMountJournal(root: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(mountJournalPath(root), limit);
}
