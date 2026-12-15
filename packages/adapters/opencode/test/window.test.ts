
import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import type {
  AssistantReasoningNode, RecallId, ToolCallArgumentsNode, UnitId,
} from '@cremator/core';
import { receiptLine } from '@cremator/core';
import type { OpencodeMessage } from '../src/host.js';
import { buildStoredRemovalWindow, windowKeepsTheRestGate } from '../src/window.js';
import { OPENCODE_ARGUMENTS_RECEIPT_FIELD } from '../src/scope-apply.js';
import type { WindowUnitRemoval } from '../src/scope-apply.js';
import { askWindowRecord, newWindowRecordAskState } from '../src/window-state.js';
import type { PendingWindowUnit } from '../src/window-state.js';
import { deriveOpencodeSnapshot } from '../src/snapshot.js';
import {
  assistantMessage, reasoning, sessionId, text, textResult, toolCall,
  toolMessage, toolResult, userMessage,
} from './fixtures.js';

const CALL_INPUT = { content: 'A'.repeat(600) };

function fakeArray(): readonly OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('go')]),
    assistantMessage('msg_a1', [
      reasoning('R'.repeat(600)),
      toolCall('call_1', 'write', CALL_INPUT),
    ]),
    toolMessage('msg_t1', [toolResult('call_1', 'write', textResult('ok'))]),
    assistantMessage('msg_a2', [text('done')], { metadata: { tokens: 42 } }),
  ];
}

function unitFromNode(
  unitId: string, node: ToolCallArgumentsNode | AssistantReasoningNode, recallId: string,
): PendingWindowUnit {
  return {
    unitId: unitId as UnitId, nodeId: node.id, kind: node.kind,
    address: node.kind === 'tool-call-arguments'
      ? {
          kind: 'tool-call-arguments', callId: node.callId,
          parentMessageNodeId: node.parentMessageNodeId,
        }
      : {
          kind: 'assistant-reasoning', blockOrdinals: node.blockOrdinals,
          parentMessageNodeId: node.parentMessageNodeId,
        },
    recallId: recallId as RecallId, sha256: node.sha256, byteLength: node.byteLength,
  };
}

function pendingUnits(): {
  readonly thought: PendingWindowUnit;
  readonly call1: PendingWindowUnit;
} {
  const derived = deriveOpencodeSnapshot(fakeArray(), { sessionId });
  const scopeNodes = derived.snapshot.scopeNodes;
  assert.ok(scopeNodes && scopeNodes.length === 2, 'the array mints two scope nodes');
  const thought = scopeNodes.find((node): node is AssistantReasoningNode =>
    node.kind === 'assistant-reasoning');
  const call1 = scopeNodes.find((node): node is ToolCallArgumentsNode =>
    node.kind === 'tool-call-arguments');
  assert.ok(thought && call1, 'both scope nodes are present');
  return {
    thought: unitFromNode('unit_reason', thought, 'recall:test:reason'),
    call1: unitFromNode('unit_args_1', call1, 'recall:test:call-1'),
  };
}

function removals(): readonly WindowUnitRemoval[] {
  const units = pendingUnits();
  return [
    { unit: units.thought, label: 'the removed thinking' },
    { unit: units.call1, label: 'the removed arguments' },
  ];
}

function expectedReasoningLine(): string {
  return receiptLine({
    path: 'reasoning', ranges: [], label: 'the removed thinking',
    recallId: 'recall:test:reason' as RecallId,
  });
}

function expectedArgumentsLine(): string {
  return receiptLine({
    path: 'write', ranges: [], label: 'the removed arguments',
    recallId: 'recall:test:call-1' as RecallId,
  });
}

test('the window removes the units, receipts them and keeps every other byte', () => {
  const array = fakeArray();
  const asked = removals();
  const built = buildStoredRemovalWindow(array, asked, { sessionId });

  assert.equal(built.window.length, array.length + 1,
    'one receipt message was added, no message was dropped');
  assert.equal(built.window[0]?.role, 'user', 'the prompt stands first');
  assert.equal(built.window[2]?.role, 'tool', 'the result message stands');
  const receipt = built.window[3];
  assert.ok(receipt, 'the receipt message is present');
  assert.equal(receipt.role, 'user', 'the receipt message follows the result');
  const receiptText = receipt.content[0];
  assert.equal(receiptText?.type, 'text', 'the receipt message is one text part');
  assert.equal(receipt.content.length, 1, 'the receipt message carries nothing else');
  assert.equal(receiptText?.['text'], expectedReasoningLine(),
    'the receipt is the product\'s own line, never a recap');

  const assistant = built.window[1];
  assert.equal(assistant?.role, 'assistant', 'the assistant message stands');
  assert.equal(assistant?.content.length, 1, 'the reasoning part is dropped');
  assert.equal(assistant?.content[0]?.type, 'tool-call', 'the call part stays');
  const marker = assistant?.content[0]?.['input'];
  assert.deepEqual(marker, { [OPENCODE_ARGUMENTS_RECEIPT_FIELD]: expectedArgumentsLine() },
    'the call\'s input is the one-key marker');
  assert.match(expectedArgumentsLine(), /· necromancy recall:test:call-1$/,
    'the marker\'s line ends on the recall id');
  assert.match(expectedReasoningLine(), /· necromancy recall:test:reason$/,
    'the receipt message\'s line ends on its recall id');

  assert.deepEqual(built.window[0], array[0], 'the prompt is byte for byte the array\'s');
  assert.deepEqual(built.window[2], array[2], 'the result message is byte for byte the array\'s');
  assert.deepEqual(built.window[4], assistantMessage('msg_a2', [text('done')]),
    'the closing answer stands, its bytes kept');

  assert.ok('metadata' in (array[3] ?? {}), 'the array carried a metadata key');
  for (const message of built.window) {
    assert.ok(!('metadata' in message), 'no window message carries a metadata key');
  }

  assert.deepEqual(JSON.parse(JSON.stringify(built.window)), built.window,
    'the window is stable under JSON round-trip');

  assert.equal(built.summary, `${expectedReasoningLine()}\n${expectedArgumentsLine()}`,
    'the summary is the receipt lines, newline-joined');
});

