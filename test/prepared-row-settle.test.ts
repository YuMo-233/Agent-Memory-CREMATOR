import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { writeDurableReceipt, writeRebuildBegin } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import { createRacoonsMount, resolvePluginConfig, resolveSessionStorage, resolveStorage }
  from '../src/plugin.js';
import { openLedger } from '../src/storage.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, fakeSession } from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { ledgerRows, preparableApplication } from './support/prepared-ledger.js';

test('ISSUE-956: an unresolvable prepared row is abandoned once at open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-settle-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-956-crash';
  const target = resolveSessionStorage(root, sessionId);
  const crash = preparableApplication(sessionId, 'node-crash', 'crash body\n', 'rev-1');
  const seed = await openLedger(target, { nowMs: () => 1 });
  const crashIntent = await seed.prepare(crash.application as never);
  await seed.close();

  const journal: JournalLine[] = [];
  const first = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => journal.push(record), estimateMessage: ESTIMATE_MESSAGE,
  });
  try {
    const session = fakeSession(sessionId);
    const entry = await first.sessionFor(sessionId, session);
    const abandoned = kinds(journal, 'intent-abandoned');
    assert.equal(abandoned.length, 1, 'exactly one open step line');
    assert.equal(abandoned[0]?.['intentId'], crashIntent.intentId, 'the unprovable row is the one closed');
    assert.equal(abandoned[0]?.['reason'], 'no-durable-receipt', 'the reason is named');
    assert.equal((await entry.port.lookupReceipt(crashIntent.intentId as never)).status, 'unknown',
      'core still sees no receipt; the close was a durable row, not a fabricated answer');

    await first.runPrune(session);
    const off = kinds(journal, 'prune-off');
    assert.equal(off.some(line => line['reason'] === 'recovery-pending'), false,
      'the settled row no longer stands every pass down');
    assert.equal(off.some(line => line['reason'] === 'no-window'), false,
      'an unknown window stands no pass down (ADR-0130)');
    assert.equal(journal.some(line => line['kind'] === 'prune-window-fallback'), true,
      'the pass names the fallback numbers it measured against instead');

    const record = await entry.ledger.recall(crash.recallId as never);
    assert.deepEqual(new Uint8Array(record.parts[0]?.bytes ?? new Uint8Array()), crash.body,
      'the archived bytes still answer their recall id');
    const rows = await ledgerRows(entry.ledger, sessionId);
    const closed = rows.filter(row => row.event.kind === 'abandoned');
    assert.equal(closed.length, 1, 'one durable abandoned row');
    const closedEvent = closed[0]?.event;
    assert.equal(closedEvent?.kind === 'abandoned' ? closedEvent.intentId : null,
      crashIntent.intentId);
    assert.match(closedEvent?.kind === 'abandoned' ? closedEvent.reason : '',
      /no durable tombstone/u, 'the durable row carries its reason');
  } finally {
    await first.close();
  }

  const journal2: JournalLine[] = [];
  const second = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => journal2.push(record), estimateMessage: ESTIMATE_MESSAGE,
  });
  try {
    const entry = await second.sessionFor(sessionId, fakeSession(sessionId));
    assert.equal(kinds(journal2, 'intent-abandoned').length, 0,
      'a second open writes no further close');
    const rows = await ledgerRows(entry.ledger, sessionId);
    assert.equal(rows.filter(row => row.event.kind === 'abandoned').length, 1,
      'the ledger still holds exactly one abandoned row');
  } finally {
    await second.close();
    cleanup(dir);
  }
});

