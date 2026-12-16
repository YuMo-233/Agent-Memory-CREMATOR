import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRecentJournal } from '@cremator/core';
import { sessionStorage } from './storage.js';
import type { OpencodeJournalSink } from './plugin.js';

export const JOURNAL_FILE = 'journal.jsonl';

export const MOUNT_JOURNAL_FILE = 'mount-journal.jsonl';

export const RECENT_JOURNAL_RECORDS = 50;

export function sessionJournalPath(root: string, sessionId: string): string {
  return join(dirname(sessionStorage({ kind: 'durable', root }, sessionId).databasePath), JOURNAL_FILE);
}

export function mountJournalPath(root: string): string {
  return join(root, MOUNT_JOURNAL_FILE);
}

export function sessionJournalSinkKey(root: string): string {
  return `session-journal:${root}`;
}

const sinks = new Map<string, OpencodeJournalSink>();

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
    }
  };
  sinks.set(root, sink);
  return sink;
}

export function readRecentSessionJournal(root: string, sessionId: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(sessionJournalPath(root, sessionId), limit);
}

export function readRecentMountJournal(root: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(mountJournalPath(root), limit);
}
