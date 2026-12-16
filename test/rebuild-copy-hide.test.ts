import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import { buildRebuild } from '../src/rebuild-events.js';
import type {
  RebuildBlockInput, RebuildContentBlock, RebuildMessage, RebuildOrigin,
  RebuildRemovedUnit, RebuildRow,
} from '../src/rebuild-events.js';
import { planRebuild } from '../src/rebuild-plan.js';
import type { RebuildNode, RebuildPlan } from '../src/rebuild-plan.js';


const REASONING = 'chain of thought step by step';
const REASONING_BYTES = toBytes(REASONING);
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

const REASONING_UNIT: RebuildRemovedUnit = {
  kind: 'assistant-reasoning', unitId: 'unit-r', nodeId: 'dsh:s:scope:2:reasoning:0',
  bytes: REASONING_BYTES, blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
};

function log(): RebuildNode[] {
  return [
    { type: 'user/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 2, visible: true, contentBlocks: 3,
      toolCallIds: ['call_1'], unitDigests: [sha256Sync(REASONING_BYTES)] },
    { type: 'tool/call', seq: 3, callId: 'call_1', name: 'read_file' },
    { type: 'tool/result', seq: 4, visible: true, callId: 'call_1', contentBlocks: 1 },
    { type: 'user/message', seq: 5, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 6, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
    { type: 'developer/message', seq: 7, visible: true, contentBlocks: 1 },
    { type: 'system/message', seq: 8, visible: true, contentBlocks: 1 },
  ];
}

function message(id: string, role: string, content: readonly RebuildContentBlock[],
  source: RebuildMessage['source'], extra: Readonly<Record<string, unknown>> = {}): RebuildMessage {
  return { id, role, content, source, ...extra };
}

function origins(): Map<number, RebuildOrigin> {
  return new Map<number, RebuildOrigin>([
    [1, { seq: 1, type: 'user/message', message: message('user-1', 'user', [
      { type: 'text', text: 'start' },
    ], { kind: 'user' }) }],
    [2, { seq: 2, type: 'assistant/message', message: message('asst-1', 'assistant', [
      { type: 'reasoning', text: REASONING },
      { type: 'text', text: 'reading now' },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
    ], MODEL_SOURCE) }],
    [4, { seq: 4, type: 'tool/result', message: message('result-1', 'tool', [
      { type: 'text', text: 'file body' },
    ], { kind: 'tool', callId: 'call_1' }, { toolCallId: 'call_1' }) }],
    [5, { seq: 5, type: 'user/message', message: message('user-1', 'user', [
      { type: 'text', text: 'go on' },
    ], { kind: 'user' }) }],
    [6, { seq: 6, type: 'assistant/message', message: message('asst-2', 'assistant', [
      { type: 'text', text: 'done' },
    ], MODEL_SOURCE) }],
    [7, { seq: 7, type: 'developer/message', message: message('dev-1', 'developer', [
      { type: 'text', text: 'project rules' },
    ], { kind: 'developer' }), headerSeq: 0 }],
    [8, { seq: 8, type: 'system/message', message: message('sys-1', 'system', [
      { type: 'text', text: 'system note' },
    ], { kind: 'system-prompt' }) }],
  ]);
}

function blockInput(): RebuildBlockInput {
  const outcome = planRebuild({
    nodes: log(), programmaticCallIds: new Set<string>(), imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts: [{ unitId: 'unit-r', kind: 'assistant-reasoning', action: 'forgetall',
      nodeSeq: 2, digest: sha256Sync(REASONING_BYTES) }],
  });
  assert.equal(outcome.ok, true, 'the fixture plan was refused');
  if (!outcome.ok || outcome.plan === null) throw new Error('unreachable');
  let ids = 0;
  return {
    plan: outcome.plan as RebuildPlan, sessionId: 's', turn: 2, step: 1,
    shadowedTokenCount: 4242, origins: origins(),
    removedUnits: new Map([['unit-r', REASONING_UNIT]]),
    newMessageId: () => `new-${String(++ids)}`,
  };
}

function rowsOfKind<K extends RebuildRow['kind']>(rows: readonly RebuildRow[], kind: K):
  Extract<RebuildRow, { kind: K }>[] {
  return rows.filter((row): row is Extract<RebuildRow, { kind: K }> => row.kind === kind);
}

function markerOf(row: RebuildRow): boolean {
  if (row.kind === 'price' || row.kind === 'replacement') return false;
  if (row.kind === 'message-copy' && row.type === 'user/message') {
    return row.data.source['crematorCopy'] === true;
  }
  return row.data['crematorCopy'] === true;
}

function modelMessageOf(row: RebuildRow): RebuildMessage | undefined {
  if (row.kind === 'price' || row.kind === 'replacement' || row.kind === 'call-copy') return undefined;
  return row.type === 'user/message' ? row.data : row.data.message;
}

function stripped(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripped);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'crematorCopy') continue;
      out[key] = stripped(entry);
    }
    return out;
  }
  return value;
}


