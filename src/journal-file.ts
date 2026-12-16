import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRecentJournal } from '@cremator/core';
import { resolveSessionStorage } from './storage.js';
import type { RacoonsJournalSink } from './plugin.js';

export const SESSION_JOURNAL_FILE = 'cremator-events.jsonl';

export const MOUNT_JOURNAL_FILE = 'mount-journal.jsonl';

export const RECENT_JOURNAL_RECORDS = 50;

export function sessionJournalPath(root: string, sessionId: string): string {
  return join(dirname(resolveSessionStorage(root, sessionId).databasePath), SESSION_JOURNAL_FILE);
}

export function mountJournalPath(root: string): string {
  return join(root, MOUNT_JOURNAL_FILE);
}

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
    }
  };
}

export function readRecentSessionJournal(root: string, sessionId: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(sessionJournalPath(root, sessionId), limit);
}

export function readRecentMountJournal(root: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(mountJournalPath(root), limit);
}
