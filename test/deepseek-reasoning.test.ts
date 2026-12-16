import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync } from '@cremator/core';
import { buildRebuild } from '../src/rebuild-events.js';
import { surfaceTranscript } from '../src/plugin.js';
import { fakeSession } from './support/fake-session.js';

test('ISSUE-1465: DeepSeek Messages thinking can be removed without changing the kept text', () => {
  const session = fakeSession('native-reasoning');
  const response = { kind: 'deepseek-messages', version: 1, model: 'deepseek-flash' };
  const content = [{ type: 'reasoning', text: 'first' }, { type: 'text', text: 'visible' },
    { type: 'reasoning', text: 'second' }];
  const blocks = [{ type: 'reasoning', signature: 'opaque' }, { type: 'text' }, { type: 'reasoning' }];
  const add = (replayState: unknown) => session.append('assistant/message', {
    turn: 1, step: 1, message: { role: 'assistant', content,
      source: { kind: 'model', model: response.model, replayState } },
  }, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  const seq = add({ response, blocks }).seq;
  add({ blocks });
  add({ response, blocks: blocks.slice(1) });
  const { scopeItems } = surfaceTranscript(session, { sessionId: session.id });
  const items = scopeItems.filter(item => item.kind === 'assistant-reasoning');
  assert.equal(items.length, 1);
  assert.equal(items[0]?.parentMessageId, `dsh:${session.id}:message:${seq}`);
  assert.deepEqual(items[0]?.blockOrdinals, [0, 2]);
  assert.equal(new TextDecoder().decode(items[0]?.bytes), 'first\nsecond');
  const item = items[0]!;
  const source = { kind: 'model', model: response.model, replayState: { response, blocks } };
  const message = { role: 'assistant', id: 'original', content, source };
  const unitId = 'reasoning';
  const rebuilt = buildRebuild({
    sessionId: session.id, turn: 1, step: 2, newMessageId: () => 'copy', shadowedTokenCount: 12,
    origins: new Map([[seq, { seq, type: 'assistant/message', message }]]),
    removedUnits: new Map([[unitId, { ...item, unitId, nodeId: item.id }]]),
    plan: {
      boundarySeq: seq, shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq],
      copies: [{ kind: 'assistant', seq, toolCallIds: [], removedUnitIds: [unitId] }],
      removals: [{ unitId, kind: item.kind, nodeSeq: seq, digest: sha256Sync(item.bytes) }],
    },
  });
  const copy = rebuilt.rows.find(row => row.kind === 'assistant-copy');
  assert.deepEqual(copy?.data.message.content, [content[1]]);
  assert.deepEqual(copy?.data.message.source['replayState'], { response, blocks: [{ type: 'text' }] });
  assert.equal(source.replayState.blocks.length, 3);
});

runSuite(import.meta.url);