test('ISSUE-801: the receipt message carries an id, so a later request never names it by position', () => {
  const array = fakeArray();
  const asked = removals();
  const built = buildStoredRemovalWindow(array, asked, { sessionId });
  const id = 'racoons-window:recall:test:reason';
  assert.equal(built.window[3]?.id, id,
    'the receipt message is named by its own prefix and its unit\'s recall id');

  const replayed = JSON.parse(JSON.stringify(built.window)) as OpencodeMessage[];
  assert.equal(replayed[3]?.id, id, 'the id is on the replayed message');

  const nodes = deriveOpencodeSnapshot(replayed, { sessionId }).snapshot.nodes;
  const receiptNode = nodes.find(node => node.id === `oc:${sessionId}:msg:${id}`);
  assert.ok(receiptNode !== undefined, `no node carries the id: ${JSON.stringify(nodes.map(node => node.id))}`);
  assert.equal(receiptNode.kind, 'message', 'the record\'s receipt projects as a plain message');
  assert.ok(!nodes.some(node => node.id === `oc:${sessionId}:msg:pos:3`),
    'no node names the receipt by its position');

  assert.equal(windowKeepsTheRestGate(array, built.window, asked, { sessionId }), null,
    'window-keeps-the-rest passes over the window that carries the id');
});

test('window-keeps-the-rest passes over the built window and fails its perturb', () => {
  const array = fakeArray();
  const asked = removals();
  const built = buildStoredRemovalWindow(array, asked, { sessionId });

  assert.equal(windowKeepsTheRestGate(array, built.window, asked, { sessionId }), null,
    'the gate passes when every kept byte stands');

  const perturbed = built.window.filter((_, index) => index !== 2);
  const verdict = windowKeepsTheRestGate(array, perturbed, asked, { sessionId });
  assert.ok(verdict !== null, 'the perturbed window is refused by name');
  assert.match(verdict, /^window-keeps-the-rest:/u,
    'the gate names itself and the first position that differs');
});

test('a unit the window cannot place is named, and the rest still builds', () => {
  const array = fakeArray();
  const units = pendingUnits();
  const argsAddress = units.call1.address;
  if (argsAddress.kind !== 'tool-call-arguments') throw new Error('the unit is an arguments unit');
  const gone: PendingWindowUnit = {
    ...units.call1,
    address: { kind: 'tool-call-arguments', callId: 'call_missing',
      parentMessageNodeId: argsAddress.parentMessageNodeId },
  };
  const built = buildStoredRemovalWindow(array, [
    { unit: gone, label: null },
    { unit: units.thought, label: 'the removed thinking' },
  ], { sessionId });

  assert.equal(built.outcomes.get(gone.unitId)?.kind, 'no-longer-visible',
    'the unplaceable unit is named');
  assert.equal(built.outcomes.get(units.thought.unitId)?.kind, 'applied',
    'the placeable unit still applied');

  assert.equal(built.window.length, array.length + 1, 'only the applied receipt was added');
  assert.equal(built.summary, expectedReasoningLine(),
    'the summary holds only the lines standing in the window');
  const receipt = built.window[3];
  assert.equal(receipt?.role, 'user', 'the applied receipt follows the result');
  assert.equal(receipt?.content[0]?.['text'], expectedReasoningLine(),
    'the applied receipt carries its own line');
});

test('ISSUE-1407: a model change lifts the window-record stand-down', async () => {
  const derived = deriveOpencodeSnapshot(fakeArray(), { sessionId });
  const units = pendingUnits();
  const state = newWindowRecordAskState();
  state.stoodDown = true;
  state.askedModel = 'mock/old';
  const asked: string[] = [];
  const ask = async (model: string | null) => askWindowRecord({
    sessionId,
    model,
    pending: [units.thought],
    newlyBanked: [],
    scopeNodes: derived.snapshot.scopeNodes,
    state,
    sessionCompact: async input => {
      asked.push(input.id ?? '');
      return { sessionID: input.sessionID, id: input.id ?? '' };
    },
    newRecordId: () => 'rec_1407_1',
    journal: () => {},
  });

  await ask('mock/old');
  assert.equal(state.stoodDown, true, 'the stand-down stands while the model does not move');
  assert.equal(asked.length, 0, 'and nothing is asked');

  const outcome = await ask('mock/new');
  assert.equal(state.stoodDown, false, 'the switch lifts the stand-down');
  assert.equal(asked.length, 1, 'and the new model gets its record');
  assert.equal(outcome.requested, true, 'the host admitted it');
  assert.equal(state.recordId, 'rec_1407_1', 'and the record is the one asked');
  assert.equal(state.askedModel, 'mock/new', 'the stand-down would name the new model');
});

runSuite("packages/adapters/opencode/test/window.test.ts");

