import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import type { Ledger } from '@cremator/core';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { openLedger } from '../src/storage.js';
import type { RebuildPendingVerdict } from '../src/rebuild-plan.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

interface MissingTestSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
}

interface OnContext {
  on(event: string, listener: unknown, options?: unknown): unknown;
  waterfall(scope: unknown, event: string, payload: unknown,
    next: () => Promise<unknown>): Promise<unknown>;
}

const verdictOf = (unitId: string): RebuildPendingVerdict => ({
  unitId, kind: 'assistant-reasoning', action: 'forgetall', nodeSeq: null,
  digest: sha256Sync(toBytes(`reasoning ${unitId}`)),
});

test('rebuild-hook-missing: one silent step raises the line once per pass round (ISSUE-694, ISSUE-858 spend)', async () => {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const { scopeTarget } = await load('dsh-scope/lib/index.js') as {
    scopeTarget: (target: unknown, agent: unknown) => unknown;
  };

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-missing-'));
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<MissingTestSession>(ctx, {
      id: 'rebuild-missing-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    const agent = { session: live, options: {} };
    const preStep = (turn: number, step: number, messages?: readonly unknown[]):
      Promise<unknown> => (ctx as OnContext).waterfall(
        scopeTarget(agent, agent), 'agent/pre-step',
        { agent, messages: messages ?? [], turn, step, signal: new AbortController().signal },
        async () => ({ kind: 'enter' }));

    const root = join(home, 'storages', 'missing');
    const sink: RacoonsJournalRecord[] = [];
    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
      readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
    const handoffs = new Map<string, RebuildHandoff>();
    await createRacoonsPlugin({
      storage: { root },
      openLedger: async (sessionId: string): Promise<Ledger> => {
        const ledger = await openLedger(
          resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, sessionId),
          { nowMs: () => Date.now() });
        ledgers.push(ledger);
        return ledger;
      },
      journal: (record) => sink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: handoffs,
    }).apply(ctx as DshMountContext, {});

    handoffs.set(live.id, { verdicts: [verdictOf('unit-missing-1')], removedUnits: new Map() });
    const marker = { id: 'marker-missing', source: { kind: 'cremator' } };
    const rejected = await preStep(1, 1, [marker]);
    assert.deepEqual(rejected, { kind: 'reject' }, 'the marker step was rejected');
    assert.equal(kindsOf(sink, 'rebuild-hook-missing').length, 0,
      'a pending verdict with no step opened raises nothing');
    await preStep(1, 2);
    assert.equal(kindsOf(sink, 'rebuild-hook-missing').length, 0,
      'no step had opened since the pass, so this pre-step raises nothing');

    await preStep(1, 3);
    const first = kindsOf(sink, 'rebuild-hook-missing');
    assert.equal(first.length, 1, `one silent step raised the line once (sink: ${
      sink.map((record) => record.kind).join(', ')})`);
    const firstRecord = first[0];
    assert.ok(firstRecord !== undefined);
    assert.equal(firstRecord['sessionId'], live.id);
    assert.equal(firstRecord['turn'], 1);
    assert.equal(firstRecord['step'], 3);

    await preStep(1, 4);
    assert.equal(kindsOf(sink, 'rebuild-hook-missing').length, 1,
      'the same pass round journals once');

    handoffs.set(live.id, { verdicts: [verdictOf('unit-missing-2')], removedUnits: new Map() });
    await preStep(2, 1);
    await preStep(2, 2);
    const rounds = kindsOf(sink, 'rebuild-hook-missing');
    assert.equal(rounds.length, 2, 'a new pass round raises the line once');
    assert.equal(rounds[1]?.['turn'], 2);
    assert.equal(rounds[1]?.['step'], 2);

    const seed = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };
    handoffs.set(live.id, { verdicts: [verdictOf('unit-missing-3')], removedUnits: new Map() });
    await preStep(3, 1);
    const abortedRequest = new AbortController();
    abortedRequest.abort();
    await (ctx as OnContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 3, step: 1, signal: abortedRequest.signal },
      async () => seed);
    const abortedSkips = kindsOf(sink, 'rebuild-skipped')
      .filter((record) => record['reason'] === 'aborted');
    assert.equal(abortedSkips.length, 1,
      'the dispatch reached the listener and the aborted request landed no block');
    await preStep(3, 2);
    assert.equal(kindsOf(sink, 'rebuild-hook-missing').length, 2,
      'a step whose dispatch reached the listener raises nothing');
    await preStep(3, 3);
    const afterSilent = kindsOf(sink, 'rebuild-hook-missing');
    assert.equal(afterSilent.length, 3, 'the next silent step raises the line once');
    assert.equal(afterSilent[2]?.['turn'], 3);
    assert.equal(afterSilent[2]?.['step'], 3);

    handoffs.clear();
    const memorySink: RacoonsJournalRecord[] = [];
    const memoryHandoffs = new Map<string, RebuildHandoff>();
    await createRacoonsPlugin({
      storage: { databasePath: ':memory:' },
      journal: (record) => memorySink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: memoryHandoffs,
    }).apply(ctx as DshMountContext, {});
    memoryHandoffs.set(live.id, { verdicts: [verdictOf('unit-missing-4')], removedUnits: new Map() });
    await preStep(4, 1);
    await (ctx as OnContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 4, step: 1, signal: new AbortController().signal },
      async () => seed);
    const refused = memorySink.filter(
      (record) => record.kind === 'rebuild-refused') as readonly Record<string, unknown>[];
    assert.equal(refused.length, 1, 'the dispatch reached the listener and was refused by name');
    assert.equal(refused[0]?.['reason'], 'no-storage-root');
    const withheld = memorySink.filter(
      (record) => record.kind === 'rebuild-withheld') as readonly Record<string, unknown>[];
    assert.equal(withheld.length, 1, 'the final refusal wrote one withheld line per verdict');
    assert.equal(withheld[0]?.['reason'], 'no-storage-root');
    assert.equal(memoryHandoffs.has(live.id), false, 'the final refusal spent the batch');
    await preStep(4, 2);
    await preStep(4, 3);
    assert.equal(kindsOf(memorySink, 'rebuild-hook-missing').length, 0,
      'a spent batch leaves nothing for the watch to report');

    await store.flush(live);
  } finally {
    for (const ledger of ledgers) {
      try { await ledger.close(); } catch {  }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

runSuite("test/rebuild-hook-missing.test.ts");
