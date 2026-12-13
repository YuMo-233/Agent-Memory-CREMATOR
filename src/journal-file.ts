/**
 * ISSUE-1428 / ADR-0144: the journal's files.
 *
 * A record that names a session is appended to that session's own folder —
 * `<root>/sessions/<session-dir>/cremator-events.jsonl` beside `ledger.sqlite`
 * and `blobs/` — so deleting the session deletes its log, and reading one
 * session never scans another. A record that names no session (the mount's own
 * lines) goes to `<root>/mount-journal.jsonl`. The old shared file at
 * `<root>/cremator-events.jsonl` is never opened: it stays as the owner's
 * archive (ADR-0133's decision 1 is superseded for the location only).
 *
 * The line shape does not change: `kind`, `atMs` and the record's fields, one
 * JSON object per line. A failed write is dropped, because the journal is
 * evidence and must never change what the mount does.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRecentJournal } from '@cremator/core';
import { resolveSessionStorage } from './storage.js';
import type { RacoonsJournalSink } from './plugin.js';

/** The session's own journal file, beside its ledger and blobs. */
export const SESSION_JOURNAL_FILE = 'cremator-events.jsonl';

/** The mount's journal: records that name no session. */
export const MOUNT_JOURNAL_FILE = 'mount-journal.jsonl';

/** How many records a reader returns when the caller names no count. */
export const RECENT_JOURNAL_RECORDS = 50;

/**
 * The journal path for one session. The session id is encoded by
 * `resolveSessionStorage`, the same collision-free encoder the ledger uses, so
 * the journal sits beside the ledger it belongs to. An unsafe id throws the
 * storage error rather than selecting another directory.
 */
export function sessionJournalPath(root: string, sessionId: string): string {
  return join(dirname(resolveSessionStorage(root, sessionId).databasePath), SESSION_JOURNAL_FILE);
}

/** The journal path for records that name no session. */
export function mountJournalPath(root: string): string {
  return join(root, MOUNT_JOURNAL_FILE);
}

/**
 * The default sink of a durable mount. Every record is routed by its own
 * `sessionId`: a non-empty string selects that session's file, anything else
 * selects the mount file. Routing is by the record's own field, never by a
 * caller's claim about which session is current.
 */
export function createSessionJournalSink(root: string): RacoonsJournalSink {
  const made = new Set<string>();
  return (record) => {
    try {
      const sessionId = (record as { readonly sessionId?: unknown }).sessionId;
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
