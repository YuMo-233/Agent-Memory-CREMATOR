import assert from 'node:assert/strict';
import { runSuite, test } from '../../../test/support/cases.mjs';
import { RacoonsEngine } from '../src/engine/engine.js';
import type { ApplicationPort, EngineInput } from '../src/engine/types.js';
import type { SessionSnapshot } from '../src/types/transcript.js';
import type { TelemetryEvent } from '../src/types/telemetry.js';
import type { Rule } from '../src/rules/types.js';
import { fixture } from './engine-fixtures.js';
import { MemoryBlobStore } from '../src/ledger/memory-blob-store.js';
import { SqliteLedger } from '../src/ledger/sqlite-ledger.js';

const badRule: Rule = {
  id: 'bad', plan: context => ({ ruleId: 'bad', baseRevision: `${context.snapshot.revision}:stale`,
    removals: [], notes: [], operations: [] }),
};

test('a refused plan applies nothing, replays as rejected, and keeps recall available', async () => {
  const f = await fixture();
  const first = await RacoonsEngine.open(f.options);
  await first.process(f.present);
  assert.equal((await first.process(f.prune)).status, 'applied');
  const recallId = [...f.ledger.recalls.keys()][0];
  assert.ok(recallId);
  const options = { ...f.options, rules: [badRule] };
  const engine = await RacoonsEngine.open(options);
  assert.equal((await engine.process({ kind: 'at-rest', eventId: 'bad-1', reason: 'step' })).status, 'rejected');
  const reopened = await RacoonsEngine.open(options);
  assert.equal((await reopened.process({ kind: 'at-rest', eventId: 'bad-2', reason: 'step' })).status, 'rejected');
  assert.deepEqual((await reopened.recall(recallId)).parts[0]?.bytes, f.first.bytes);
  const recovered = await RacoonsEngine.open(f.options);
  assert.equal((await recovered.process({ kind: 'at-rest', eventId: 'after-refusal', reason: 'step' })).status,
    'unchanged');
});

test('unknown apply blocks the next process call until host outcome is known', async () => {
  const f = await fixture();
  const engine = await RacoonsEngine.open(f.options);
  await engine.process(f.present);
  f.port.outcome = 'unknown';
  f.port.lookup = 'unknown';
  assert.equal((await engine.process(f.prune)).status, 'recovery-pending');
  assert.equal((await engine.process({ ...f.prune, eventId: 'next' })).status, 'recovery-pending');
  assert.equal(f.port.requests.length, 1);
  f.port.lookup = 'not-applied';
  assert.equal((await engine.process(f.prune)).status, 'unchanged');
  assert.equal(f.port.requests.length, 1);
});

test('same event is idempotent in one engine, concurrently, and after reopen', async () => {
  const f = await fixture();
  const engine = await RacoonsEngine.open(f.options);
  await engine.process(f.present);
  const outcomes = await Promise.all([engine.process(f.prune), engine.process(f.prune)]);
  assert.equal(outcomes[0]?.intentId, outcomes[1]?.intentId);
  assert.equal((await (await RacoonsEngine.open(f.options)).process(f.prune)).status, 'applied');
  assert.equal(f.port.requests.length, 1);
});

test('archive failure never calls the host; missing receipt write enters recovery', async () => {
  const f = await fixture();
  f.ledger.failPrepare = true;
  const first = await RacoonsEngine.open(f.options);
  await first.process(f.present);
  assert.equal((await first.process(f.prune)).status, 'recovery-pending');
  assert.equal(f.port.requests.length, 0);
  const second = await fixture();
  second.ledger.failApplied = true;
  const engine = await RacoonsEngine.open(second.options);
  await engine.process(second.present);
  assert.equal((await engine.process(second.prune)).status, 'recovery-pending');
  second.ledger.failApplied = false;
  assert.equal((await engine.process(second.prune)).status, 'applied');
  assert.equal(second.port.requests.length, 1);
});

test('a malformed event is refused by code and the next pass still applies', async () => {
  const f = await fixture();
  const engine = await RacoonsEngine.open(f.options);
  await engine.process(f.present);
  const malformed = { kind: 'prune', eventId: 'malformed-1', round: 1,
    verdicts: null, window: 200_000 } as unknown as EngineInput;
  const refused = await engine.process(malformed);
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.validation?.ok, false);
  assert.equal(refused.validation?.issues[0]?.code, 'invalid-plan');
  const row = f.ledger.entries.find(({ event }) => event.kind === 'validation'
    && event.eventId === 'malformed-1')?.event;
  assert.ok(row?.kind === 'validation', 'the malformed event appends one validation row');
  assert.equal(row.issues[0]?.code, 'invalid-plan');
  assert.equal((await engine.process(f.prune)).status, 'applied',
    'the malformed event did not permanently fault the engine');
});

