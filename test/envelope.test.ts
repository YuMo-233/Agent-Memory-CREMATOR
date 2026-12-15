import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import {
  fromCoreEnvelope, fromCoreTranscript, toCoreEnvelope, toCoreTranscript,
} from '../src/envelope.js';
import type { DshTranscriptItem } from '../src/envelope.js';
import { bytes, toolResult } from './fixtures.js';
import type { Row } from './rows.js';
import { runRows } from './rows.js';

const ROWS: readonly Row[] = [
  { name: 'round trip preserves bytes, roles, call IDs, ordering and every extra field',
    run(at) {
      const transcript: DshTranscriptItem[] = [
        { id: 'message-1', role: 'assistant', bytes: bytes('tool calls'),
          turnOrdinal: 0, stepOrdinal: 1, toolCallIds: ['call-1'],
          extra: { nested: [null, false, undefined, { binary: new Uint8Array([0, 255]) }] } },
        toolResult(),
        { id: 'boundary', role: 'system', bytes: bytes('opaque host boundary'),
          turnOrdinal: 0, stepOrdinal: 2, nativeBoundary: true },
        { id: 'own-record', role: 'system', bytes: new Uint8Array([0, 255, 13, 10]),
          recordId: 'own-record', turnOrdinal: 0, stepOrdinal: 2, hostOrder: 99 },
      ];
      const restored = fromCoreTranscript(toCoreTranscript(transcript));
      assert.deepEqual(restored, transcript, at('the transcript survives the round trip'));
      assert.deepEqual(restored.map(item => item.id),
        ['message-1', 'result-1', 'boundary', 'own-record'], at('the order is preserved'));
      assert.deepEqual(restored[1]?.bytes,
        new Uint8Array([239, 187, 191, 97, 13, 10, 233, 155, 170, 10]),
        at('the fixture bytes are reproduced byte for byte'));
    } },
  { name: 'mapping does not alias original bytes or nested passthrough fields',
    run(at) {
      const original = toolResult();
      const envelope = toCoreEnvelope(original, 0);
      envelope.node.bytes.fill(0);
      assert.deepEqual(original.bytes, bytes('\uFEFFa\r\n雪\n'),
        at('writing the envelope bytes leaves the original alone'));
      const restored = fromCoreEnvelope(toCoreEnvelope(original, 0));
      restored.bytes.fill(1);
      assert.deepEqual(original.bytes, bytes('\uFEFFa\r\n雪\n'),
        at('writing the restored bytes leaves the original alone'));
      assert.deepEqual(restored['hostData'], original['hostData'],
        at('the passthrough field is equal by value'));
      assert.notEqual(restored['hostData'], original['hostData'],
        at('the passthrough field is a distinct object'));
    } },
  { name: 'Node Buffer ingress also receives an independent byte copy',
    run(at) {
      const original = { ...toolResult(), bytes: Buffer.from([0, 255, 13, 10]) };
      const envelope = toCoreEnvelope(original, 0);
      envelope.node.bytes.fill(0);
      assert.deepEqual([...original.bytes], [0, 255, 13, 10],
        at('a Buffer ingress is copied, never aliased'));
    } },
  { name: 'changed call pairing and reordered envelopes are rejected',
    run(at) {
      const envelope = toCoreEnvelope(toolResult(), 0);
      assert.throws(() => fromCoreEnvelope({ ...envelope,
        node: { ...envelope.node, callId: 'wrong-call' } }), /pairing/,
      at('a changed call id is refused by name'));
      const first = toCoreEnvelope(toolResult('first'), 0);
      const second = toCoreEnvelope(toolResult('second'), 1);
      assert.throws(() => fromCoreTranscript([second, first]), /ordering/,
        at('a reordered pair is refused by name'));
    } },
  { name: 'a declared call argument payload maps to bytes and stays absent when undeclared',
    run(at) {
      const argumentText = '{"todos":[{"content":"one"}]}';
      const declared = toCoreEnvelope({ ...toolResult(), callArguments: argumentText }, 0);
      assert.equal(declared.node.kind, 'tool-result', at('the item maps to a tool result'));
      assert.equal(declared.node.kind === 'tool-result'
        ? new TextDecoder().decode(declared.node.callArguments) : null, argumentText,
      at('the declared payload reaches the node verbatim'));
      const restored = fromCoreEnvelope(declared);
      assert.equal(restored['callArguments'], argumentText,
        at('the round trip keeps the host declaration'));
      const undeclared = toCoreEnvelope(toolResult(), 0);
      assert.equal(undeclared.node.kind === 'tool-result'
        && 'callArguments' in undeclared.node, false,
      at('an undeclared payload keeps the key absent'));
    } },
  { name: 'a declared source maps onto the node as provenance',
    run(at) {
      const message: DshTranscriptItem = { id: 'message-1', role: 'user', bytes: bytes('declared'),
        turnOrdinal: 0, stepOrdinal: 1,
        provenance: { sourceKind: 'user', familyId: 'family-1' } };
      const envelope = toCoreEnvelope(message, 0);
      assert.equal(envelope.node.kind, 'message', at('the item maps to a message node'));
      assert.deepEqual(envelope.node.kind === 'message' ? envelope.node.provenance : undefined,
        { sourceKind: 'user', familyId: 'family-1' }, at('the declared provenance reaches the node'));
      const restored = fromCoreEnvelope(envelope);
      assert.deepEqual(restored['provenance'], { sourceKind: 'user', familyId: 'family-1' },
        at('the round trip keeps the declared provenance'));
    } },
  { name: 'an item with no declared source yields a node with no provenance key',
    run(at) {
      const message: DshTranscriptItem = { id: 'message-1', role: 'user', bytes: bytes('undeclared'),
        turnOrdinal: 0, stepOrdinal: 1 };
      const envelope = toCoreEnvelope(message, 0);
      assert.equal(envelope.node.kind === 'message' && 'provenance' in envelope.node, false,
        at('an undeclared message keeps the key absent'));
      const restored = fromCoreEnvelope(envelope);
      assert.equal('provenance' in restored, false,
        at('the round trip does not invent a provenance'));
    } },
  { name: 'an arguments item maps to a scope node and keeps its call and parent identity',
    run(at) {
      const payload = '{"path":"source.ts","limit":40}';
      const item: DshTranscriptItem = { id: 'arguments-1', role: 'tool',
        kind: 'tool-call-arguments', callId: 'call-1', parentMessageId: 'message-1',
        bytes: bytes(payload), turnOrdinal: 0, stepOrdinal: 1, hostSeq: 4 };
      const envelope = toCoreEnvelope(item, 0);
      assert.equal(envelope.node.kind, 'tool-call-arguments',
        at('the item maps to a tool-call-arguments node'));
      const node = envelope.node;
      if (node.kind !== 'tool-call-arguments') return;
      assert.equal(new TextDecoder().decode(node.bytes), payload,
        at('the host argument string reaches the node verbatim'));
      assert.equal(node.callId, 'call-1', at('the call id is carried'));
      assert.equal(node.parentMessageNodeId, 'message-1', at('the parent message is carried'));
      assert.deepEqual(fromCoreEnvelope(envelope), item, at('the round trip is lossless'));
      assert.throws(() => fromCoreEnvelope({ ...envelope,
        node: { ...node, callId: 'wrong-call' } }), /Arguments identity/u,
      at('a changed call id is refused by name'));
      assert.throws(() => fromCoreEnvelope({ ...envelope,
        node: { ...node, parentMessageNodeId: 'wrong-message' } }), /Arguments identity/u,
      at('a changed parent message is refused by name'));
      const resultItem = toolResult();
      assert.throws(() => fromCoreEnvelope({
        passthrough: { item: resultItem, index: 0 },
        node: { ...node, id: resultItem.id } }), /Arguments identity/u,
      at('a result item is never mistaken for arguments'));
    } },
  { name: 'a reasoning item maps to a scope node and keeps its parent and block ordinals',
    run(at) {
      const reasoning = 'first thought\nsecond thought';
      const item: DshTranscriptItem = { id: 'reasoning-1', role: 'assistant',
        kind: 'assistant-reasoning', parentMessageId: 'message-1', blockOrdinals: [0, 2],
        bytes: bytes(reasoning), turnOrdinal: 0, stepOrdinal: 1 };
      const envelope = toCoreEnvelope(item, 0);
      assert.equal(envelope.node.kind, 'assistant-reasoning',
        at('the item maps to an assistant-reasoning node'));
      const node = envelope.node;
      if (node.kind !== 'assistant-reasoning') return;
      assert.equal(new TextDecoder().decode(node.bytes), reasoning,
        at('only the joined reasoning text reaches the node'));
      assert.equal(node.parentMessageNodeId, 'message-1', at('the parent message is carried'));
      assert.deepEqual(node.blockOrdinals, [0, 2], at('the block ordinals are carried'));
      assert.deepEqual(fromCoreEnvelope(envelope), item, at('the round trip is lossless'));
      assert.throws(() => fromCoreEnvelope({ ...envelope,
        node: { ...node, parentMessageNodeId: 'wrong-message' } }), /Reasoning identity/u,
      at('a changed parent message is refused by name'));
      assert.throws(() => fromCoreEnvelope({ ...envelope,
        node: { ...node, blockOrdinals: [0] } }), /Reasoning identity/u,
      at('changed block ordinals are refused by name'));
      const message: DshTranscriptItem = { id: 'message-1', role: 'assistant',
        bytes: bytes('the answer text'), turnOrdinal: 0, stepOrdinal: 1 };
      const messageNode = toCoreEnvelope(message, 1).node;
      assert.equal(messageNode.kind, 'message', at('the parent maps to a message node'));
      assert.equal(new TextDecoder().decode(messageNode.bytes), 'the answer text',
        at('no reasoning rides the message bytes'));
      assert.notEqual(messageNode.id, node.id, at('the two nodes keep distinct identities'));
    } },
];

test('the envelope round trip is lossless, unaliased and refuses a broken pairing', async () => {
  await runRows(ROWS);
});

runSuite("test/envelope.test.ts");

