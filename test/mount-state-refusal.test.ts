import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import {
  MOUNT_STATE_FILE, clearRebuildHandoff, readDurableReceipts, readInstall, readPendingForgets,
  readRebuildHandoff, readRebuildRows, removeDurableReceipt, writeDurableReceipt, writeInstall,
  writePendingForgets, writeRebuildBegin, writeRebuildFinish, writeRebuildHandoff,
} from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import {
  PRUNE_ROUND_FILE, readKeptUnits, readPendingAppends, readPruneRound,
  readPruneTriggerState, readWithheldUnitIds, withTriggerScale, writePendingAppends,
  writePruneRound,
} from '../src/prune-round-store.js';
import { PruneWindowTrigger } from '@cremator/core';
import { openLedger, resolveSessionStorage } from '../src/storage.js';
import type { ResolvedRacoonsStorage } from '../src/storage.js';

type Line = { kind: string; [field: string]: unknown };

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-dsh-state-'));
}

const SESSION = 'session-499';
const INSTALL = { generation: 1, installedAtMs: 1, preInstallNodeIds: ['dsh:s:result:c1'],
  sessionId: SESSION };
const FORGET = { eventId: 'forget-1', unitId: 'unit-1', source: 'big.txt', label: null,
  ranges: [{ startLine: 1, endLineInclusive: 2 }] };
const RECEIPT = { intentId: 'intent-1', sessionId: SESSION, baseRevision: 'rev-0',
  resultRevision: 'rev-1', applicationSha256: 'a'.repeat(64), appliedAtMs: 2 };

function targetIn(dir: string): ResolvedRacoonsStorage {
  return resolveSessionStorage(dir, SESSION);
}

function stateFileOf(target: ResolvedRacoonsStorage): string {
  return join(target.databasePath.slice(0, target.databasePath.lastIndexOf('\\')),
    MOUNT_STATE_FILE);
}

function roundFileOf(target: ResolvedRacoonsStorage): string {
  return join(target.databasePath.slice(0, target.databasePath.lastIndexOf('\\')),
    PRUNE_ROUND_FILE);
}

function readOf(path: string): string {
  return readFileSync(path, 'utf8');
}