test('a timed-out or aborted pass releases the queue for later passes', async () => {
  const f = await fixture();
  const engine = await RacoonsEngine.open(f.options);
  const healthy = f.port.snapshot.bind(f.port);
  let hang = true;
  f.port.snapshot = async (): Promise<SessionSnapshot> => hang
    ? new Promise<never>(() => undefined) : healthy();
  const timed = await engine.process({ kind: 'at-rest', eventId: 'hung', reason: 'step' }, 20);
  assert.equal(timed.status, 'recovery-pending', 'a timed-out pass answers a named result');
  hang = false;
  assert.equal((await engine.process({ kind: 'at-rest', eventId: 'after-timeout',
    reason: 'step' })).status, 'unchanged', 'the queue is released after a timeout');
  const healthyAgain = f.port.snapshot.bind(f.port);
  let hangAgain = true;
  f.port.snapshot = async (): Promise<SessionSnapshot> => hangAgain
    ? new Promise<never>(() => undefined) : healthyAgain();
  const controller = new AbortController();
  const aborted = engine.process({ kind: 'at-rest', eventId: 'aborted', reason: 'step' },
    controller.signal);
  controller.abort();
  assert.equal((await aborted).status, 'recovery-pending', 'an aborted pass answers a named result');
  hangAgain = false;
  assert.equal((await engine.process({ kind: 'at-rest', eventId: 'after-abort',
    reason: 'step' })).status, 'unchanged', 'the queue is released after an abort');
});

test('not-applied leaves the transcript untouched and is not replayed after reopen', async () => {
  const f = await fixture();
  const engine = await RacoonsEngine.open(f.options);
  await engine.process(f.present);
  const before = structuredClone(f.port.live);
  f.port.outcome = 'not-applied';
  assert.equal((await engine.process(f.prune)).status, 'unchanged');
  assert.deepEqual(f.port.live, before);
  await (await RacoonsEngine.open(f.options)).process(f.prune);
  assert.equal(f.port.requests.length, 1);
});

test('ISSUE-1454: a controlled pass keeps the port refusal code and detail', async () => {
  const f = await fixture();
  const port: ApplicationPort = {
    snapshot: () => f.port.snapshot(),
    apply: request => f.port.apply(request),
    lookupReceipt: intentId => f.port.lookupReceipt(intentId),
    refusal: () => ({ code: 'price-unavailable', detail: 'no meter' }),
  };
  const engine = await RacoonsEngine.open({ ...f.options, port });
  await engine.process(f.present);
  f.port.outcome = 'not-applied';

  const signal = new AbortController().signal;
  assert.equal(signal.aborted, false);
  assert.equal((await engine.process(f.prune, signal)).status, 'unchanged');

  const abandoned = f.ledger.entries.find(({ event }) => event.kind === 'abandoned');
  assert.ok(abandoned?.event.kind === 'abandoned');
  assert.equal(abandoned.event.code, 'price-unavailable');
  assert.equal(abandoned.event.detail, 'no meter');
});

test('ISSUE-824: a refused apply names its reason on the result; nothing to remove names none', async () => {
  const f = await fixture();
  const engine = await RacoonsEngine.open(f.options);
  const idle = await engine.process(f.present);
  assert.equal(idle.status, 'unchanged');
  assert.equal('reason' in idle, false, 'an unchanged with nothing to remove carries no reason');
  f.port.outcome = 'not-applied';
  const refused = await engine.process(f.prune);
  assert.equal(refused.status, 'unchanged');
  assert.equal(refused.reason, 'host-error');
  const abandoned = f.ledger.entries.find(({ event }) => event.kind === 'abandoned');
  assert.equal(abandoned?.event.kind === 'abandoned' ? abandoned.event.reason : undefined, refused.reason,
    'the result names the same reason as the ledger row');
  f.port.outcome = 'unknown';
  const unknown = await engine.process({ ...f.prune, eventId: 'prune-unknown' });
  assert.equal(unknown.status, 'recovery-pending');
  assert.equal('reason' in unknown, false, 'an unknown outcome carries no reason');
});

runSuite("packages/core/test/engine.test.ts");

