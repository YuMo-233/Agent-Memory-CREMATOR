import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { byteLengthOf, canonicalManifestBytes, receiptLine, sha256Sync, toBytes }
  from '@cremator/core';
import { argumentsMarkerFor, buildRebuild, receiptSlotFor } from '../src/rebuild-events.js';
import type {
  RebuildBlockInput, RebuildContentBlock, RebuildMessage, RebuildOrigin,
  RebuildRemovedUnit, RebuildRow,
} from '../src/rebuild-events.js';
import { planRebuild } from '../src/rebuild-plan.js';
import type { RebuildNode, RebuildPendingVerdict, RebuildPlan } from '../src/rebuild-plan.js';


const REASONING_BYTES = toBytes('chain of thought step by step');
const ARGUMENTS_BYTES = toBytes('{"path":"src/a.ts","bytes":"export const x = 1"}');
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

const R1_UNIT: RebuildRemovedUnit = {
  kind: 'assistant-reasoning', unitId: 'unit-r1', nodeId: 'dsh:s:scope:3:reasoning:0',
  bytes: REASONING_BYTES, blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
};
const A3_UNIT: RebuildRemovedUnit = {
  kind: 'tool-call-arguments', unitId: 'unit-a3', nodeId: 'dsh:s:scope:12:call:call_3',
  bytes: ARGUMENTS_BYTES, callId: 'call_3', callOrdinal: 2, toolName: 'write_file',
};

function fakeLog(): RebuildNode[] {
  return [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 3,
      toolCallIds: ['call_1'], unitDigests: [sha256Sync(REASONING_BYTES)] },
    { type: 'tool/call', seq: 4, callId: 'call_1', name: 'web_search' },
    { type: 'tool/result', seq: 5, visible: true, callId: 'call_1', contentBlocks: 1 },
    { type: 'assistant/message', seq: 6, visible: true, contentBlocks: 1,
      toolCallIds: ['call_2'], unitDigests: [] },
    { type: 'tool/call', seq: 7, callId: 'call_2', name: 'read_file' },
    { type: 'tool/result', seq: 8, visible: false, callId: 'call_2', contentBlocks: 1 },
    { type: 'tool/result', seq: 9, visible: true, callId: 'call_2', contentBlocks: 1 },
    { type: 'user/message', seq: 10, visible: true, contentBlocks: 1 },
    { type: 'developer/message', seq: 11, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 12, visible: true, contentBlocks: 2,
      toolCallIds: ['call_3'], unitDigests: [sha256Sync(ARGUMENTS_BYTES)] },
    { type: 'tool/call', seq: 13, callId: 'call_3', name: 'write_file' },
    { type: 'tool/result', seq: 14, visible: true, callId: 'call_3', contentBlocks: 0 },
    { type: 'system/message', seq: 15, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 16, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
  ];
}

function messageOf(id: string, role: string, content: readonly RebuildContentBlock[],
  source: RebuildMessage['source'], extra: Readonly<Record<string, unknown>> = {}): RebuildMessage {
  return { id, role, content, source, ...extra };
}

