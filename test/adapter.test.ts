import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type { ColdBoundary, EngineInput, EngineResult, ToolResultNode } from '@cremator/core';
import { sha256Sync } from '@cremator/core';
import { createDshAdapter } from '../src/adapter.js';
import type { DshAdapterPort, DshEngine } from '../src/adapter.js';
import { toCoreEnvelope } from '../src/envelope.js';
import type { DshToolResultItem } from '../src/envelope.js';
import { createDshPort } from '../src/port.js';
import type { DshContentBlock, DshRevertSession, DshSurfaceIntent,
  DshSurfaceNode } from '../src/revert.js';
import { clock, toolResult, unchanged } from './fixtures.js';
import type { Row } from './rows.js';
import { runRows } from './rows.js';

function fakeEngine() {
  const calls: EngineInput[] = [];
  const recalls: string[] = [];
  const restored = { id: 'recall-1', manifestSha256: 'manifest',
    manifest: { version: 1 as const, sessionId: 'session-1', parts: [] }, parts: [] };
  const engine: DshEngine = {
    process: async input => { calls.push(input); return unchanged; },
    recall: async id => { recalls.push(id); return restored; },
  };
  return { calls, recalls, restored, engine };
}

const ROWS: readonly Row[] = [
  { name: 'the step seam delegates with the exact at-rest input kind',
    async run(at) {
      const fake = fakeEngine();
      const port = createDshPort({ sessionId: 'session-1', clock });
      const adapter = createDshAdapter({ engine: fake.engine, port, clock });
      assert.equal(await adapter.onPreStep('step-event'), unchanged);
      assert.deepEqual(fake.calls[0],
        { kind: 'at-rest', eventId: 'step-event', reason: 'step' }, at('the step seam is at-rest'));
    } },
  { name: 'cold seams set host cache state and forward reasons; recall is delegated',
    async run(at) {
      const fake = fakeEngine();
      const port = createDshPort({ sessionId: 'session-1', clock });
      const adapter = createDshAdapter({ engine: fake.engine, port, clock });
      await adapter.onResume('resume-event');
      assert.deepEqual((await port.snapshot()).cache,
        { kind: 'cold', boundary: { kind: 'resume', observedAtMs: 1234 } },
        at('a resume sets a cold boundary'));
      await adapter.onIdlePastTtl('idle-event');
      await adapter.onModelSwitch('model-event');
      assert.deepEqual(fake.calls, [
        { kind: 'at-rest', eventId: 'resume-event', reason: 'resume' },
        { kind: 'at-rest', eventId: 'idle-event', reason: 'idle-past-ttl' },
        { kind: 'at-rest', eventId: 'model-event', reason: 'model-switch' },
      ], at('each cold seam sends its own reason'));
      assert.equal(await adapter.recall('recall-1'), fake.restored,
        at('recall is delegated unchanged'));
      assert.deepEqual(fake.recalls, ['recall-1'], at('the id reaches the engine'));
    } },
];

test('every adapter seam delegates, and no seam inspects result bytes', async () => {
  await runRows(ROWS);
});

runSuite("test/adapter.test.ts");

