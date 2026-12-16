import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import { buildRebuild } from '../src/rebuild-events.js';
import type {
  RebuildContentBlock, RebuildMessage, RebuildOrigin, RebuildRemovedUnit,
  RebuildRow,
} from '../src/rebuild-events.js';
import { planRebuild } from '../src/rebuild-plan.js';
import type { RebuildNode, RebuildPlan } from '../src/rebuild-plan.js';
import { FINAL_PRECHECK_REFUSALS, isFinalPrecheckRefusal, loadHostRebuildReaders,
  precheckRebuild, PRECHECK_UNAVAILABLE, readersOf,
  unknownEventTypeCode } from '../src/rebuild-precheck.js';
import type {
  HostRebuildReaders, RebuildHeaderEvent, RebuildPrecheckInput,
} from '../src/rebuild-precheck.js';


const REASONING_BYTES = toBytes('chain of thought step by step');
const ARGUMENTS_BYTES = toBytes('{"path":"src/a.ts","bytes":"export const x = 1"}');
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

const R1_UNIT: RebuildRemovedUnit = {
  kind: 'assistant-reasoning', unitId: 'unit-r1', nodeId: 'dsh:s:scope:4:reasoning:0',
  bytes: REASONING_BYTES, blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
};
const A3_UNIT: RebuildRemovedUnit = {
  kind: 'tool-call-arguments', unitId: 'unit-a3', nodeId: 'dsh:s:scope:13:call:call_3',
  bytes: ARGUMENTS_BYTES, callId: 'call_3', callOrdinal: 2, toolName: 'write_file',
};