function fakeOrigins(): Map<number, RebuildOrigin> {
  return new Map<number, RebuildOrigin>([
    [3, { seq: 3, type: 'assistant/message', message: messageOf('asst-1', 'assistant', [
      { type: 'reasoning', text: 'chain of thought step by step' },
      { type: 'text', text: 'searching now' },
      { type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"q":"retry logic"}' },
    ], { ...MODEL_SOURCE, replayState: { turn: 1 } }) }],
    [5, { seq: 5, type: 'tool/result', message: messageOf('res-1', 'tool',
      [{ type: 'text', text: '10 hits' }], { kind: 'tool', callId: 'call_1' },
      { toolCallId: 'call_1', isError: true }),
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      meta: { durationMs: 12 } }],
    [6, { seq: 6, type: 'assistant/message', message: messageOf('asst-2', 'assistant', [
      { type: 'tool-call', id: 'call_2', name: 'read_file', arguments: '{"path":"b.ts"}' },
    ], MODEL_SOURCE) }],
    [9, { seq: 9, type: 'tool/result', message: messageOf('res-2', 'tool',
      [{ type: 'text', text: 'file bytes' }], { kind: 'tool', callId: 'call_2' },
      { toolCallId: 'call_2', isError: false }) }],
    [10, { seq: 10, type: 'user/message', message: messageOf('user-2', 'user',
      [{ type: 'text', text: 'go on' }], { kind: 'user' }) }],
    [11, { seq: 11, type: 'developer/message', message: messageOf('dev-1', 'developer',
      [{ type: 'text', text: 'tools added' }], { kind: 'developer' }), headerSeq: 7 }],
    [12, { seq: 12, type: 'assistant/message', message: messageOf('asst-4', 'assistant', [
      { type: 'text', text: 'writing' },
      { type: 'tool-call', id: 'call_3', name: 'write_file',
        arguments: '{"path":"src/a.ts","bytes":"export const x = 1"}' },
    ], MODEL_SOURCE) }],
    [14, { seq: 14, type: 'tool/result', message: messageOf('res-3', 'tool', [],
      { kind: 'tool', callId: 'call_3' }, { toolCallId: 'call_3', isError: false }) }],
    [15, { seq: 15, type: 'system/message', message: messageOf('sys-2', 'system',
      [{ type: 'text', text: 'section note' }], { kind: 'system-prompt' }) }],
    [16, { seq: 16, type: 'assistant/message', message: messageOf('asst-3', 'assistant',
      [{ type: 'text', text: 'done' }], MODEL_SOURCE) }],
  ]);
}

function shapeCase(): { plan: RebuildPlan; input: RebuildBlockInput } {
  const outcome = planRebuild({
    nodes: fakeLog(),
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts: [
      { unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: 3, digest: sha256Sync(REASONING_BYTES) },
      { unitId: 'unit-a3', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: 12, digest: sha256Sync(ARGUMENTS_BYTES) },
    ],
  });
  assert.equal(outcome.ok, true, 'the plan was refused');
  if (!outcome.ok || outcome.plan === null) throw new Error('unreachable');
  let ids = 0;
  const input: RebuildBlockInput = {
    plan: outcome.plan,
    sessionId: 's',
    turn: 2,
    step: 1,
    shadowedTokenCount: 4242,
    origins: fakeOrigins(),
    removedUnits: new Map([['unit-r1', R1_UNIT], ['unit-a3', A3_UNIT]]),
    newMessageId: () => `new-${String(++ids)}`,
  };
  return { plan: outcome.plan, input };
}

function row(rows: readonly RebuildRow[], index: number): RebuildRow {
  const at = rows[index];
  assert.ok(at !== undefined, `row ${String(index)} is missing`);
  return at;
}

function rowsOfKind<K extends RebuildRow['kind']>(rows: readonly RebuildRow[], kind: K):
  readonly Extract<RebuildRow, { kind: K }>[] {
  return rows.filter((entry): entry is Extract<RebuildRow, { kind: K }> => entry.kind === kind);
}

const SHADOWED = [3, 5, 6, 9, 10, 11, 12, 14, 15, 16];

test('builds the price row, then the replacement, then the copies in log order', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  assert.deepEqual(block.rows.map(entry => entry.kind), [
    'price', 'replacement',
    'assistant-copy', 'call-copy', 'result-copy',
    'assistant-copy', 'call-copy', 'result-copy',
    'message-copy', 'message-copy',
    'assistant-copy', 'call-copy', 'result-copy',
    'message-copy', 'assistant-copy',
  ]);
  const price = row(block.rows, 0);
  assert.equal(price.type, 'compaction/prune');
  if (price.kind !== 'price') return;
  assert.deepEqual(price.data, {
    shadowedRange: { start: 3, end: 16 },
    shadowedSeqs: SHADOWED,
    shadowedTokenCount: 4242,
  });
  assert.equal(price.surfaceOp, null);
  assert.deepEqual(price.sourceEventSeqs, []);
  assert.deepEqual(price.ownSources, []);
});

test('the replacement holds the receipt, cites the shadowed seqs and the price row', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const replacement = row(block.rows, 1);
  assert.equal(replacement.type, 'user/message');
  if (replacement.kind !== 'replacement') return;
  assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 16 });
  assert.deepEqual(replacement.sourceEventSeqs, SHADOWED);
  assert.deepEqual(replacement.ownSources, [0]);
  assert.equal(replacement.data.role, 'user');
  assert.deepEqual(replacement.data.source, { kind: 'cremator-receipt' });
  assert.deepEqual(replacement.data.content, [{ type: 'text', text: block.receiptText }]);
  assert.ok(!('turn' in replacement.data), 'the replacement carries no turn');
  assert.ok(!('step' in replacement.data), 'the replacement carries no step');
});

