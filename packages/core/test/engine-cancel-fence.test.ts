
import assert from 'node:assert/strict';
import { runSuite, test } from '../../../test/support/cases.mjs';
import { RacoonsEngine } from '../src/engine/engine.js';
import type { SessionSnapshot } from '../src/types/transcript.js';
import type { TelemetryEvent } from '../src/types/telemetry.js';
import { fixture } from './engine-fixtures.js';

test('a cancelled pass performs no late host or ledger writes while the next pass runs (ISSUE-310)', async () => {
  const f = await fixture();
  const before = structuredClone(f.port.live);

  let released = false;
  let settle: () => void = () => undefined;
  const orphanSettled = new Promise<void>(resolve => { settle = resolve; });
  const options = { ...f.options, onTelemetry: (event: TelemetryEvent) => {
    if (!released) return;
    if (event.kind === 'error' || event.kind === 'application') settle();
  } };
  const engine = await RacoonsEngine.open(options);

  const healthy = f.port.snapshot.bind(f.port);
  let first = true;
  let started: () => void = () => undefined;
  const orphanStarted = new Promise<void>(resolve => { started = resolve; });
  let openGate: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  f.port.snapshot = (): Promise<SessionSnapshot> => {
    if (first) { first = false; started(); return gate.then(() => healthy()); }
    return healthy();
  };

  const controller = new AbortController();
  const orphan = engine.process(f.prune, controller.signal);
  await orphanStarted;
  controller.abort();
  assert.equal((await orphan).status, 'recovery-pending', 'the cancelled pass answers named');

  const next = await engine.process(f.present);
  assert.equal(next.status, 'unchanged', 'the queue is released for the next pass');

  released = true;
  openGate();
  await orphanSettled;

  assert.equal(f.port.requests.length, 0,
    'the orphan never reached the host: no late host-array write');
  assert.deepEqual(f.port.live, before, 'the host array carries no orphan mutation');
  const orphanRows = f.ledger.entries.filter(({ event }) =>
    (event.kind === 'validation' && event.eventId === f.prune.eventId)
    || event.kind === 'applied');
  assert.equal(orphanRows.length, 0, 'the orphan appended no ledger row after cancellation');
});

const INVALID_DEADLINES = [NaN, -1, -Infinity, Infinity, 2 ** 31] as const;

test('NaN, a negative and an out-of-range deadline are refused by name (ISSUE-910)', async () => {
  for (const deadline of INVALID_DEADLINES) {
    const f = await fixture();
    const events: TelemetryEvent[] = [];
    const engine = await RacoonsEngine.open({ ...f.options,
      onTelemetry: (event: TelemetryEvent) => { events.push(event); } });
    let snapshots = 0;
    const healthy = f.port.snapshot.bind(f.port);
    f.port.snapshot = async (): Promise<SessionSnapshot> => { snapshots += 1; return healthy(); };

    const result = await engine.process(f.present, deadline);
    assert.equal(result.status, 'rejected', `deadline: ${String(deadline)} — refused, not cancelled`);
    assert.equal(snapshots, 0, `deadline: ${String(deadline)} — no pass ran`);
    const named = events.find(event => event.kind === 'error'
      && event.message.includes('deadline'));
    assert.ok(named !== undefined, `deadline: ${String(deadline)} — the refusal is named in telemetry`);
    assert.equal(named.kind === 'error' ? named.message.includes(String(deadline)) : false, true,
      `deadline: ${String(deadline)} — the message names the value`);
  }
});

runSuite("packages/core/test/engine-cancel-fence.test.ts");