interface MatchResult { id: string; role: 'start' | 'update'; exclusive?: true }
interface ClientDefinition {
  kind: string; target?: string;
  match(event: unknown): MatchResult | null;
  start(context: unknown, match: unknown, reader: unknown): unknown;
  update(context: unknown, match: unknown): unknown;
  buildViewNode?(context: unknown): unknown;
}
interface Plugin { inject: string[]; apply(ctx: unknown): void }

let clientLoad = 0;

async function clientDefinitions(): Promise<Map<string, ClientDefinition>> {
  const loaded: { id: string; factory(resolve: (id: string) => unknown): Plugin }[] = [];
  const saved = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { __ModuleLoader__: { load(entry: unknown) { loaded.push(entry as never); } } };
  try {
    await import(`../dist/client.js?copy-hide=${String(++clientLoad)}`);
    const React = new Proxy({}, { get: () => () => null });
    const plugin = loaded[0]?.factory((id: string) => {
      if (id === 'react') return React;
      throw new Error(`not provided: ${id}`);
    });
    assert.ok(plugin, 'the artifact registered no plugin');
    const definitions = new Map<string, ClientDefinition>();
    const ctx = {
      slots: {
        inject(_name: string, activate: () => unknown) { activate(); },
        register() { return () => {}; },
      },
      remote: { commands: {} },
      uiConversation: { events: { register(definition: ClientDefinition) {
        definitions.set(definition.kind, definition);
        return () => {};
      } } },
    };
    plugin.apply(ctx);
    return definitions;
  } finally {
    if (saved === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = saved;
  }
}


interface ChatDefinition {
  kind: string; target?: string;
  match(event: unknown): MatchResult | null;
  buildViewNode?(context: unknown): unknown;
}

function visibleSeqs(events: readonly unknown[], definitions: readonly ChatDefinition[]): number[] {
  const visible: number[] = [];
  for (const event of events) {
    const matches = definitions
      .map(definition => ({ definition, result: definition.match(event) }))
      .filter((entry): entry is { definition: ChatDefinition; result: MatchResult } => entry.result !== null);
    const claimed = new Set(matches.filter(entry => entry.result.exclusive === true)
      .map(entry => entry.definition.target));
    for (const entry of matches) {
      if (entry.definition.target !== undefined && entry.result.exclusive !== true
        && claimed.has(entry.definition.target)) continue;
      if (entry.definition.buildViewNode?.({}) !== null) visible.push((event as { seq: number }).seq);
    }
  }
  return visible;
}

const ORIGINALS = [1, 2, 4, 5, 6, 7, 8];
const COPY_KINDS = ['assistant-copy', 'call-copy', 'result-copy', 'message-copy',
  'assistant-copy', 'message-copy', 'message-copy'];

function fakeChat(): ChatDefinition {
  return {
    kind: 'fake-message', target: 'chat',
    match(event) {
      return (event as { surfaceOp?: unknown }).surfaceOp === 'append'
        ? { id: String((event as { seq: number }).seq), role: 'start' } : null;
    },
    buildViewNode() { return { kind: 'fake-message' }; },
  };
}

const originData = (origin: RebuildOrigin): unknown =>
  origin.type === 'user/message' ? origin.message
    : { turn: 1, step: 1, message: origin.message };

interface StoredEvent {
  readonly seq: number; readonly type: string; readonly data: unknown;
  readonly surfaceOp?: unknown; readonly sourceEventSeqs?: readonly number[];
}

function storedEvents(block: ReturnType<typeof buildRebuild>): StoredEvent[] {
  const events: StoredEvent[] = [];
  for (const node of log()) {
    if (node.type === 'tool/call') continue;
    const origin = origins().get(node.seq);
    assert.ok(origin, `no fixture origin at ${String(node.seq)}`);
    events.push({ seq: node.seq, type: origin.type, data: originData(origin), surfaceOp: 'append' });
  }
  let seq = 9;
  for (const row of block.rows) {
    const event: StoredEvent = {
      seq: seq++, type: row.type, data: row.data,
      ...(row.surfaceOp === null ? {} : { surfaceOp: row.surfaceOp }),
      ...(row.sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs: row.sourceEventSeqs }),
    };
    events.push(structuredClone(event));
  }
  return events;
}