test('assistant copies have a new message id, the open turn and step, an empty stream, no usage', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const copies = rowsOfKind(block.rows, 'assistant-copy');
  assert.equal(copies.length, 4);
  const originIds = ['asst-1', 'asst-2', 'asst-4', 'asst-3'];
  const copyIds = copies.map(copy => copy.data.message.id);
  for (const copy of copies) {
    assert.equal(copy.data.turn, 2);
    assert.equal(copy.data.step, 1);
    assert.deepEqual(copy.data.stream, []);
    assert.ok(!('usage' in copy.data), 'no usage on the copy');
    assert.ok(!('interrupted' in copy.data), 'no interrupted on the copy');
    assert.ok(!('usage' in copy.data.message), 'no usage on the copied message');
    assert.ok(!originIds.includes(copy.data.message.id), 'the message id is new');
    assert.equal(copy.data.message.role, 'assistant');
    assert.equal(copy.surfaceOp, 'append');
  }
  assert.equal(new Set(copyIds).size, copies.length, 'every copy has its own id');
});

test('a removed reasoning block is dropped whole and kept blocks stand unchanged', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const first = rowsOfKind(block.rows, 'assistant-copy')[0];
  assert.ok(first !== undefined);
  assert.deepEqual(first.data.message.content, [
    { type: 'text', text: 'searching now' },
    { type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"q":"retry logic"}' },
  ]);
  const last = rowsOfKind(block.rows, 'assistant-copy')[3];
  assert.ok(last !== undefined);
  assert.deepEqual(last.data.message.content, [{ type: 'text', text: 'done' }]);
  assert.deepEqual(first.data.message.source, { ...MODEL_SOURCE, replayState: { turn: 1 } });
});

test('a tool/call copy equals its block and keeps the old call id', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const calls = rowsOfKind(block.rows, 'call-copy');
  assert.deepEqual(calls.map(call => call.data.callId), ['call_1', 'call_2', 'call_3']);
  for (const call of calls) {
    assert.equal(call.type, 'tool/call');
    assert.equal(call.surfaceOp, null, 'the call row is log-only');
    assert.equal(call.data.turn, 2);
    assert.equal(call.data.step, 1);
    const carrier = rowsOfKind(block.rows, 'assistant-copy').find(copy =>
      copy.data.message.content.some(block =>
        block.type === 'tool-call' && block['id'] === call.data.callId));
    assert.ok(carrier !== undefined, `no copied block advertises ${call.data.callId}`);
    const advertised = carrier.data.message.content.find(block =>
      block.type === 'tool-call' && block['id'] === call.data.callId);
    assert.ok(advertised !== undefined);
    assert.equal(call.data.name, advertised['name'], 'the row repeats its block name');
    assert.equal(call.data.arguments, advertised['arguments'], 'the row repeats its block arguments');
  }
  assert.equal(calls[1]?.data.arguments, '{"path":"b.ts"}', 'a kept call keeps its payload');
});

test('the removed arguments block carries the exact compact marker with its recall id', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const a3Archive = block.archives[1];
  assert.ok(a3Archive !== undefined);
  const marker = `{"cremator":"removed","v":1,"recall":"${a3Archive.recall.id}"}`;
  assert.equal(argumentsMarkerFor(a3Archive.recall.id), marker);
  const carrier = rowsOfKind(block.rows, 'assistant-copy').find(copy =>
    copy.data.message.content.some(entry => entry['id'] === 'call_3'));
  assert.ok(carrier !== undefined);
  const advertised = carrier.data.message.content.find(entry => entry['id'] === 'call_3');
  assert.ok(advertised !== undefined);
  assert.equal(advertised['arguments'], marker);
  const call = rowsOfKind(block.rows, 'call-copy').find(entry => entry.data.callId === 'call_3');
  assert.ok(call !== undefined);
  assert.equal(call.data.arguments, marker);
  const parsed: unknown = JSON.parse(marker);
  assert.deepEqual(Object.keys(parsed as Record<string, unknown>), ['cremator', 'v', 'recall']);
});