function fakeLog(): RebuildNode[] {
  return [
    { type: 'system/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 3, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 4, visible: true, contentBlocks: 3,
      toolCallIds: ['call_1'], unitDigests: [sha256Sync(REASONING_BYTES)] },
    { type: 'tool/call', seq: 5, callId: 'call_1', name: 'web_search' },
    { type: 'tool/result', seq: 6, visible: true, callId: 'call_1', contentBlocks: 1 },
    { type: 'assistant/message', seq: 7, visible: true, contentBlocks: 1,
      toolCallIds: ['call_2'], unitDigests: [] },
    { type: 'tool/call', seq: 8, callId: 'call_2', name: 'read_file' },
    { type: 'tool/result', seq: 9, visible: false, callId: 'call_2', contentBlocks: 1 },
    { type: 'tool/result', seq: 10, visible: true, callId: 'call_2', contentBlocks: 1 },
    { type: 'user/message', seq: 11, visible: true, contentBlocks: 1 },
    { type: 'developer/message', seq: 12, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 13, visible: true, contentBlocks: 2,
      toolCallIds: ['call_3'], unitDigests: [sha256Sync(ARGUMENTS_BYTES)] },
    { type: 'tool/call', seq: 14, callId: 'call_3', name: 'write_file' },
    { type: 'tool/result', seq: 15, visible: true, callId: 'call_3', contentBlocks: 0 },
    { type: 'system/message', seq: 16, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 17, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
  ];
}

function messageOf(id: string, role: string, content: readonly RebuildContentBlock[],
  source: RebuildMessage['source'], extra: Readonly<Record<string, unknown>> = {}): RebuildMessage {
  return { id, role, content, source, ...extra };
}

function fakeOrigins(): Map<number, RebuildOrigin> {
  return new Map<number, RebuildOrigin>([
    [4, { seq: 4, type: 'assistant/message', message: messageOf('asst-1', 'assistant', [
      { type: 'reasoning', text: 'chain of thought step by step' },
      { type: 'text', text: 'searching now' },
      { type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"q":"retry logic"}' },
    ], { ...MODEL_SOURCE, replayState: { turn: 1 } }) }],
    [6, { seq: 6, type: 'tool/result', message: messageOf('res-1', 'tool',
      [{ type: 'text', text: '10 hits' }], { kind: 'tool', callId: 'call_1' },
      { toolCallId: 'call_1', isError: true }),
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      meta: { durationMs: 12 } }],
    [7, { seq: 7, type: 'assistant/message', message: messageOf('asst-2', 'assistant', [
      { type: 'tool-call', id: 'call_2', name: 'read_file', arguments: '{"path":"b.ts"}' },
    ], MODEL_SOURCE) }],
    [10, { seq: 10, type: 'tool/result', message: messageOf('res-2', 'tool',
      [{ type: 'text', text: 'file bytes' }], { kind: 'tool', callId: 'call_2' },
      { toolCallId: 'call_2', isError: false }) }],
    [11, { seq: 11, type: 'user/message', message: messageOf('user-2', 'user',
      [{ type: 'text', text: 'go on' }], { kind: 'user' }) }],
    [12, { seq: 12, type: 'developer/message', message: messageOf('dev-1', 'developer',
      [{ type: 'text', text: 'tools added' }], { kind: 'developer' }) }],
    [13, { seq: 13, type: 'assistant/message', message: messageOf('asst-4', 'assistant', [
      { type: 'text', text: 'writing' },
      { type: 'tool-call', id: 'call_3', name: 'write_file',
        arguments: '{"path":"src/a.ts","bytes":"export const x = 1"}' },
    ], MODEL_SOURCE) }],
    [15, { seq: 15, type: 'tool/result', message: messageOf('res-3', 'tool', [],
      { kind: 'tool', callId: 'call_3' }, { toolCallId: 'call_3', isError: false }) }],
    [16, { seq: 16, type: 'system/message', message: messageOf('sys-2', 'system',
      [{ type: 'text', text: 'section note' }], { kind: 'system-prompt' }) }],
    [17, { seq: 17, type: 'assistant/message', message: messageOf('asst-3', 'assistant',
      [{ type: 'text', text: 'done' }], MODEL_SOURCE) }],
  ]);
}

function shapeCase(turn = 2, step = 1, origins = fakeOrigins()):
  { plan: RebuildPlan; rows: readonly RebuildRow[] } {
  const outcome = planRebuild({
    nodes: fakeLog(),
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts: [
      { unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: 4, digest: sha256Sync(REASONING_BYTES) },
      { unitId: 'unit-a3', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: 13, digest: sha256Sync(ARGUMENTS_BYTES) },
    ],
  });
  assert.equal(outcome.ok, true, 'the plan was refused');
  if (!outcome.ok || outcome.plan === null) throw new Error('unreachable');
  let ids = 0;
  const block = buildRebuild({
    plan: outcome.plan, sessionId: 's', turn, step, shadowedTokenCount: 4242,
    origins,
    removedUnits: new Map([['unit-r1', R1_UNIT], ['unit-a3', A3_UNIT]]),
    newMessageId: () => `new-${String(++ids)}`,
  });
  return { plan: outcome.plan, rows: block.rows };
}

function precheck(rows: readonly RebuildRow[], readers?: HostRebuildReaders,
  headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>) {
  const input: RebuildPrecheckInput = {
    rows, turn: 2, step: 1,
    leadingSurfaceSeqs: [2, 3],
    ...(readers === undefined ? {} : { readers }),
    ...(headerEvents === undefined ? {} : { headerEvents }),
  };
  return precheckRebuild(input);
}

function hostTree(): string | null {
  const candidates: string[] = [];
  if (process.env.DSH_ROOT !== undefined) candidates.push(process.env.DSH_ROOT);
  try {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
    candidates.push(join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'));
  } catch {
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'dsh-session-format-v3-to-v4', 'package.json'))) return dir;
  }
  return null;
}

const TREE = hostTree();
const HOST = TREE === null ? null
  : loadHostRebuildReaders(join(TREE, 'dsh-session-format-v3-to-v4', 'package.json'));
const HOST_SKIP = 'the installed dsh tree is not resolvable on this machine';


test('the reads refuse a loaded package that lost one export', () => {
  const format = {
    assertV4RowAdmission: () => undefined,
    assertReleasedV4Relationships: () => undefined,
  };
  const session = { KNOWN_SESSION_EVENT_TYPES: new Set(['turn/start']) };
  const readers = readersOf(format, session);
  assert.ok(readers !== null);
  assert.equal(readers.rowAdmission, format.assertV4RowAdmission);
  assert.equal(readers.relationships, format.assertReleasedV4Relationships);
  assert.equal(readers.knownEventTypes, session.KNOWN_SESSION_EVENT_TYPES);
  assert.equal(readersOf({}, session), null);
  assert.equal(readersOf({ assertV4RowAdmission: () => undefined }, session), null);
  assert.equal(readersOf({ assertReleasedV4Relationships: () => undefined }, session), null);
  assert.equal(readersOf(format, {}), null);
  assert.equal(readersOf(format, { KNOWN_SESSION_EVENT_TYPES: ['turn/start'] }), null);
});