test('every copy row carries the copy marker outside its content', () => {
  const block = buildRebuild(blockInput());
  const copies = block.rows.filter(row => row.kind !== 'price' && row.kind !== 'replacement');
  assert.deepEqual(copies.map(row => row.kind), COPY_KINDS);
  for (const row of copies) assert.equal(markerOf(row), true, `row ${row.kind} has no marker`);
  for (const row of block.rows) {
    if (row.kind === 'price' || row.kind === 'replacement') {
      assert.equal(markerOf(row), false, `${row.kind} must not be marked`);
      continue;
    }
    const payload = modelMessageOf(row);
    if (payload !== undefined) {
      assert.equal(JSON.stringify(payload.content).includes('crematorCopy'), false,
        `${row.kind}: the marker is inside a content block`);
      if (row.type !== 'user/message') {
        assert.equal(JSON.stringify(payload).includes('crematorCopy'), false,
          `${row.kind}: the marker is inside the model message`);
      } else {
        assert.equal(payload.source['crematorCopy'], true, 'the user copy marks its source');
      }
    }
    if (row.kind === 'call-copy') {
      assert.equal(row.data.arguments.includes('crematorCopy'), false,
        'the call copy arguments stay the model payload');
    }
  }
});

test('the stored block keeps every copy and every copy payload is the origin plus its new id', () => {
  const block = buildRebuild(blockInput());
  const events = storedEvents(block);
  assert.equal(events.length, 7 + block.rows.length,
    'the stored log holds the append originals and every block row');
  const copies = block.rows.filter(row => row.kind !== 'price' && row.kind !== 'replacement');
  const stored = events.filter(event => {
    const data = event.data as { crematorCopy?: unknown; source?: { crematorCopy?: unknown } } | undefined;
    return data?.crematorCopy === true || data?.source?.crematorCopy === true;
  });
  assert.equal(stored.length, copies.length, 'every copy survives the store');

  const assistant = rowsOfKind(block.rows, 'assistant-copy')[0];
  assert.ok(assistant);
  const assistantOrigin = origins().get(2);
  assert.ok(assistantOrigin?.type === 'assistant/message');
  assert.deepEqual(stripped(assistant.data.message), stripped({
    ...assistantOrigin.message, id: assistant.data.message.id,
    content: [{ type: 'text', text: 'reading now' },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' }],
  }));
  for (const row of copies) {
    const payload = modelMessageOf(row);
    if (payload !== undefined) {
      assert.equal(JSON.stringify(payload.content).includes('crematorCopy'), false,
        `${row.kind}: the stored payload carries the marker in its content`);
    }
  }
});

test('the client Definition claims only marked copies and publishes no node', async () => {
  const definitions = await clientDefinitions();
  const copy = definitions.get('cremator-copy');
  assert.ok(copy, 'the built client registered no cremator-copy Definition');
  assert.equal(copy.target, 'chat');
  assert.equal(copy.buildViewNode?.({}), null);
  const marked = { seq: 90, type: 'assistant/message', surfaceOp: 'append',
    data: { crematorCopy: true, message: { role: 'assistant', content: [] } } };
  const markedUser = { seq: 91, type: 'user/message', surfaceOp: 'append',
    data: { role: 'user', content: [], source: { kind: 'user', crematorCopy: true } } };
  const plain = { seq: 92, type: 'user/message', surfaceOp: 'append',
    data: { role: 'user', content: [], source: { kind: 'user' } } };
  const receipt = { seq: 93, type: 'user/message', data: { role: 'user', content: [],
    source: { kind: 'cremator-receipt' } }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } };
  for (const event of [marked, markedUser]) {
    assert.equal(copy.match(event)?.exclusive, true,
      `${event.type} at ${String(event.seq)} is not claimed`);
  }
  const foldCheckpoint = { seq: 94, type: 'user/message',
    data: { role: 'user', content: [], source: { kind: 'compact-checkpoint',
      compactionId: 'c', plugin: 'cremator', form: 'fold' } },
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } };
  const foldSummary = { seq: 95, type: 'compaction/summary',
    data: { compactionId: 'c', summary: [] } };
  const foldCard = { seq: 96, type: 'command/done',
    data: { commandId: 'x', kind: 'success', text: 'CREMATOR fold' } };
  const falseMarker = { seq: 97, type: 'assistant/message', surfaceOp: 'append',
    data: { crematorCopy: false, message: { role: 'assistant', content: [] } } };
  for (const event of [plain, receipt, foldCheckpoint, foldSummary, foldCard, falseMarker]) {
    assert.equal(copy.match(event), null, `${event.type} at ${String(event.seq)} was claimed`);
  }
});