test('a result copy cites its tool/call copy and keeps error, meta and the old pairing', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const results = rowsOfKind(block.rows, 'result-copy');
  assert.equal(results.length, 3);
  const callRow = (callId: string) =>
    block.rows.findIndex(entry => entry.kind === 'call-copy' && entry.data.callId === callId);
  for (const result of results) {
    assert.equal(result.type, 'tool/result');
    assert.equal(result.surfaceOp, 'append');
    assert.deepEqual(result.sourceEventSeqs, []);
    assert.equal(result.data.turn, 2);
    assert.equal(result.data.step, 1);
    assert.ok(!('usage' in result.data));
  }
  const first = results[0];
  assert.ok(first !== undefined);
  const cited = first.ownSources[0];
  assert.ok(cited !== undefined);
  assert.equal(block.rows[cited]?.kind, 'call-copy', 'the citation names the copied call row');
  assert.equal(cited, callRow('call_1'));
  assert.equal(cited, block.rows.indexOf(first) - 1, 'the call row lands right before its result');
  assert.equal(first.data.message.id, 'new-3');
  assert.equal(first.data.message.role, 'tool');
  assert.equal(first.data.message.source['callId'], 'call_1', 'the old call id is kept');
  assert.equal(first.data.message['toolCallId'], 'call_1');
  assert.deepEqual(first.data.error,
    { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' });
  assert.deepEqual(first.data.meta, { durationMs: 12 });
  const empty = results[2];
  assert.ok(empty !== undefined);
  assert.deepEqual(empty.data.message.content, [], 'an empty result is copied all the same');
});

test('user, system and developer copies keep their bytes under new ids', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const messages = rowsOfKind(block.rows, 'message-copy');
  assert.deepEqual(messages.map(message => message.type),
    ['user/message', 'developer/message', 'system/message']);
  const user = messages[0];
  assert.ok(user !== undefined);
  assert.deepEqual(user.data, {
    id: 'new-6', role: 'user',
    content: [{ type: 'text', text: 'go on' }],
    source: { kind: 'user', crematorCopy: true },
  });
  const developer = messages[1];
  assert.ok(developer !== undefined && developer.kind === 'message-copy' && developer.type !== 'user/message');
  assert.equal(developer.data.turn, 2);
  assert.equal(developer.data.step, 1);
  assert.equal(developer.data.headerSeq, 7, 'the developer copy keeps its headerSeq');
  assert.equal(developer.data.message.id, 'new-7');
  assert.equal(developer.data.message.role, 'developer');
  const system = messages[2];
  assert.ok(system !== undefined && system.kind === 'message-copy' && system.type !== 'user/message');
  assert.equal(system.data.turn, 2);
  assert.equal(system.data.step, 1);
  assert.ok(!('headerSeq' in system.data));
  assert.equal(system.data.message.id, 'new-10');
  assert.equal(system.data.message.role, 'system');
  assert.equal(system.data.message.source['kind'], 'system-prompt');
});

test('every removed unit banks one archive row with the ledger manifest and recall id', () => {
  const { plan, input } = shapeCase();
  const block = buildRebuild(input);
  assert.equal(block.archives.length, 2);
  const units = [R1_UNIT, A3_UNIT];
  for (const [index, unit] of units.entries()) {
    const archive = block.archives[index];
    assert.ok(archive !== undefined);
    const sha = sha256Sync(unit.bytes);
    assert.equal(sha, plan.removals[index]?.digest, 'the plan judged these bytes');
    assert.equal(archive.ruleId, 'rebuild');
    assert.equal(archive.removalId, `rebuild:${unit.nodeId}`);
    assert.equal(archive.operationKind, 'verdict');
    assert.equal(archive.episodeId, null);
    assert.equal(archive.title,
      unit.kind === 'tool-call-arguments' ? 'tool-call arguments' : 'assistant reasoning');
    assert.deepEqual(archive.recall.manifest, {
      version: 1,
      sessionId: 's',
      parts: [{
        source: { nodeId: unit.nodeId, sha256: sha, byteLength: unit.bytes.byteLength },
        blobSha256: sha,
        removedRanges: [{
          range: { startByte: 0, endByteExclusive: unit.bytes.byteLength }, sha256: sha,
        }],
      }],
    });
    const part = archive.recall.parts[0];
    assert.ok(part !== undefined);
    assert.deepEqual(part.bytes, unit.bytes);
    const manifestSha = sha256Sync(canonicalManifestBytes(archive.recall.manifest));
    assert.equal(archive.recall.manifestSha256, manifestSha);
    assert.equal(archive.recall.id, `recall:sha256:${manifestSha}`);
  }
});

