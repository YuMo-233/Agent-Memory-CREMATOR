import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { readDurableReceipts, writeDurableReceipt } from '../src/mount-state.js';
import { createRacoonsMount, resolvePluginConfig, resolveSessionStorage, resolveStorage }
  from '../src/plugin.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, fakeSession, oversizedBody, step } from './support/fake-session.js';
import { attach, cleanup, fakeMount, kinds, preStep } from './support/fake-mount.js';

test('a scheduled forget is durable before the answer and replayed after a remount', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-forget-'));
  const root = join(dir, 'racoons');
  const journal1: JournalLine[] = [];
  const journal2: JournalLine[] = [];
  const forgetPath = () => join(dirname(resolveSessionStorage(root, 'session-forget').databasePath),
    'mount-state.json');
  const forgets = (): readonly unknown[] => {
    const state = JSON.parse(readFileSync(forgetPath(), 'utf8')) as
      { readonly forgets?: readonly unknown[] };
    return state.forgets ?? [];
  };
  const first = fakeMount(root, journal1, ESTIMATE_MESSAGE);
  const second = fakeMount(root, journal2, ESTIMATE_MESSAGE);
  try {
    await first.apply();
    const session = fakeSession('session-forget');
    attach(first, session);
    step(session, oversizedBody(40 * 1024));
    session.append('turn/end', { turn: 1 });
    await preStep(first.listeners, session);

    const forget = first.tools.find(tool => tool.name === 'forget');
    assert.notEqual(forget, undefined, 'the mount registered the forget tool');
    const answer = await forget?.execute({ path: 'big.txt' }) as { status?: string };
    assert.equal(answer.status, 'scheduled', 'the request is scheduled, not applied in-call');
    assert.equal(forgets().length, 1, 'the accepted request is durable BEFORE the answer left');
    await first.close();

    await second.apply();
    attach(second, session);
    await preStep(second.listeners, session);
    assert.equal(kinds(journal2, 'forget-recovered')[0]?.['count'], 1,
      'the remount reports the recovered request by count');
    assert.equal(kinds(journal2, 'forget').length, 1, 'the drain named the forget outcome');
    assert.equal(forgets().length, 0, 'the applied request leaves the durable queue');
  } finally {
    await first.close();
    await second.close();
    cleanup(dir);
  }
});

test('ISSUE-436: a durable receipt is collected once its applied row is durable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-receipts-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-receipts';
  const journal: JournalLine[] = [];
  const mount = fakeMount(root, journal, ESTIMATE_MESSAGE);
  const statePath = join(dirname(resolveSessionStorage(root, sessionId).databasePath),
    'mount-state.json');
  const receipts = (): readonly unknown[] => {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as
      { readonly receipts?: readonly unknown[] };
    return state.receipts ?? [];
  };
  try {
    await mount.apply();
    const session = fakeSession(sessionId);
    attach(mount, session);
    step(session, oversizedBody(40 * 1024), 'c1', 'a.txt', 1);
    step(session, oversizedBody(40 * 1024), 'c2', 'b.txt', 2);
    step(session, oversizedBody(40 * 1024), 'c3', 'c.txt', 3);
    session.append('turn/end', { turn: 3 });
    await preStep(mount.listeners, session);
    const forget = mount.tools.find(tool => tool.name === 'forget');
    assert.notEqual(forget, undefined, 'the mount registered the forget tool');
    for (const path of ['a.txt', 'b.txt', 'c.txt']) {
      const answer = await forget?.execute({ path }) as { status?: string };
      assert.equal(answer.status, 'scheduled', `${path} is queued`);
      await preStep(mount.listeners, session);
      const line = kinds(journal, 'forget').at(-1);
      assert.equal(line?.['status'], 'applied', `${path} applied through the ledger`);
    }
    assert.equal(receipts().length, 0,
      'each receipt is collected once its applied row is durable, so the file does not grow');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-417: the mount keeps a crash-window receipt with no applied row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-crash-window-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-crash-window';
  const intentId = 'crash-intent-1';
  const sha = 'a'.repeat(64);
  const target = resolveSessionStorage(root, sessionId);
  writeDurableReceipt(target, { intentId, sessionId, baseRevision: 'rev-0',
    resultRevision: 'rev-1', applicationSha256: sha, appliedAtMs: 1 } as never, () => {}, sessionId);
  const prepared = {
    async prepare() { throw new Error('unused'); },
    async append() { throw new Error('unused'); },
    async *events(id: string) {
      if (id !== sessionId) return;
      yield { sequence: 1, event: { kind: 'prepared', sessionId, atMs: 1,
        eventKey: `engine-prepared:${intentId}`, intentId,
        applicationSha256: sha } };
    },
    async recall() { throw new Error('unused'); },
    async close() {},
  };
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: () => {}, estimateMessage: ESTIMATE_MESSAGE,
    openLedger: async () => prepared as never,
  });
  try {
    const entry = await mount.sessionFor(sessionId, fakeSession(sessionId));
    assert.equal((await entry.port.lookupReceipt(intentId as never)).status, 'applied',
      'a prepared row with no applied row still resolves from its durable receipt');
    assert.equal(readDurableReceipts(target).length, 1,
      'the mount sweep collects only receipts the ledger already records as applied');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

runSuite("test/owed-work-across-unload.test.ts");