test('without readers every plan is refused as precheck-unavailable', () => {
  const { rows } = shapeCase();
  assert.deepEqual(precheck(rows), { ok: false, code: PRECHECK_UNAVAILABLE });
  assert.equal(PRECHECK_UNAVAILABLE, 'precheck-unavailable');
  assert.equal(FINAL_PRECHECK_REFUSALS.has(PRECHECK_UNAVAILABLE), true);
  assert.equal(FINAL_PRECHECK_REFUSALS.size, 1, 'the class holds only this code');
  assert.equal(isFinalPrecheckRefusal(PRECHECK_UNAVAILABLE), true);
  assert.equal(isFinalPrecheckRefusal(unknownEventTypeCode('turn/start')), true);
  assert.equal(isFinalPrecheckRefusal('assistant/message does not match an open turn and step'),
    false, 'a refusal a later append can clear stays outside the class');
});

test('ISSUE-1066: a row type outside the host vocabulary is refused by name and classed final', () => {
  const { rows } = shapeCase();
  const first = rows[0];
  assert.ok(first !== undefined);
  const readers: HostRebuildReaders = {
    knownEventTypes: new Set<string>(['user/message']),
    rowAdmission: () => undefined,
    relationships: () => undefined,
  };
  const outcome = precheck(rows, readers);
  assert.deepEqual(outcome, { ok: false, code: unknownEventTypeCode(first.type) });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code,
    `event type ${first.type} is not in the host's known event types`,
    'the code still names the offending type');
  assert.equal(isFinalPrecheckRefusal(outcome.code), true,
    'the listener spends the batch on this code');
});

test('the host takes a well-formed block whole', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  assert.deepEqual(precheck(rows, HOST ?? undefined), { ok: true });
});

test('refuses a copy that carries the old turn and step', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase(1, 1);
  assert.deepEqual(precheck(rows, HOST ?? undefined), {
    ok: false, code: 'assistant/message does not match an open turn and step',
  });
});

test('refuses a result copy whose tool/call copy is missing', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const without = rows.filter(row => !(row.kind === 'call-copy' && row.data.callId === 'call_1'));
  assert.notEqual(without.length, rows.length);
  assert.deepEqual(precheck(without, HOST ?? undefined), {
    ok: false, code: 'tool/result call_1 is not the exact TOOL_NOT_STARTED repair',
  });
});

test('refuses a copied call that nothing answers', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const without = rows.filter(row => {
    if (row.kind === 'call-copy' && row.data.callId === 'call_1') return false;
    if (row.kind === 'result-copy' && row.data.message.toolCallId === 'call_1') return false;
    return true;
  });
  assert.notEqual(without.length, rows.length);
  assert.deepEqual(precheck(without, HOST ?? undefined), {
    ok: false, code: 'step/end leaves unresolved tool call call_1',
  });
});

test('the same-version load takes a copy with the old stream', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const stream = structuredClone(rows) as RebuildRow[];
  const first = stream.find(row => row.kind === 'assistant-copy');
  assert.ok(first !== undefined);
  (first.data as { stream: unknown }).stream =
    [{ time: 1, chunk: { type: 'text-delta', index: 0, text: 'kept' } }];
  assert.deepEqual(precheck(stream, HOST ?? undefined), { ok: true });
});

test('refuses a tool/call copy that differs from its block', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const call = mutated.find(row => row.kind === 'call-copy' && row.data.callId === 'call_1');
  assert.ok(call !== undefined);
  (call.data as { name: string }).name = 'other_tool';
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: 'tool/call call_1 does not match one advertised tool call',
  });
});

test('refuses a range that shadows node 0', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const price = mutated[0];
  assert.ok(price !== undefined && price.kind === 'price');
  const span = price.data as unknown as {
    shadowedRange: { start: number; end: number }; shadowedSeqs: number[];
  };
  span.shadowedRange = { start: 2, end: 17 };
  span.shadowedSeqs = [2, 3, 4, 6, 7, 10, 11, 12, 13, 15, 16, 17];
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: 'compaction cannot shadow the protected system head',
  });
});