test('ISSUE-499: a transient read failure refuses the write and keeps sibling facts', async (t) => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const stateFile = stateFileOf(target);
    const journal: Line[] = [];
    assert.equal(writeInstall(target, INSTALL, () => {}, SESSION), true);
    assert.equal(writePendingForgets(target, [FORGET], () => {}, SESSION), true);
    const before = readFileSync(stateFile, 'utf8');
    const realRead = fs.readFileSync.bind(fs);
    t.mock.method(fs, 'readFileSync', ((path: fs.PathLike, ...rest: unknown[]) => {
      if (String(path).endsWith(MOUNT_STATE_FILE)) {
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return (realRead as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    const refused = writeDurableReceipt(target, RECEIPT as never,
      (kind, fields) => { journal.push({ kind, ...fields }); }, SESSION);
    t.mock.restoreAll();
    assert.equal(refused, false, 'the write refuses rather than republish a merged empty doc');
    assert.equal(readOf(stateFile), before, 'the install and forget facts are still on disk');
    const refusal = journal.find(line => line.kind === 'mount-state-error'
      && line['refused'] === true);
    assert.ok(refusal !== undefined, 'the refused read is named, not swallowed');
    assert.equal(refusal['fact'], 'receipts', 'the line names the fact it could not write');
    assert.match(String(refusal['reason']), /EBUSY/u, 'the failure carries its cause');
    assert.equal(writeDurableReceipt(target, RECEIPT as never, () => {}, SESSION), true);
    const doc = JSON.parse(readFileSync(stateFile, 'utf8')) as
      { install?: unknown; forgets?: unknown[]; receipts?: unknown[] };
    assert.deepEqual(doc.install, INSTALL, 'the install identity survives the later write');
    assert.deepEqual(doc.forgets, [FORGET], 'the owed forget survives the later write');
    assert.equal(doc.receipts?.length, 1, 'the receipt lands beside them');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-499: a malformed record read is named, never a silent empty list', () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const stateFile = stateFileOf(target);
    const journal: Line[] = [];
    mkdirSync(join(root, 'sessions', SESSION), { recursive: true });
    const named = (): Line | undefined => journal.find(line => line.kind === 'mount-state-error');
    writeFileSync(stateFile, `${JSON.stringify({ forgets: [{ eventId: 3 }] })}\n`, 'utf8');
    assert.deepEqual(readPendingForgets(target, (kind, fields) => { journal.push({ kind, ...fields }); },
      SESSION), [], 'the fail-open read still answers an empty queue');
    assert.equal(named()?.['fact'], 'forgets', 'the malformed forgets record is named');
    assert.match(String(named()?.['reason']), /structurally invalid/u, 'the defect is named');
    journal.length = 0;
    writeFileSync(stateFile, `${JSON.stringify({ receipts: [{ intentId: 'x' }] })}\n`, 'utf8');
    assert.deepEqual(readDurableReceipts(target, (kind, fields) => { journal.push({ kind, ...fields }); },
      SESSION), []);
    assert.equal(named()?.['fact'], 'receipts', 'the malformed receipts record is named');
    journal.length = 0;
    writeFileSync(stateFile, '{not json', 'utf8');
    assert.deepEqual(readDurableReceipts(target, (kind, fields) => { journal.push({ kind, ...fields }); },
      SESSION), [], 'an unreadable document still reads fail-open');
    assert.match(String(named()?.['reason']), /not valid JSON/u, 'the parse failure is named');
    journal.length = 0;
    writeFileSync(stateFile, `${JSON.stringify({ install: { generation: 'one' } })}\n`, 'utf8');
    assert.equal(readInstall(target, (kind, fields) => { journal.push({ kind, ...fields }); },
      SESSION), null, 'the fail-open read still answers fresh');
    assert.equal(named()?.['fact'], 'install', 'the malformed install record is named');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-499: an absent file is fresh and a good write preserves every fact', () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const journal: Line[] = [];
    const name = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    assert.equal(readInstall(target, name, SESSION), null, 'no file is no install');
    assert.deepEqual(readPendingForgets(target, name, SESSION), [], 'no file is no owed work');
    assert.deepEqual(readDurableReceipts(target, name, SESSION), [], 'no file is no receipt');
    assert.deepEqual(journal, [], 'an absent file is not a failure');
    assert.equal(writeInstall(target, INSTALL, () => {}, SESSION), true);
    assert.equal(writePendingForgets(target, [FORGET], () => {}, SESSION), true);
    assert.equal(writeDurableReceipt(target, RECEIPT as never, () => {}, SESSION), true);
    assert.deepEqual(readInstall(target), INSTALL);
    assert.deepEqual(readPendingForgets(target), [FORGET]);
    assert.equal(readDurableReceipts(target).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-499: the round store refuses a republish over a transient read failure', async (t) => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const roundFile = roundFileOf(target);
    const journal: Line[] = [];
    const record = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    const latch = { lastFireUsage: 100, belowSinceFire: false, baselinePending: true };
    assert.equal(writePruneRound(target, 4, record, SESSION, latch), true);
    assert.equal(writePendingAppends(target,
      [{ recordId: 'r1', bytesBase64: Buffer.from('owed').toString('base64') }], record, SESSION), true);
    const before = readFileSync(roundFile, 'utf8');
    const realRead = fs.readFileSync.bind(fs);
    const lockRoundFile = (): void => {
      t.mock.method(fs, 'readFileSync', ((path: fs.PathLike, ...rest: unknown[]) => {
        if (String(path).endsWith(PRUNE_ROUND_FILE)) {
          const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
          error.code = 'EBUSY';
          throw error;
        }
        return (realRead as (...args: unknown[]) => unknown)(path, ...rest);
      }) as typeof fs.readFileSync);
    };
    lockRoundFile();
    assert.equal(writePruneRound(target, 5, record, SESSION), false,
      'the round write refuses over an unreadable file');
    journal.length = 0;
    assert.equal(readPruneRound(target, record, SESSION), 0,
      'the read still fails open to 0');
    assert.match(String(journal.find(line => line.kind === 'prune-round-error')?.['reason']),
      /EBUSY/u, 'the transient read failure is named');
    t.mock.restoreAll();
    assert.equal(readFileSync(roundFile, 'utf8'), before,
      'the round, the latch and the append intent all survive the refusal');
    writeFileSync(roundFile, '{not json', 'utf8');
    assert.equal(writePruneRound(target, 6, () => {}, SESSION), true,
      'an unreadable-for-good file is replaced, not refused');
    assert.equal(readPruneRound(target), 6);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-906: a malformed receipt row is named and skipped, and valid siblings still read', () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const stateFile = stateFileOf(target);
    const journal: Line[] = [];
    const name = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    mkdirSync(join(root, 'sessions', SESSION), { recursive: true });
    const second = { ...RECEIPT, intentId: 'intent-2' };
    const bad = { intentId: 'intent-bad', appliedAtMs: 'two' };
    writeFileSync(stateFile, `${JSON.stringify({ receipts: [RECEIPT, bad, second] })}\n`, 'utf8');
    assert.deepEqual(readDurableReceipts(target, name, SESSION).map(row => row.intentId),
      ['intent-1', 'intent-2'], 'the valid receipt rows survive the malformed neighbour');
    const named = journal.find(line => line.kind === 'mount-state-error');
    assert.equal(named?.['fact'], 'receipts', 'the skip is named under the receipts fact');
    assert.match(String(named?.['reason']), /position 2/u,
      'the bad row is named by its position');
    assert.match(String(named?.['reason']), /skipping it/u, 'the read skips it, not the array');
    const third = { ...RECEIPT, intentId: 'intent-3' };
    assert.equal(writeDurableReceipt(target, third as never, name, SESSION), true,
      'a valid receipt write is not refused by its unreadable neighbour');
    const written = JSON.parse(readFileSync(stateFile, 'utf8')) as { receipts: unknown[] };
    assert.deepEqual(written.receipts, [RECEIPT, bad, second, third],
      'every row survives: the valid ones and the one this build cannot read');
    assert.equal(removeDurableReceipt(target, 'intent-1', name, SESSION), true);
    const removed = JSON.parse(readFileSync(stateFile, 'utf8')) as { receipts: unknown[] };
    assert.deepEqual(removed.receipts, [bad, second, third],
      'the unreadable row is never erased by a removal');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-906: a malformed rebuild row is named and skipped; only a begin refuses beside it', () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const stateFile = stateFileOf(target);
    const journal: Line[] = [];
    const name = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    mkdirSync(join(root, 'sessions', SESSION), { recursive: true });
    const begin: RebuildBeginRecord = { sessionId: SESSION, boundarySeq: 4, lastSeq: 9,
      shadowedSeqs: [5, 6], intentId: 'intent-open', removals: [], rows: [], openedAtMs: 3 };
    const bad = { begin: { sessionId: SESSION } };
    writeFileSync(stateFile, `${JSON.stringify({ rebuilds: [bad, { begin }] })}\n`, 'utf8');
    const rows = readRebuildRows(target, 0, name, SESSION);
    assert.equal(rows.length, 1, 'the valid rebuild row survives the malformed neighbour');
    assert.equal(rows[0]?.begin.intentId, 'intent-open');
    assert.equal(rows[0]?.open, true, 'and it still reads as the open row it is');
    const skipped = journal.find(line => line.kind === 'mount-state-error');
    assert.equal(skipped?.['fact'], 'rebuilds', 'the skip is named under the rebuilds fact');
    assert.match(String(skipped?.['reason']), /position 1/u,
      'the bad row is named by its position');
    assert.equal(writeRebuildBegin(target, SESSION,
      { ...begin, boundarySeq: 20, intentId: 'intent-second' }, name), false,
    'the begin write refuses over the unreadable row alone');
    const refusal = journal.filter(line => line.kind === 'mount-state-error'
      && line['fact'] === 'rebuilds' && line['phase'] === 'begin').at(-1);
    assert.match(String(refusal?.['reason']), /position 1/u,
      'the refusal names the row that stopped it');
    assert.equal(writeRebuildFinish(target, SESSION, [], 5, name), true,
      'the finish write is not refused by the unreadable neighbour');
    const finished = JSON.parse(readFileSync(stateFile, 'utf8')) as { rebuilds: unknown[] };
    assert.deepEqual(finished.rebuilds[0], bad, 'the unreadable row is kept verbatim');
    assert.equal((finished.rebuilds[1] as { finish?: unknown }).finish !== undefined, true,
      'the valid open row is finished beside it');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-1125: a queue publish merges the peer mount rows instead of republishing its own',
  async () => {
    const root = scratch();
    try {
      const target = targetIn(root);
      const ledger = await openLedger(target, { nowMs: () => 1 });
      await ledger.close();
      const f1 = { ...FORGET, eventId: 'forget-a1' };
      const f2 = { ...FORGET, eventId: 'forget-b2', unitId: 'unit-2' };
      assert.equal(writePendingForgets(target, [f1], () => {}, SESSION), true);
      const mountA = readPendingForgets(target, undefined, SESSION);
      const mountB = readPendingForgets(target, undefined, SESSION);
      assert.deepEqual(mountB.map(row => row.eventId), ['forget-a1']);
      assert.equal(writePendingForgets(target, [...mountB, f2], () => {}, SESSION), true);
      assert.deepEqual(readPendingForgets(target).map(row => row.eventId),
        ['forget-a1', 'forget-b2']);
      const remainder = mountA.filter(row => row.eventId !== 'forget-a1');
      assert.equal(writePendingForgets(target, remainder, () => {}, SESSION, ['forget-a1']),
        true);
      assert.deepEqual(readPendingForgets(target).map(row => row.eventId), ['forget-b2'],
        'the peer mount accepted forget survives A drain');
      assert.deepEqual(readPendingForgets(target).map(row => row.unitId), ['unit-2']);

      const r1 = { recordId: 'record-a1', bytesBase64: Buffer.from('one').toString('base64') };
      const r2 = { recordId: 'record-b2', bytesBase64: Buffer.from('two').toString('base64') };
      assert.equal(writePendingAppends(target, [r1], () => {}, SESSION), true);
      const appendA = readPendingAppends(target, undefined, SESSION);
      const appendB = readPendingAppends(target, undefined, SESSION);
      assert.deepEqual(appendB.map(row => row.recordId), ['record-a1']);
      assert.equal(writePendingAppends(target, [...appendB, r2], () => {}, SESSION), true);
      assert.deepEqual(readPendingAppends(target).map(row => row.recordId),
        ['record-a1', 'record-b2']);
      assert.equal(writePendingAppends(target,
        appendA.filter(row => row.recordId !== 'record-a1'), () => {}, SESSION, ['record-a1']),
        true);
      assert.deepEqual(readPendingAppends(target).map(row => row.recordId), ['record-b2'],
        'the peer mount committed append survives A drain');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

test('ISSUE-1128: a pass publish merges the peer mount withheld ids and kept rows', async () => {
  const root = scratch();
  try {
    const target = targetIn(root);
    const ledger = await openLedger(target, { nowMs: () => 1 });
    await ledger.close();
    const kept = { unitId: 'u1', nodeId: 'dsh:s-1128:result:c1',
      kind: 'tool-result' as const };
    assert.equal(writePruneRound(target, 1, () => {}, SESSION, undefined, ['u1'], [kept]), true);
    assert.deepEqual(readWithheldUnitIds(target), ['u1']);
    assert.deepEqual(readKeptUnits(target), [kept]);
    assert.equal(writePruneRound(target, 2, () => {}, SESSION, undefined, [], []), true);
    assert.deepEqual(readWithheldUnitIds(target), ['u1'], 'B pass keeps the withheld id');
    assert.deepEqual(readKeptUnits(target), [kept], 'B pass keeps the T1 keep row');
    assert.deepEqual(readWithheldUnitIds(target), ['u1']);
    assert.deepEqual(readKeptUnits(target).map(row => row.unitId), ['u1']);
    assert.equal(writePruneRound(target, 3, () => {}, SESSION, undefined, [], [], ['u1']), true);
    assert.deepEqual(readWithheldUnitIds(target), []);
    assert.deepEqual(readKeptUnits(target), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-1150: a release write leaves the latch the pass wrote in the file', async () => {
  const root = scratch();
  try {
    const mountA = targetIn(root);
    const mountB = targetIn(root);
    const ledger = await openLedger(mountA, { nowMs: () => 1 });
    await ledger.close();
    const postPass = { lastFireUsage: 250_000, belowSinceFire: false, baselinePending: true };
    assert.equal(writePruneRound(mountA, 1, () => {}, SESSION,
      withTriggerScale(postPass, 'host')), true);
    assert.equal(writePruneRound(mountB, 0, () => {}, SESSION,
      undefined, [], [], ['u1']), true);
    const durable = readPruneTriggerState(mountB);
    assert.equal(durable?.lastFireUsage, 250_000,
      'the release write leaves the pass latch in the file');
    assert.equal(durable?.baselinePending, true, 'the post-pass baseline flag survives');
    assert.equal(durable?.scale, 'host', 'the baseline scale the pass wrote survives');
    assert.equal(readPruneRound(mountB), 1, 'the release write keeps the higher ordinal');
    assert.deepEqual(readWithheldUnitIds(mountB), [], 'the released id is gone');
    const restart = new PruneWindowTrigger(400_000, 60_000);
    assert.ok(durable !== null, 'a restart reads a latch back');
    if (durable !== null) restart.restore(durable);
    assert.equal(restart.observe(250_000), false,
      'the restored post-pass latch treats 250,000 as its baseline');
    const stale = new PruneWindowTrigger(400_000, 60_000);
    stale.restore({ lastFireUsage: 100_000, belowSinceFire: false, baselinePending: false });
    assert.equal(stale.observe(250_000), true,
      'the stale seed fires, which is the duplicate this write keeps out');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function handoffVerdictOf(unitId: string): {
  readonly unitId: string; readonly kind: string; readonly action: string;
  readonly keepWhole: boolean; readonly nodeSeq: number | null; readonly digest: string;
} {
  return { unitId, kind: 'tool-call-arguments', action: 'forgetall', keepWhole: false,
    nodeSeq: 1, digest: `${unitId}-digest` };
}

function handoffUnitOf(unitId: string): {
  readonly kind: 'tool-call-arguments'; readonly unitId: string; readonly nodeId: string;
  readonly bytesBase64: string; readonly callId: string; readonly callOrdinal: number;
  readonly toolName: string | null;
} {
  return { kind: 'tool-call-arguments', unitId, nodeId: `dsh:s:${unitId}`,
    bytesBase64: Buffer.from(unitId).toString('base64'), callId: `call-${unitId}`,
    callOrdinal: 1, toolName: 'read' };
}

test('ISSUE-1151: a hand-off write merges the peer batch, a clear removes only its units',
  async () => {
    const root = scratch();
    try {
      const mountA = targetIn(root);
      const mountB = targetIn(root);
      const ledger = await openLedger(mountA, { nowMs: () => 1 });
      await ledger.close();
      assert.equal(writeRebuildHandoff(mountA, { sessionId: SESSION,
        verdicts: [handoffVerdictOf('unit-a')], removedUnits: [handoffUnitOf('unit-a')] },
      () => {}), true);
      assert.equal(writeRebuildHandoff(mountB, { sessionId: SESSION,
        verdicts: [handoffVerdictOf('unit-b')], removedUnits: [handoffUnitOf('unit-b')] },
      () => {}), true);
      for (const target of [mountA, mountB]) {
        const seeded = readRebuildHandoff(target, undefined, SESSION);
        assert.deepEqual(seeded?.verdicts.map(row => row.unitId), ['unit-a', 'unit-b'],
          'both mounts verdicts survive the second write');
        assert.deepEqual(seeded?.removedUnits.map(row => row.unitId), ['unit-a', 'unit-b'],
          'both mounts removed units survive the second write');
      }
      assert.equal(clearRebuildHandoff(mountA, SESSION, ['unit-a'], () => {}), true);
      const left = readRebuildHandoff(mountB, undefined, SESSION);
      assert.deepEqual(left?.verdicts.map(row => row.unitId), ['unit-b'],
        'the peer mount batch survives A clear');
      assert.deepEqual(left?.removedUnits.map(row => row.unitId), ['unit-b'],
        'the peer removed unit survives A clear');
      assert.equal(clearRebuildHandoff(mountB, SESSION, ['unit-b'], () => {}), true);
      assert.equal(readRebuildHandoff(mountA, undefined, SESSION), null,
        'the last batch took the fact with it');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

runSuite("test/mount-state-refusal.test.ts");