test('ISSUE-956: a prepared row its seeded receipt answers is not abandoned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-settle-seeded-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-956-seeded';
  const target = resolveSessionStorage(root, sessionId);
  const seeded = preparableApplication(sessionId, 'node-seeded', 'seeded body\n', 'rev-2');
  const seed = await openLedger(target, { nowMs: () => 1 });
  const seededIntent = await seed.prepare(seeded.application as never);
  await seed.close();
  writeDurableReceipt(target, { intentId: seededIntent.intentId, sessionId,
    baseRevision: 'rev-2', resultRevision: 'rev-3',
    applicationSha256: seeded.applicationSha256 as never, appliedAtMs: 2 }, () => {}, sessionId);

  const journal: JournalLine[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => journal.push(record), estimateMessage: ESTIMATE_MESSAGE,
  });
  try {
    const entry = await mount.sessionFor(sessionId, fakeSession(sessionId));
    assert.equal(kinds(journal, 'intent-abandoned').length, 0,
      'the seeded receipt resolved the row before it was judged');
    assert.equal((await entry.port.lookupReceipt(seededIntent.intentId as never)).status, 'applied',
      'the receipt still answers its intent');
    const rows = await ledgerRows(entry.ledger, sessionId);
    assert.equal(rows.filter(row => row.event.kind === 'abandoned').length, 0,
      'no abandoned row was written for it');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-956: an open rebuild begin row keeps its prepared intent from the settle',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'racoons-settle-rebuild-'));
    const root = join(dir, 'racoons');
    const sessionId = 'session-956-rebuild';
    const target = resolveSessionStorage(root, sessionId);
    const rebuilding = preparableApplication(sessionId, 'node-rebuild', 'rebuild body\n',
      'rebuild:0');
    const orphan = preparableApplication(sessionId, 'node-orphan', 'orphan body\n', 'rev-orphan');
    const seed = await openLedger(target, { nowMs: () => 1 });
    const rebuildingIntent = await seed.prepare(rebuilding.application as never);
    const orphanIntent = await seed.prepare(orphan.application as never);
    await seed.close();
    const begin: RebuildBeginRecord = {
      sessionId, boundarySeq: 1, lastSeq: 0, shadowedSeqs: [],
      intentId: rebuildingIntent.intentId, removals: [], rows: [], openedAtMs: 1,
    };
    assert.ok(writeRebuildBegin(target, sessionId, begin, () => {}),
      'the open row stands before the mount');
    const journal: JournalLine[] = [];
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ crematorStorageRoot: root }),
      storage: resolveStorage({ root }, root),
      journal: (record) => journal.push(record), estimateMessage: ESTIMATE_MESSAGE,
    });
    try {
      const entry = await mount.sessionFor(sessionId, fakeSession(sessionId));
      const skipped = kinds(journal, 'intent-settle-skipped');
      assert.equal(skipped.length, 1, 'the rebuild-owned row is skipped and named');
      assert.equal(skipped[0]?.['intentId'], rebuildingIntent.intentId);
      assert.equal(skipped[0]?.['reason'], 'rebuild-begin-open');
      const abandoned = kinds(journal, 'intent-abandoned');
      assert.equal(abandoned.length, 1, 'the row with no begin record is still settled');
      assert.equal(abandoned[0]?.['intentId'], orphanIntent.intentId,
        'the settle closed the orphan, not the rebuild lane\'s intent');
      const rows = await ledgerRows(entry.ledger, sessionId);
      const closed = rows.filter(row => row.event.kind === 'abandoned');
      assert.equal(closed.length, 1, 'one durable abandoned row in total');
      assert.equal(closed[0]?.event.kind === 'abandoned' ? closed[0].event.intentId : null,
        orphanIntent.intentId);
      assert.equal(rows.some(row => row.event.kind === 'abandoned'
        && row.event.intentId === rebuildingIntent.intentId), false,
      'no abandonment was written behind the repair\'s back');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-956: a row the running process writes is not settled in-process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-settle-live-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-956-live';
  const target = resolveSessionStorage(root, sessionId);
  const journal: JournalLine[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => journal.push(record), estimateMessage: ESTIMATE_MESSAGE,
  });
  try {
    const session = fakeSession(sessionId);
    const entry = await mount.sessionFor(sessionId, session);
    const live = preparableApplication(sessionId, 'node-live', 'live body\n', 'rev-live');
    const liveIntent = await entry.ledger.prepare(live.application as never);
    await mount.runPrune(session);
    assert.equal(kinds(journal, 'intent-abandoned')
      .some(line => line['intentId'] === liveIntent.intentId), false,
    'the step never sees a row written in-process');
    assert.equal(kinds(journal, 'prune-off')
      .some(line => line['reason'] === 'recovery-pending'), true,
    'core keeps standing down on the unfinished row');
    const rows = await ledgerRows(entry.ledger, sessionId);
    assert.equal(rows.filter(row => row.event.kind === 'abandoned').length, 0,
      'no abandoned row was fabricated for it');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-956: a failed settle append is journaled and retried at the next open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-settle-fail-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-956-refused';
  const target = resolveSessionStorage(root, sessionId);
  const crash = preparableApplication(sessionId, 'node-refused', 'refused body\n', 'rev-1');
  const seed = await openLedger(target, { nowMs: () => 1 });
  const intent = await seed.prepare(crash.application as never);
  await seed.close();

  const journal: JournalLine[] = [];
  const inner = await openLedger(target, { nowMs: () => 2 });
  const first = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => journal.push(record), estimateMessage: ESTIMATE_MESSAGE,
    openLedger: async () => new Proxy(inner, {
      get: (base, property) => {
        if (property === 'append') {
          return async (event: { readonly kind: string }): Promise<unknown> => {
            if (event.kind === 'abandoned') throw new Error('the ledger refused the close');
            return base.append(event as never);
          };
        }
        const value = Reflect.get(base, property) as unknown;
        return typeof value === 'function' ? value.bind(base) : value;
      },
    }) as never,
  });
  try {
    await first.sessionFor(sessionId, fakeSession(sessionId));
    const failed = kinds(journal, 'prepared-settle-error');
    assert.equal(failed.length, 1, 'the failed append is named');
    assert.equal(failed[0]?.['fact'], 'abandoned-write');
    assert.equal(failed[0]?.['intentId'], intent.intentId);
    const rows = await ledgerRows(inner, sessionId);
    assert.equal(rows.filter(row => row.event.kind === 'abandoned').length, 0,
      'nothing was half-applied');
  } finally {
    await first.close();
    await inner.close();
  }

  const journal2: JournalLine[] = [];
  const second = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => journal2.push(record), estimateMessage: ESTIMATE_MESSAGE,
  });
  try {
    const entry = await second.sessionFor(sessionId, fakeSession(sessionId));
    assert.equal(kinds(journal2, 'intent-abandoned').length, 1,
      'the next open retries and closes the row once');
    assert.equal(kinds(journal2, 'prepared-settle-error').length, 0, 'the retry succeeded');
    const rows = await ledgerRows(entry.ledger, sessionId);
    assert.equal(rows.filter(row => row.event.kind === 'abandoned').length, 1,
      'exactly one abandoned row now stands');
  } finally {
    await second.close();
    cleanup(dir);
  }
});

runSuite("test/prepared-row-settle.test.ts");