test('the rebuilt transcript shows the originals and no copies', async () => {
  const definitions = await clientDefinitions();
  const copy = definitions.get('cremator-copy');
  assert.ok(copy);
  const block = buildRebuild(blockInput());
  const events = storedEvents(block);
  const visible = visibleSeqs(events, [fakeChat(), copy as unknown as ChatDefinition]);
  for (const seq of ORIGINALS) assert.ok(visible.includes(seq), `origin ${String(seq)} disappeared`);
  assert.deepEqual(visible, ORIGINALS, 'no copy and no receipt became a transcript row');
});

test('a copied tool call cannot reach the trajectory view after its replacement result', async () => {
  const definitions = await clientDefinitions();
  const chatCopy = definitions.get('cremator-copy');
  const trajectoryCopy = definitions.get('cremator-copy-trajectory');
  assert.ok(chatCopy, 'the built client registered no chat copy Definition');
  assert.ok(trajectoryCopy, 'the built client registered no trajectory copy Definition');
  assert.equal(trajectoryCopy.target, 'trajectory');
  assert.equal(trajectoryCopy.buildViewNode?.({}), null);

  const callId = 'call_1';
  const toolResult = (seq: number, copy: boolean) => ({
    seq, type: 'tool/result',
    surfaceOp: copy ? 'append' : { op: 'replace', startSeq: 1, endSeq: 1 },
    data: { ...(copy ? { crematorCopy: true } : {}),
      message: { role: 'tool', source: { kind: 'tool', callId },
        toolCallId: callId, content: [] } },
  });
  const copiedCall = { seq: 3, type: 'tool/call',
    data: { callId, crematorCopy: true } };
  const events = [toolResult(2, false), copiedCall, toolResult(4, true)];
  const trajectory: ChatDefinition = {
    kind: 'fake-trajectory-tool', target: 'trajectory',
    match(event) {
      const value = event as { type?: string };
      if (value.type === 'tool/call') return { id: callId, role: 'start' };
      if (value.type === 'tool/result') return { id: callId, role: 'update' };
      return null;
    },
  };
  const seen = new Map<string, string[]>();
  for (const event of events) {
    const matched = [trajectoryCopy, trajectory]
      .map(definition => ({ definition, result: definition.match(event) }))
      .filter((entry): entry is { definition: ChatDefinition; result: MatchResult } => entry.result !== null);
    const claimed = new Set(matched.filter(entry => entry.result.exclusive === true)
      .map(entry => entry.definition.target));
    for (const entry of matched) {
      if (entry.definition !== trajectory) continue;
      if (claimed.has('trajectory')) continue;
      const roles = seen.get(entry.result.id) ?? [];
      if (entry.result.role === 'start' && roles.length > 0) {
        throw new Error('trajectory received an update before its start Match');
      }
      roles.push(entry.result.role);
      seen.set(entry.result.id, roles);
    }
  }
  assert.deepEqual(seen.get(callId), ['update'], 'the copied call must not start a trajectory context');
});

runSuite('rebuild copy hide');