test('refuses a range that is not the current suffix', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const price = mutated[0];
  assert.ok(price !== undefined && price.kind === 'price');
  (price.data as { shadowedRange: { start: number; end: number } }).shadowedRange =
    { start: 4, end: 16 };
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: 'compaction/prune shadowedSeqs do not name an exact current surface span',
  });
});

test('refuses a developer copy without its step number', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const developer = mutated.find(row => row.kind === 'message-copy' && row.type === 'developer/message');
  assert.ok(developer !== undefined);
  delete (developer.data as { step?: number }).step;
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: 'developer/message step must be a non-negative safe integer',
  });
});

test('a developer copy with tool additions takes the header event it cites', { skip: HOST === null && HOST_SKIP }, () => {
  const origins = new Map(fakeOrigins());
  origins.set(12, { seq: 12, type: 'developer/message', message: messageOf('dev-1', 'developer', [
    { type: 'text', text: 'tools added' },
    { type: 'tool-addition', toolName: 'new_tool' },
  ], { kind: 'developer' }), headerSeq: 5 });
  const { rows } = shapeCase(2, 1, origins);
  assert.deepEqual(precheck(rows, HOST ?? undefined), {
    ok: false, code: 'developer/message headerSeq must reference an earlier request/header',
  });
  const headerEvents = new Map<number, RebuildHeaderEvent>([[5, { data: {
    header: { config: { provider: 'deepseek' },
      tools: [{ name: 'new_tool', description: 'added mid-session',
        parameters: { type: 'object', properties: {} } }] },
  } }]]);
  assert.deepEqual(precheck(rows, HOST ?? undefined, headerEvents), { ok: true });
});

test('refuses an event type the host does not know', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated: RebuildRow[] = [...structuredClone(rows) as RebuildRow[]];
  mutated.push({
    kind: 'price', type: 'tool/code-dispatch',
    data: {}, surfaceOp: null, sourceEventSeqs: [], ownSources: [],
  } as unknown as RebuildRow);
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: `event type tool/code-dispatch is not in the host's known event types`,
  });
});

test('refuses the row types a plugin would write', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  for (const type of ['plugin:cremator/rebuild', 'cremator/rebuild']) {
    const mutated: RebuildRow[] = [...structuredClone(rows) as RebuildRow[]];
    mutated.push({
      kind: 'price', type,
      data: {}, surfaceOp: null, sourceEventSeqs: [], ownSources: [],
    } as unknown as RebuildRow);
    assert.deepEqual(precheck(mutated, HOST ?? undefined), {
      ok: false, code: `event type ${type} is not in the host's known event types`,
    });
  }
});

test('refuses a message without an id', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const result = mutated.find(row => row.kind === 'result-copy');
  assert.ok(result !== undefined);
  (result.data as { message: { id: string } }).message.id = '';
  const seq = String(22 + mutated.indexOf(result));
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: `format v4 tool/result at seq ${seq} requires a first-class message with a string id`,
  });
});

test('refuses a result error without isError', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const result = mutated.find(row => row.kind === 'result-copy' && row.data.error !== undefined);
  assert.ok(result !== undefined);
  ((result.data as unknown as { message: { isError: boolean } }).message).isError = false;
  const seq = String(22 + mutated.indexOf(result));
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: `format v4 tool/result at seq ${seq} carries error metadata for a non-error tool result`,
  });
});

test('refuses a price row that is not next to the replacement', { skip: HOST === null && HOST_SKIP }, () => {
  const { rows } = shapeCase();
  const mutated = structuredClone(rows) as RebuildRow[];
  const price = mutated[0];
  assert.ok(price !== undefined && price.kind === 'price');
  const replacement = mutated[1];
  assert.ok(replacement !== undefined && replacement.kind === 'replacement');
  mutated[0] = replacement;
  mutated[1] = price;
  assert.deepEqual(precheck(mutated, HOST ?? undefined), {
    ok: false, code: 'compaction/prune shadowedSeqs do not name an exact current surface span',
  });
});

runSuite("test/rebuild-precheck.test.ts");