test('the receipt is one floor line per unit, made by the product receiptLine, with no label', () => {
  const { input } = shapeCase();
  const block = buildRebuild(input);
  const lines = block.receiptText.split('\n');
  assert.equal(lines.length, 2, 'one line per forgotten unit, never more and never fewer');
  const r1Archive = block.archives[0];
  const a3Archive = block.archives[1];
  assert.ok(r1Archive !== undefined);
  assert.ok(a3Archive !== undefined);
  assert.equal(lines[0], receiptLine({
    path: receiptSlotFor(R1_UNIT), ranges: [], label: null, recallId: r1Archive.recall.id,
  }));
  assert.equal(lines[1], receiptLine({
    path: receiptSlotFor(A3_UNIT), ranges: [], label: null, recallId: a3Archive.recall.id,
  }));
  assert.equal(receiptSlotFor(R1_UNIT), 'reasoning turn 1 step 1');
  assert.equal(receiptSlotFor(A3_UNIT), 'write_file (call #2) arguments');
  for (const line of lines) {
    assert.ok(line.startsWith('[not retained] '), 'the floor form, no label');
    assert.ok(!line.includes(' — about:'), 'the tombstone ships with no description');
    assert.equal((line.match(/necromancy/g) ?? []).length, 1, 'one recall id per line');
  }
});

test('the slot never doubles the word arguments and states the reasoning turn and step', () => {
  const named: RebuildRemovedUnit = {
    kind: 'tool-call-arguments', unitId: 'u1', nodeId: 'n1', bytes: new Uint8Array(1),
    callId: 'c1', callOrdinal: 3, toolName: 'pwsh',
  };
  assert.equal(receiptSlotFor(named), 'pwsh (call #3) arguments');
  const bare: RebuildRemovedUnit = {
    kind: 'tool-call-arguments', unitId: 'u2', nodeId: 'n2', bytes: new Uint8Array(1),
    callId: 'c2', callOrdinal: 7, toolName: null,
  };
  const slot = receiptSlotFor(bare);
  assert.equal(slot, '(call #7) arguments');
  assert.ok(!slot.includes('arguments arguments'), 'the word is never doubled');
  const reasoning: RebuildRemovedUnit = {
    kind: 'assistant-reasoning', unitId: 'u3', nodeId: 'n3', bytes: new Uint8Array(1),
    blockOrdinals: [2], turnOrdinal: 4, stepOrdinal: 13,
  };
  assert.equal(receiptSlotFor(reasoning), 'reasoning turn 4 step 13');
});

