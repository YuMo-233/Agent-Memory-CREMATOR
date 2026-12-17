import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import type { OpencodeMessage } from '../src/host.js';
import { createOpencodeMount } from '../src/plugin.js';
import type { PendingWindowUnit } from '../src/window-state.js';
import {
  assistantMessage, reasoning, sessionContext, sessionId, text, userMessage,
} from './fixtures.js';

function rawRows(): OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('hello')]),
    assistantMessage('msg_a1', [reasoning('secret plan'), text('done')]),
  ];
}

function landedReasoningUnit(): PendingWindowUnit {
  const sha = sha256Sync(toBytes('secret plan'));
  return {
    unitId: 'unit_reason_1',
    nodeId: 'oc:' + sessionId + ':reason:msg_a1',
    kind: 'assistant-reasoning',
    address: {
      kind: 'assistant-reasoning', blockOrdinals: [0],
      parentMessageNodeId: 'oc:' + sessionId + ':msg:msg_a1',
    },
    recallId: 'sha256:' + sha,
    sha256: sha,
    byteLength: toBytes('secret plan').byteLength,
  };
}

function messageText(value: OpencodeMessage): string {
  return value.content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => String(part['text']))
    .join('');
}

function receiptsOf(messages: readonly OpencodeMessage[]): readonly string[] {
  const lines = messages.map(messageText);
  return lines.filter(line => line.startsWith('[not retained] '));
}

function carriedReasoning(
  messages: readonly OpencodeMessage[], needle: string,
): boolean {
  return messages.some(message => message.content.some(part =>
    part.type === 'reasoning' && part['text'] === needle));
}

async function seededMount(records: unknown[]) {
  const mount = createOpencodeMount({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 100,
    journal: record => { records.push(record); },
  });
  await mount.transform(sessionId, rawRows());
  const entry = mount.sessions.get(sessionId);
  assert.ok(entry !== undefined, 'the session is mounted');
  entry.windowLanded.push(landedReasoningUnit());
  return { mount, entry };
}

test('ISSUE-1325: a generate request rebuilt from raw rows keeps the removal and its receipt',
  async () => {
    const records: unknown[] = [];
    const { mount, entry } = await seededMount(records);
    try {
      const input = sessionContext(rawRows());
      await mount.requestOnly('generate', input);
      assert.equal(carriedReasoning(input.messages, 'secret plan'), false,
        'the reasoning left the generate request');
      const receipts = receiptsOf(input.messages);
      assert.equal(receipts.length, 1, 'exactly one receipt rode the request');
      const receipt = receipts[0] ?? '';
      assert.match(receipt,
        /\[not retained\] .*necromancy sha256:[0-9a-f]{64}$/u,
        'the receipt is the product line with the recall id');
      assert.equal(entry.windowLanded.length, 1,
        'the landed unit stays stored for later rebuilds');

      const again = sessionContext(rawRows());
      await mount.requestOnly('generate', again);
      assert.equal(carriedReasoning(again.messages, 'secret plan'), false,
        'the repeated raw window still loses the reasoning');
      assert.equal(receiptsOf(again.messages).length, 1,
        'one receipt again, never a duplicate');
      const steered = records.some(record =>
        (record as { kind?: string }).kind === 'window-steer-applied');
      assert.equal(steered, false, 'no stored-window compaction ran for the repeats');
    } finally {
      await mount.close();
    }
  });

test('ISSUE-1325: repeated main requests rebuilt from raw rows keep the removal and its receipt',
  async () => {
    const records: unknown[] = [];
    const { mount, entry } = await seededMount(records);
    try {
      const first = rawRows();
      await mount.transform(sessionId, first);
      assert.equal(carriedReasoning(first, 'secret plan'), false,
        'the reasoning left the first main request');
      assert.equal(receiptsOf(first).length, 1,
        'the first main request carries its receipt');
      assert.equal(entry.windowLanded.length, 0,
        'the step lane caught the unit back into pending');
      assert.equal(entry.windowPending.length, 1);

      const second = rawRows();
      await mount.transform(sessionId, second);
      assert.equal(carriedReasoning(second, 'secret plan'), false,
        'the pending removal still applies on the next main request');
      assert.equal(receiptsOf(second).length, 1,
        'one receipt on the repeated raw window, never a duplicate');
    } finally {
      await mount.close();
    }
  });

runSuite('packages/adapters/opencode/test/window-landed-receipt.test.ts');
