import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import {
  MOUNT_STATE_FILE, readPendingForgets, writePendingForgets,
} from '../src/mount-state.js';
import {
  PRUNE_ROUND_FILE, readKeptUnits, readWithheldUnitIds, writePruneRound,
} from '../src/prune-round-store.js';
import { openLedger, resolveSessionStorage } from '../src/storage.js';
import type { ResolvedRacoonsStorage } from '../src/storage.js';

type Line = { kind: string; [field: string]: unknown };

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-store-row-loss-'));
}

const SESSION = 'session-1390';
const FORGET = { eventId: 'forget-1', unitId: 'unit-1', source: 'big.txt', label: null,
  ranges: [{ startLine: 1, endLineInclusive: 2 }] };
const FORGET_2 = { ...FORGET, eventId: 'forget-2', unitId: 'unit-2' };
const FORGET_3 = { ...FORGET, eventId: 'forget-3', unitId: 'unit-3' };
const KEPT = { unitId: 'u1', nodeId: 'dsh:s-1390:result:c1', kind: 'tool-result' as const };
const KEPT_2 = { unitId: 'u2', nodeId: 'dsh:s-1390:result:c2', kind: 'tool-result' as const };
const KEPT_3 = { unitId: 'u3', nodeId: 'dsh:s-1390:result:c3', kind: 'tool-result' as const };

function targetIn(dir: string): ResolvedRacoonsStorage {
  return resolveSessionStorage(dir, SESSION);
}

function stateFileOf(target: ResolvedRacoonsStorage): string {
  return join(dirname(target.databasePath), MOUNT_STATE_FILE);
}

function roundFileOf(target: ResolvedRacoonsStorage): string {
  return join(dirname(target.databasePath), PRUNE_ROUND_FILE);
}

function lineOf(journal: readonly Line[], fact: string): Line | null {
  return journal.filter(line => line['fact'] === fact).at(-1) ?? null;
}

test('ISSUE-1391: one unreadable forget row does not hide its siblings', () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const journal: Line[] = [];
    const name = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    mkdirSync(dirname(stateFileOf(target)), { recursive: true });
    writeFileSync(stateFileOf(target),
      `${JSON.stringify({ version: 1, forgets: [FORGET, { eventId: 3 }, FORGET_2] })}\n`,
      'utf8');
    assert.deepEqual(readPendingForgets(target, name, SESSION).map(row => row.eventId),
      ['forget-1', 'forget-2'], 'the valid rows beside a bad one still read');
    const line = lineOf(journal, 'forgets');
    assert.match(String(line?.['reason']),
      /1 structurally invalid row at position 2; skipping it/u,
      'the skipped row and the count are named');
    assert.equal(writePendingForgets(target, [FORGET_3], () => {}, SESSION), true);
    assert.deepEqual(readPendingForgets(target).map(row => row.eventId),
      ['forget-1', 'forget-2', 'forget-3'], 'the write keeps the rows it read');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-1391: one unreadable kept or withheld row does not empty the list', async () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const ledger = await openLedger(target, { nowMs: () => 1 });
    await ledger.close();
    const journal: Line[] = [];
    const name = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    writeFileSync(roundFileOf(target), `${JSON.stringify({ round: 1,
      keptUnits: [KEPT, { unitId: 'u9', nodeId: 'dsh:s-1390:result:c9', kind: 'bogus' },
        KEPT_2],
      withheldUnitIds: ['w1', 7, 'w2'] })}\n`, 'utf8');
    assert.deepEqual(readKeptUnits(target, name, SESSION), [KEPT, KEPT_2],
      'the keeps beside a bad row still read');
    assert.deepEqual(readWithheldUnitIds(target, name, SESSION), ['w1', 'w2'],
      'the withheld ids beside a bad entry still read');
    assert.match(String(lineOf(journal, 'keptUnits')?.['reason']),
      /1 structurally invalid row at position 2; skipping it/u,
      'the skipped keep row is named with its count');
    assert.match(String(lineOf(journal, 'withheldUnitIds')?.['reason']),
      /1 structurally invalid row at position 2; skipping it/u,
      'the skipped withheld entry is named with its count');
    assert.equal(writePruneRound(target, 2, () => {}, SESSION, undefined, [], [KEPT_3]),
      true);
    assert.deepEqual(readKeptUnits(target).map(row => row.unitId), ['u1', 'u2', 'u3'],
      'the write keeps every keep row it read');
    assert.deepEqual(readWithheldUnitIds(target), ['w1', 'w2'],
      'the write keeps every withheld id it read');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

runSuite('test/store-row-loss.test.ts');