test('88 units give 88 lines with 88 distinct recall ids, and the byte count is printed', () => {
  const GROUPS = 4;
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 0, visible: true, contentBlocks: 1 },
  ];
  const verdicts: RebuildPendingVerdict[] = [];
  const units = new Map<string, RebuildRemovedUnit>();
  const origins = new Map<number, RebuildOrigin>();
  let seq = 1;
  let callOrdinal = 0;
  for (let group = 0; group < GROUPS; group += 1) {
    const assistantSeq = seq;
    const content: RebuildContentBlock[] = [];
    const digests: string[] = [];
    const toolCallIds: string[] = [];
    for (let block = 0; block < 11; block += 1) {
      const text = `reasoning g${String(group)} r${String(block)}`;
      const bytes = toBytes(text);
      const unitId = `unit-r-${String(group)}-${String(block)}`;
      content.push({ type: 'reasoning', text });
      digests.push(sha256Sync(bytes));
      units.set(unitId, {
        kind: 'assistant-reasoning', unitId,
        nodeId: `dsh:s:scope:${String(assistantSeq)}:r:${String(block)}`,
        bytes, blockOrdinals: [block], turnOrdinal: group + 1, stepOrdinal: 1,
      });
      verdicts.push({ unitId, kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: assistantSeq, digest: sha256Sync(bytes) });
    }
    content.push({ type: 'text', text: `between g${String(group)}` });
    const calls: { readonly callId: string }[] = [];
    for (let call = 0; call < 11; call += 1) {
      const callId = `call_${String(group)}_${String(call)}`;
      const argumentsBytes = toBytes(`{"n":${String(group * 11 + call)}}`);
      const unitId = `unit-a-${String(group)}-${String(call)}`;
      const noToolName = group === 1 && call === 3;
      callOrdinal += 1;
      content.push({
        type: 'tool-call', id: callId,
        name: noToolName ? 'write' : ['pwsh', 'write', 'edit'][call % 3] as string,
        arguments: new TextDecoder().decode(argumentsBytes),
      });
      digests.push(sha256Sync(argumentsBytes));
      toolCallIds.push(callId);
      units.set(unitId, {
        kind: 'tool-call-arguments', unitId,
        nodeId: `dsh:s:scope:${String(assistantSeq)}:${callId}`,
        bytes: argumentsBytes, callId,
        callOrdinal, toolName: noToolName ? null : ['pwsh', 'write', 'edit'][call % 3] as string,
      });
      verdicts.push({ unitId, kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: assistantSeq, digest: sha256Sync(argumentsBytes) });
      calls.push({ callId });
    }
    nodes.push({
      type: 'assistant/message', seq: assistantSeq, visible: true,
      contentBlocks: content.length, toolCallIds, unitDigests: digests,
    });
    for (const [call, entry] of calls.entries()) {
      const callSeq = seq + 1 + 2 * call;
      const resultSeq = callSeq + 1;
      nodes.push({ type: 'tool/call', seq: callSeq, callId: entry.callId, name: 'write' });
      nodes.push({ type: 'tool/result', seq: resultSeq, visible: true, callId: entry.callId, contentBlocks: 1 });
      origins.set(resultSeq, { seq: resultSeq, type: 'tool/result', message: messageOf(
        `res-${String(callSeq)}`, 'tool', [{ type: 'text', text: 'ok' }],
        { kind: 'tool', callId: entry.callId }, { toolCallId: entry.callId, isError: false }) });
    }
    origins.set(assistantSeq, { seq: assistantSeq, type: 'assistant/message', message: messageOf(
      `asst-${String(group)}`, 'assistant', content, MODEL_SOURCE) });
    seq += 23;
  }
  const outcome = planRebuild({
    nodes, programmaticCallIds: new Set<string>(), imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false, verdicts,
  });
  assert.equal(outcome.ok, true, 'the plan was refused');
  if (!outcome.ok || outcome.plan === null) throw new Error('unreachable');
  assert.equal(outcome.plan.removals.length, 88);
  let ids = 0;
  const block = buildRebuild({
    plan: outcome.plan, sessionId: 's', turn: 9, step: 2, shadowedTokenCount: 12345,
    origins, removedUnits: units, newMessageId: () => `new-${String(++ids)}`,
  });
  const lines = block.receiptText.split('\n');
  assert.equal(lines.length, 88, 'one line per forgotten unit, never more and never fewer');
  assert.equal(new Set(lines).size, 88, 'lines of different units are never merged');
  assert.equal(block.archives.length, 88);
  const recallIds = block.archives.map(archive => archive.recall.id);
  assert.equal(new Set(recallIds).size, 88, 'every line carries its own recall id');
  for (const [index, removal] of outcome.plan.removals.entries()) {
    const unit = units.get(removal.unitId);
    const archive = block.archives[index];
    const line = lines[index];
    assert.ok(unit !== undefined && archive !== undefined && line !== undefined);
    assert.equal(line, receiptLine({
      path: receiptSlotFor(unit), ranges: [], label: null, recallId: archive.recall.id,
    }));
    assert.equal(archive.recall.id, `recall:sha256:${
      sha256Sync(canonicalManifestBytes(archive.recall.manifest))}`);
  }
  const bareIndex = outcome.plan.removals.findIndex(removal => removal.unitId === 'unit-a-1-3');
  const bareLine = lines[bareIndex];
  assert.ok(bareLine !== undefined);
  assert.ok(bareLine.startsWith('[not retained] (call #15) arguments'), bareLine);
  assert.ok(!bareLine.includes('arguments arguments'));
  for (const line of lines) {
    assert.ok(!line.includes(' — about:'), 'no label ships');
    assert.equal((line.match(/necromancy/g) ?? []).length, 1);
  }
  console.log(`rebuild receipt bytes: ${String(byteLengthOf(block.receiptText))}`);
});

runSuite("test/rebuild-events.test.ts");

