import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSuite, test } from './support/cases.mjs';
import { canonicalManifestBytes, UnitTracker } from '@cremator/core';
import { createMainWireCapture } from '../src/main-wire.js';
import { decideForget } from '../src/forget-tool.js';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession, RacoonsJournalSink,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveSessionStorage,
  resolveStorage } from '../src/plugin.js';
import { CREMATOR_JOURNAL_KINDS } from '../src/journal-kinds.js';
import type { MountJournal, RacoonsJournalKind } from '../src/journal-kinds.js';
import { applyPrunePass, pruneEventId } from '../src/prune-apply.js';
import { argumentsMarkerFor } from '../src/rebuild-events.js';
import { PRUNE_ROUND_FILE, readKeptUnits, writePendingAppends,
  writePruneRound, writeTableAskFired } from '../src/prune-round-store.js';
import { foldTextOf } from '../src/t2-fold.js';
import { PruneWindowTrigger } from '@cremator/core';
import { openLedger } from '../src/storage.js';
import { hostPointOf, t1TargetOf } from '../src/host-point.js';

const BODY = (name: string): string =>
  `${name} line one is the first body line\n${name} line two is the second body line\n`
  + `${name} line three is the third body line\n`;

const HOST_MAIN = {
  system: 'MAIN SYSTEM BYTES',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read the files' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading them.' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'result bytes' }] },
  ],
};

function estimateMessage(message: unknown): number {
  return Math.ceil(JSON.stringify(message).length / 4);
}

function fakeSession(id: string): DshMountSession & {
  readonly log: DshMountEvent[];
  readonly surfaceNodes: number[];
  setRoute(next: { readonly provider: string; readonly model: string }): void;
} {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  let route = { provider: 'a6', model: 'prune-model' };
  const session = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes }; },
    get log() { return log; },
    get surfaceNodes() { return surfaceNodes; },
    requestHeader: () => ({ config: { provider: route.provider, model: route.model } }),
    setRoute(next: { readonly provider: string; readonly model: string }) {
      route = { provider: next.provider, model: next.model };
    },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage(event: DshMountEvent): unknown {
      const data = event.data as Record<string, unknown> | undefined;
      if (data === undefined) return null;
      switch (event.type) {
        case 'user/message': return data;
        case 'system/message':
        case 'developer/message':
        case 'assistant/message': {
          const message = data['message'] as { readonly content?: readonly unknown[] } | undefined;
          return message === undefined || (message.content?.length ?? 0) === 0 ? null : message;
        }
        case 'tool/result': return data['message'] ?? null;
        default: return null;
      }
    },
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      return event;
    },
  };
  return session;
}

function seedRead(session: ReturnType<typeof fakeSession>, params: {
  turn: number; callId: string; target: string; body?: string;
  readMeta?: boolean;
}): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  const body = params.body ?? BODY(params.target);
  const lines = body.replace(/\n$/u, '').split('\n')
    .map((line, index) => ({ number: index + 1, text: line }));
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: 1 });
  session.append('system/message', { turn: params.turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(params.turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text(`read ${params.target}`)],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` },
  { surfaceOp: 'append' });
  session.append('tool/call', { turn: params.turn, step: 1, callId: params.callId,
    name: 'read', arguments: JSON.stringify({ file_path: params.target }) });
  session.append('assistant/message', { turn: params.turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [text('reading'), { type: 'tool-call', id: params.callId, name: 'read',
      arguments: JSON.stringify({ file_path: params.target }) }],
    id: `asst-${params.callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: params.turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: params.callId }, toolCallId: params.callId,
    content: [text(body)], isError: false, id: `result-${params.callId}` },
  ...(params.readMeta === true ? { meta: { path: params.target, offset: 1,
    totalLines: lines.length, lines } } : {}) },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: params.turn, step: 1 });
  session.append('turn/end', { turn: params.turn });
}

function seedFixture(session: ReturnType<typeof fakeSession>): void {
  seedRead(session, { turn: 1, callId: 'c1', target: 'one.txt' });
  seedRead(session, { turn: 2, callId: 'c2', target: 'two.txt' });
  seedRead(session, { turn: 3, callId: 'c3', target: 'three.txt' });
}

function seedMiss(session: ReturnType<typeof fakeSession>, params: {
  turn: number; step?: number; callId: string; path: string; endTurn?: boolean;
}): void {
  const step = params.step ?? 1;
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step });
  session.append('user/message', { content: [{ type: 'text', text: `search ${params.path}` }],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` },
  { surfaceOp: 'append' });
  session.append('tool/call', { turn: params.turn, step, callId: params.callId,
    name: 'grep', arguments: JSON.stringify({ pattern: 'NEEDLE', path: params.path }) });
  session.append('assistant/message', { turn: params.turn, step, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [{ type: 'tool-call', id: params.callId, name: 'grep',
      arguments: JSON.stringify({ pattern: 'NEEDLE', path: params.path }) }],
    id: `asst-${params.callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: params.turn, step, message: { role: 'tool',
    source: { kind: 'tool', callId: params.callId }, toolCallId: params.callId,
    content: [{ type: 'text', text: 'no matches' }], isError: false,
    id: `result-${params.callId}` },
  meta: { shape: 'matches', files: [], truncated: false, total: 0 } },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: params.turn, step });
  if (params.endTurn === true) session.append('turn/end', { turn: params.turn });
}

function parkBilledRow(session: ReturnType<typeof fakeSession>, turn: number,
  inputTokens: number): void {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('system/message', { turn, step: 1, message: { role: 'system',
    content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' },
    id: `sys-billed-${String(turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [{ type: 'text', text: 'previous request' }],
    source: { kind: 'user' }, role: 'user', id: `user-billed-${String(turn)}` },
  { surfaceOp: 'append' });
  session.append('assistant/message', { turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [{ type: 'text', text: 'previous answer' }], id: `asst-billed-${String(turn)}` },
  usage: { inputTokens, outputTokens: 10 } }, { surfaceOp: 'append' });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn });
}

interface FakeLlm {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal):
    Promise<{ context?: { contextWindow?: number } }>;
}

function fakeLlm(answer: string | readonly string[]): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  const texts = typeof answer === 'string' ? [answer] : [...answer];
  return {
    calls,
    stream(options) {
      calls.push(options);
      const text = texts[Math.min(calls.length - 1, texts.length - 1)] ?? '';
      return (async function* emit() {
        yield { type: 'text-delta', index: 0, text: text.slice(0, 5) };
        yield { type: 'text-delta', index: 0, text: text.slice(5) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function collector(): { records: { kind: string; [field: string]: unknown }[];
  sink: RacoonsJournalSink } {
  const records: { kind: string; [field: string]: unknown }[] = [];
  return { records, sink: record => { records.push({ ...record }); } };
}

async function mounted(params: {
  id: string; answer?: string | readonly string[]; window?: number | null; bar?: number;
  root?: string; seedTurnCount?: number; backstop?: boolean;
  enforcement?: 'apply' | 'record-only'; mainSystem?: string; capture?: boolean;
  windowFromHost?: number;
  askScope?: 'results' | 'expanded';
  fixture?: (session: ReturnType<typeof fakeSession>) => void;
  seed?: (session: ReturnType<typeof fakeSession>) => void;
  tiered?: boolean;
  floorBytes?: number;
  entryAskBatchSize?: number;
  priceMeter?: boolean;
}) {
  const session = fakeSession(params.id);
  if (params.seed !== undefined) params.seed(session);
  else if (params.fixture !== undefined) params.fixture(session);
  else if (params.seedTurnCount === undefined) seedFixture(session);
  else for (let turn = 1; turn <= params.seedTurnCount; turn += 1) {
    seedRead(session, { turn, callId: `c${String(turn)}`, target: `f${String(turn)}.txt` });
  }
  const records = collector();
  const mainWire = createMainWireCapture();
  if (params.capture !== false) {
    mainWire.note({ sessionId: session.id, provider: 'a6', model: 'prune-model',
      ...HOST_MAIN,
      ...(params.mainSystem === undefined ? {} : { system: params.mainSystem }) });
  }
  const llm = params.answer === undefined ? undefined : fakeLlm(params.answer);
  const hostWindow = params.windowFromHost;
  if (llm !== undefined && hostWindow !== undefined) {
    llm.resolveModelInfo = async () => ({ context: { contextWindow: hostWindow } });
  }
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64, tieredCompaction: params.tiered === true,
      ...(params.floorBytes === undefined ? {} : { floorBytes: params.floorBytes }),
      ...(params.entryAskBatchSize === undefined ? {} : {
        entryAskTrigger: { mode: 'count' },
        entryAskBatchSize: params.entryAskBatchSize,
        entryAskGrammar: '3option' }),
      ...(params.window === undefined ? {} : { contextWindowTokens: params.window }),
      ...(params.bar === undefined ? {} : { pruneThresholdTokens: params.bar }),
      ...(params.enforcement === undefined ? {} : { enforcement: params.enforcement }),
      ...(params.backstop === undefined ? {} : { nativeCompactionBackstop: params.backstop }),
      ...(params.askScope === undefined ? {} : { pruneAskScope: params.askScope }) },
    { hostModelInfo: params.windowFromHost !== undefined }),
    storage: params.root === undefined
      ? resolveStorage(undefined) : resolveStorage({ root: params.root }, params.root),
    journal: records.sink, mainWire,
    ...(params.priceMeter === false ? {} : { estimateMessage }),
    ...(llm === undefined ? {} : { llm }),
  });
  const entry = await mount.sessionFor(session.id, session);
  for (const event of session.log) mount.observe(session, event);
  mount.syncTranscript(entry, session);
  return { session, mount, entry, records, llm };
}

type Mounted = Awaited<ReturnType<typeof mounted>>;

async function scheduleForget(env: Mounted, path: string): Promise<void> {
  const decision = decideForget({
    snapshot: await env.entry.port.snapshot(),
    sessionId: env.entry.sessionId,
    request: { source: path, ranges: [], label: null },
    live: env.entry.port.transcript(),
  });
  assert.equal(decision.status, 'scheduled',
    `the forget on ${path} resolves to one held read unit`);
  if (decision.status !== 'scheduled') return;
  env.entry.pendingForgets.push(decision);
}






















test('an unknown cache applies a prune pass once: one revert, one epoch break', async () => {
  const env = await mounted({ id: 's-apply-unknown', window: 1_000_000,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const before = await env.entry.port.snapshot();
    assert.equal(before.cache.kind, 'unknown', 'the mount ships with no cache watermark');
    assert.equal(env.entry.adapter.capabilities.revertHistory, true,
      'the host session yields the revert seam');

    const prevItems = env.entry.port.transcript();
    const outcome = await env.mount.runPrune(env.session);
    assert.ok(outcome !== null, 'the pass settled');
    assert.equal(outcome.application?.removals.length, 1, 'the judged removal is the document');
    const forgottenNodeId = outcome.application?.removals[0]?.unitId === undefined
      ? undefined
      : outcome.plan.units.find(unit => unit.id === outcome.application?.removals[0]?.unitId)?.nodeId;
    assert.ok(forgottenNodeId !== undefined, 'the removal names a unit of this pass');
    const originalBytes = BODY('two.txt');

    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.ok(applied !== undefined, 'the pass reached the engine');
    assert.equal(applied['status'], 'applied', JSON.stringify(applied['issues']));
    assert.equal(applied['removals'], 1);
    const telemetry = env.records.records.filter(record => record['kind'] === 'telemetry')
      .map(record => record['event'] as { kind?: string; cutIndex?: number });
    assert.equal(telemetry.filter(event => event.kind === 'revert-applied').length, 1,
      'one epoch break for the pass');
    const application = telemetry.find(event => event.kind === 'application');
    assert.ok(application !== undefined, 'the host application is journaled');
    assert.equal(env.session.log.filter(event => {
      const op = event.surfaceOp as { op?: string } | undefined;
      return op?.op === 'replace';
    }).length, 1, 'one shadow-replace, the epoch break');
    const items = env.entry.port.transcript();
    assert.equal(items.some(item => new TextDecoder().decode(item.bytes) === originalBytes), false,
      'the forgotten body left the transcript');
    const receipt = items.find((item): item is Extract<typeof item, { recordId: string }> =>
      item.role === 'system' && 'recordId' in item
      && new TextDecoder().decode(item.bytes).startsWith('[not retained]'));
    assert.ok(receipt !== undefined, 'a RACOONS record replaced the forgotten result');
    const at = items.indexOf(receipt);
    const forgottenAt = prevItems.findIndex(item => item.id === forgottenNodeId);
    assert.ok(forgottenAt > 0, 'the forgotten node had a position before the apply');
    assert.equal(at, forgottenAt, 'the record occupies the forgotten node\'s position');
    assert.match(receipt.recordId, /^racoons:/u, 'and carries its receipt identity');
    assert.match(new TextDecoder().decode(receipt.bytes), /recall:sha256:/u,
      'the receipt names the recall id that can restore the bytes');
  } finally {
    await env.mount.close();
  }
});

test('a resolved host window reaches the apply leg and the removed-byte count', async () => {
  const env = await mounted({ id: 's-apply-host-window', window: null, bar: 1_000_000,
    windowFromHost: 200_000,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const head = env.session.surfaceNodes[0];
    assert.ok(head !== undefined, 'the system head is on the surface');
    const laterHead = env.session.log.find(event => event.type === 'system/message'
      && event.surfaceOp === 'append' && event.seq > head);
    assert.ok(laterHead !== undefined, 'a later system head is on the surface');
    env.session.append('turn/start', { turn: 4 });
    env.session.append('step/start', { turn: 4, step: 1 });
    env.session.append('system/message', { turn: 4, step: 1, message: { role: 'system',
      content: [{ type: 'text', text: 'system prompt v2' }],
      source: { kind: 'system-prompt' }, id: 'sys-normalized' } },
    { surfaceOp: { op: 'replace', startSeq: head, endSeq: head } });
    env.session.append('system/message', { turn: 4, step: 1, message: { role: 'system',
      content: [], source: { kind: 'system-prompt' }, id: 'sys-emptied' } },
    { surfaceOp: { op: 'replace', startSeq: laterHead.seq, endSeq: laterHead.seq } });
    for (const event of env.session.log.slice(-4)) env.mount.observe(env.session, event);
    env.mount.syncTranscript(env.entry, env.session);
    const outcome = await env.mount.runPrune(env.session);
    assert.ok(outcome !== null, 'the pass settled');
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.ok(applied !== undefined, 'the pass reached the engine');
    assert.equal(applied['status'], 'applied', JSON.stringify(applied['issues']));
    assert.equal(applied['window'], 200_000,
      'the apply planned against the window resolved from the host (ADR-0071)');
    assert.equal(typeof applied['removedBytes'], 'number',
      'the applied result reports the removed bytes');
    assert.ok((applied['removedBytes'] as number) > 0);
    assert.equal(env.records.records.some(record => record['kind'] === 'window-resolved'), true);
    assert.equal(env.records.records.some(record => record['kind'] === 'window-unresolved'), false);
  } finally {
    await env.mount.close();
  }
});

test('prune apply: a compacted transcript with a normalized head still applies (ISSUE-883)', async () => {
  let checkpointSeq = -1;
  const env = await mounted({
    id: 's-apply-compacted', window: 1_000_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}\n{"2":{"forgetall":true,"summary":"an old read"}}',
    seed: session => {
      for (const turn of [1, 2, 3]) {
        seedRead(session, { turn, callId: 'c' + turn, target: 'f' + turn + '.txt' });
      }
      const startSeq = session.log.findIndex(event => event.type === 'user/message');
      const endSeq = session.log.findIndex(event => event.type === 'tool/result'
        && (event.data as { message?: { toolCallId?: string } }).message?.toolCallId === 'c2');
      session.append('compaction/start', { turn: 3, compactionId: 'cmp-1' });
      session.append('compaction/summary', { compactionId: 'cmp-1',
        summary: [{ type: 'text', text: 'summary of the shadowed span' }],
        shadowedRange: { start: startSeq, end: endSeq } });
      checkpointSeq = session.append('user/message', { role: 'user',
        content: [{ type: 'text', text: 'checkpoint condensing the earlier span' }],
        source: { kind: 'compaction', compactionId: 'cmp-1' }, id: 'checkpoint-1' },
      { surfaceOp: { op: 'replace', startSeq, endSeq } }).seq;
      session.append('compaction/end', { turn: 3, compactionId: 'cmp-1' });
      seedRead(session, { turn: 4, callId: 'c4', target: 'f4.txt' });
    },
  });
  try {
    const head = env.session.surfaceNodes[0];
    assert.ok(head !== undefined, 'the system head is on the surface');
    env.session.append('turn/start', { turn: 5 });
    env.session.append('step/start', { turn: 5, step: 1 });
    env.session.append('system/message', { turn: 5, step: 1, message: { role: 'system',
      content: [{ type: 'text', text: 'system prompt v2' }],
      source: { kind: 'system-prompt' }, id: 'sys-normalized' } },
    { surfaceOp: { op: 'replace', startSeq: head, endSeq: head } });
    for (const event of env.session.log.slice(-3)) env.mount.observe(env.session, event);
    env.mount.syncTranscript(env.entry, env.session);
    const outcome = await env.mount.runPrune(env.session);
    assert.ok(outcome !== null, 'the pass settled');
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.ok(applied !== undefined, 'the pass reached the engine');
    assert.equal(applied['status'], 'applied', JSON.stringify(applied['issues']));
    assert.equal(applied['removals'], 2, 'the two post-compaction reads are forgotten');
    assert.ok(env.session.surfaceNodes.includes(checkpointSeq),
      'the compaction checkpoint stays on the surface');
    assert.equal(env.llm?.calls.length, 1);
  } finally {
    await env.mount.close();
  }
});

test('the half-window trigger fires once per crossing, not once per step', async () => {
  const env = await mounted({ id: 's-trigger', window: 300, answer: '{"1":{"keepall":true}}' });
  try {
    assert.equal(env.entry.pruneTrigger.enabled, true);
    assert.equal(env.entry.pruneTrigger.threshold, 150);
    for (let step = 1; step <= 3; step += 1) {
      await env.mount.runStep(env.session, { turn: 4, step });
    }
    const passes = env.records.records.filter(record => record['kind'] === 'prune-recorded');
    assert.equal(passes.length, 1, 'three steps above the line, one pass');
    const lines = env.records.records.filter(record => record['kind'] === 'prune-threshold');
    assert.equal(lines.length, 3, 'every boundary that evaluated the bar is journaled');
    const crossing = lines.filter(record => record['crossed'] === true);
    assert.equal(crossing.length, 1, 'the crossing is journaled once');
    assert.equal(crossing[0]?.['threshold'], 150);
    assert.equal(lines[0]?.['skipAt'], 210, 'the stop line is 70% of the 300-token window');
    assert.equal(lines[0]?.['postPassStopAt'], 166,
      'the first whole token over 55% of the window is journalled');
    assert.deepEqual(lines[0]?.['latch'],
      { lastFireUsage: null, belowSinceFire: false, baselinePending: false },
      'the line carries the latch before its reading');
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-092: the latch reads the host\'s billed prompt, never the text-only estimate', async () => {
  const env = await mounted({ id: 's-billed', window: 4_000,
    answer: '{"1":{"keepall":true}}' });
  try {
    assert.equal(env.entry.pruneTrigger.threshold, 2_000);
    const billed = [400, 800, 1_100, 1_500, 2_100, 2_400, 2_700, 3_000];
    const passesAfter: number[] = [];
    for (let step = 1; step <= 8; step += 1) {
      const pressure = billed[step - 1] ?? 0;
      env.mount.observe(env.session, env.session.append('assistant/message', {
        turn: 4, step,
        message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'still working' }], id: `asst-${String(step)}` },
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: pressure - 100 },
      }, { surfaceOp: 'append' }));
      await env.mount.runStep(env.session, { turn: 4, step });
      passesAfter.push(env.records.records
        .filter(record => record['kind'] === 'prune-recorded').length);
    }
    assert.deepEqual(passesAfter, [0, 0, 0, 0, 1, 1, 1, 1],
      'the bar arms at the fifth boundary and only once');
    const lines = env.records.records.filter(record => record['kind'] === 'prune-threshold');
    assert.equal(lines.length, 8, 'every boundary that evaluated the bar is journaled');
    const crossing = lines.filter(record => record['crossed'] === true);
    assert.equal(crossing.length, 1, 'the crossing is journaled once');
    assert.equal(crossing[0]?.['estimatedTokens'], 2_100, 'the reading is the host billed prompt');
    assert.equal(crossing[0]?.['barReading'], 'host-billed-prompt');
    const below = lines[0];
    assert.equal(below?.['crossed'], false, 'a boundary below the bar is an evaluation, not a fire');
    assert.equal(below?.['barReading'], 'host-billed-prompt',
      'and it still says which depth source the bar read');
    assert.equal(lines.slice(0, 4).every(record => record['crossed'] === false), true,
      'the four boundaries under the bar journal crossings of false');
    assert.equal(lines.every(record => record['barReading'] !== undefined), true,
      'no line is silent about its depth source');
    const local = Number(crossing[0]?.['contentTokens'])
      + Number(crossing[0]?.['prefixTokens']);
    assert.ok(local < 2_000, `the text-only estimate (${String(local)}) stays under the bar`);
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1093: an at-rest removal drops the parked billed row before the same boundary reads the bar',
  async () => {
    const env = await mounted({
      id: 's-1093-at-rest', window: 1_000_000, bar: 100_000,
      seed: (session) => {
        seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt' });
        seedRead(session, { turn: 2, callId: 'c2', target: 'a.txt' });
        parkBilledRow(session, 3, 500_000);
      },
    });
    try {
      const before = env.records.records.length;
      const step = await env.mount.runStep(env.session, { turn: 4, step: 1 });
      const atRest = step.atRest;
      assert.ok(atRest !== null, 'the at-rest pass returned a result');
      assert.equal(atRest.status, 'applied', 'the at-rest pass applied the reread removal');
      assert.ok((atRest.removedBytes ?? 0) > 0, 'the apply removed bytes');
      const line = env.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the boundary journals its bar reading');
      assert.equal(line['billedPromptTokens'], null,
        'the pre-removal billed row does not survive the at-rest removal');
      assert.equal(line['barReading'], 'local-estimate');
      assert.equal(line['estimatedTokens'],
        Number(line['contentTokens']) + Number(line['prefixTokens']),
        'the reading is the surface the at-rest pass left');
      assert.equal(line['crossed'], false, 'the removed depth does not fire a pass');
      assert.equal(env.records.records.slice(before)
        .some(record => record['kind'] === 'prune-recorded'), false,
      'no pass is attempted on the removed depth');
    } finally {
      await env.mount.close();
    }
  });

test('ISSUE-1093: an at-rest pass that applied only a seal keeps the host\'s parked row',
  async () => {
    const env = await mounted({
      id: 's-1093-seal', window: 1_000_000, bar: 100_000,
      seed: (session) => {
        seedMiss(session, { turn: 1, step: 1, callId: 'g1', path: 'a.txt' });
        seedMiss(session, { turn: 1, step: 2, callId: 'g2', path: 'b.txt', endTurn: true });
        parkBilledRow(session, 2, 500_000);
      },
    });
    try {
      const before = env.records.records.length;
      const step = await env.mount.runStep(env.session, { turn: 3, step: 1 });
      const atRest = step.atRest;
      assert.ok(atRest !== null, 'the at-rest pass returned a result');
      assert.equal(atRest.status, 'applied', 'the at-rest pass applied the seal');
      assert.equal(atRest.removedBytes ?? 0, 0, 'the seal removed no bytes');
      const line = env.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the boundary journals its bar reading');
      assert.equal(line['billedPromptTokens'], 500_000,
        'a seal-only apply keeps the host row');
      assert.equal(line['barReading'], 'host-billed-prompt');
      assert.equal(line['estimatedTokens'], 500_000,
        'the reading is the parked host row, not a local estimate');
    } finally {
      await env.mount.close();
    }
  });

test('ISSUE-1103: the tiered ladder reads the post-at-rest surface, and a seal keeps the parked row',
  async () => {
    const env = await mounted({
      id: 's-1103-tiered-at-rest', window: 1_000_000, bar: 100_000, tiered: true,
      seed: (session) => {
        seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt' });
        seedRead(session, { turn: 2, callId: 'c2', target: 'a.txt' });
        parkBilledRow(session, 3, 500_000);
      },
    });
    try {
      const before = env.records.records.length;
      const step = await env.mount.runStep(env.session, { turn: 4, step: 1 });
      const atRest = step.atRest;
      assert.ok(atRest !== null, 'the at-rest pass returned a result');
      assert.equal(atRest.status, 'applied', 'the at-rest pass applied the reread removal');
      assert.ok((atRest.removedBytes ?? 0) > 0, 'the apply removed bytes');
      const line = env.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the tiered ladder journals its bar reading');
      assert.equal(line['billedPromptTokens'], null,
        'the pre-removal billed row does not survive the at-rest removal');
      assert.equal(line['barReading'], 'local-estimate');
      assert.equal(line['estimatedTokens'],
        Number(line['contentTokens']) + Number(line['prefixTokens']),
        'the reading is the surface the at-rest pass left');
      assert.equal(line['crossed'], false, 'the removed depth does not fire a tier-1 pass');
      assert.equal(line['tier'], null, 'no tier fires on the removed depth');
      assert.equal(env.records.records.slice(before)
        .some(record => record['kind'] === 'prune-recorded'), false,
      'no pass is attempted on the removed depth');
    } finally {
      await env.mount.close();
    }
    const seal = await mounted({
      id: 's-1103-tiered-seal', window: 1_000_000, bar: 100_000, tiered: true,
      seed: (session) => {
        seedMiss(session, { turn: 1, step: 1, callId: 'g1', path: 'a.txt' });
        seedMiss(session, { turn: 1, step: 2, callId: 'g2', path: 'b.txt', endTurn: true });
        parkBilledRow(session, 2, 500_000);
      },
    });
    try {
      const before = seal.records.records.length;
      const step = await seal.mount.runStep(seal.session, { turn: 3, step: 1 });
      const atRest = step.atRest;
      assert.ok(atRest !== null, 'the at-rest pass returned a result');
      assert.equal(atRest.status, 'applied', 'the at-rest pass applied the seal');
      assert.equal(atRest.removedBytes ?? 0, 0, 'the seal removed no bytes');
      const line = seal.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the tiered ladder journals its bar reading');
      assert.equal(line['billedPromptTokens'], 500_000,
        'a seal-only apply keeps the host row');
      assert.equal(line['barReading'], 'host-billed-prompt');
      assert.equal(line['estimatedTokens'], 500_000,
        'the reading is the parked host row, not a local estimate');
    } finally {
      await seal.mount.close();
    }
  });

test('ISSUE-1172: a non-pass removal drop defers the host baseline instead of judging a local estimate',
  async () => {
    const env = await mounted({
      id: 's-1172-drop-baseline', window: 1_000_000, bar: 100_000, tiered: true,
      answer: '{"1":{"keepall":true}}',
      seed: (session) => {
        seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt' });
        seedRead(session, { turn: 2, callId: 'c2', target: 'a.txt' });
        parkBilledRow(session, 3, 500_000);
      },
    });
    try {
      env.entry.pruneTrigger.restore({
        lastFireUsage: 500_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: null,
        t1Count: 0,
        t2Count: 0,
        t1Failed45: false,
        t2Queued: false,
        rebuildBaseline: false,
      });
      env.entry.latchBaselineScale = 'host';
      env.entry.hostReadingSeen = true;

      const before = env.records.records.length;
      const step = await env.mount.runStep(env.session, { turn: 4, step: 1 });
      assert.ok(step.atRest !== null, 'the at-rest pass returned a result');
      assert.equal(step.atRest.status, 'applied',
        'the at-rest pass applied the reread removal');
      assert.ok((step.atRest.removedBytes ?? 0) > 0, 'the apply removed bytes');
      const dropLine = env.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(dropLine !== undefined, 'the drop boundary journals its bar reading');
      assert.equal(dropLine['billedPromptTokens'], null,
        'the pre-removal host row does not survive the drop');
      assert.equal(dropLine['barReading'], 'local-estimate');
      assert.equal(dropLine['crossed'], false, 'the drop boundary fires nothing');
      assert.equal(dropLine['tierReason'], 'baseline',
        'the local reading after the drop is the deferred baseline');
      assert.notEqual(dropLine['tierReason'], 'below-bar',
        'the drop must not set a below-bar excursion on the host scale');

      const beforeHost = env.records.records.length;
      env.session.append('turn/start', { turn: 5 });
      env.session.append('step/start', { turn: 5, step: 1 });
      env.mount.observe(env.session, env.session.append('assistant/message', {
        turn: 5, step: 1,
        message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'previous answer' }], id: 'asst-billed-5' },
        usage: { inputTokens: 500_000, outputTokens: 10 },
      }, { surfaceOp: 'append' }));
      await env.mount.runStep(env.session, { turn: 5, step: 1 });

      const after = env.records.records.slice(beforeHost);
      const hostLine = after.filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(hostLine !== undefined, 'the next boundary journals its bar reading');
      assert.equal(hostLine['billedPromptTokens'], 500_000,
        'the host row is the reading');
      assert.equal(hostLine['crossed'], false,
        'the same-depth host reading never fires');
      assert.equal(hostLine['tierReason'], 'baseline',
        'the first host reading re-bases the latch');
      assert.equal(hostLine['firstHostReading'], true,
        'the deferred baseline is the existing first-host path');
      assert.equal(after.some(record => record['kind'] === 'prune-recorded'), false,
        'no tier-1 pass runs on the same-depth reading');
      const state = env.entry.pruneTrigger.snapshot();
      assert.equal(state.lastFireUsage, 500_000,
        'the host baseline survives the drop and the re-base');
      assert.equal(env.entry.latchBaselineScale, 'host',
        'the baseline is back on the host scale');
    } finally {
      await env.mount.close();
    }
  });

test('ISSUE-1105: a manual forget that removed bytes drops the parked row before the same boundary reads the bar',
  async () => {
    for (const tiered of [false, true]) {
      const env = await mounted({
        id: `s-1105-forget-${tiered ? 'tiered' : 'single'}`,
        window: 1_000_000, bar: 100_000, tiered,
        seed: (session) => {
          seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt', readMeta: true });
          parkBilledRow(session, 2, 500_000);
        },
      });
      try {
        await scheduleForget(env, 'a.txt');
        const before = env.records.records.length;
        const step = await env.mount.runStep(env.session, { turn: 3, step: 1 });
        const forget = env.records.records.slice(before)
          .filter(record => record['kind'] === 'forget').at(-1);
        assert.ok(forget !== undefined, 'the boundary journals the forget');
        assert.equal(forget['status'], 'applied', 'the manual forget applied');
        assert.equal(step.atRest?.status, 'unchanged',
          'the at-rest pass found nothing else to apply');
        const line = env.records.records.slice(before)
          .filter(record => record['kind'] === 'prune-threshold').at(-1);
        assert.ok(line !== undefined, 'the boundary journals its bar reading');
        assert.equal(line['billedPromptTokens'], null,
          'the pre-removal billed row does not survive the forget apply');
        assert.equal(line['barReading'], 'local-estimate');
        assert.equal(line['crossed'], false, 'the removed depth does not fire a pass');
        assert.equal(env.records.records.slice(before)
          .some(record => record['kind'] === 'prune-recorded'), false,
        'no pass is attempted on the removed depth');
      } finally {
        await env.mount.close();
      }
    }
  });

test('ISSUE-1105: a forget that applied nothing keeps the parked row', async () => {
  const env = await mounted({
    id: 's-1105-forget-moved', window: 1_000_000, bar: 100_000,
    seed: (session) => {
      seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt', readMeta: true });
      parkBilledRow(session, 2, 500_000);
    },
  });
  try {
    await scheduleForget(env, 'a.txt');
    const target = env.session.log.find(event => event.type === 'tool/result');
    assert.ok(target !== undefined, 'the read result is on the seeded log');
    env.session.append('user/message', { content: [{ type: 'text', text: 'surface moved' }],
      source: { kind: 'user' }, role: 'user', id: 'user-moved' },
    { surfaceOp: { startSeq: target.seq, endSeq: target.seq } });
    const before = env.records.records.length;
    await env.mount.runStep(env.session, { turn: 3, step: 1 });
    const forget = env.records.records.slice(before)
      .filter(record => record['kind'] === 'forget').at(-1);
    assert.ok(forget !== undefined, 'the boundary journals the forget attempt');
    assert.notEqual(forget['status'], 'applied',
      'the forget whose unit moved away applied nothing');
    const line = env.records.records.slice(before)
      .filter(record => record['kind'] === 'prune-threshold').at(-1);
    assert.ok(line !== undefined, 'the boundary journals its bar reading');
    assert.equal(line['billedPromptTokens'], 500_000,
      'a forget that applied nothing keeps the host row');
    assert.equal(line['barReading'], 'host-billed-prompt');
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1106: a turn-end at-rest removal drops the parked row before the next step reads it',
  async () => {
    const removal = await mounted({
      id: 's-1106-turn-end-at-rest', window: 1_000_000, bar: 100_000,
      seed: (session) => {
        seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt' });
        seedRead(session, { turn: 2, callId: 'c2', target: 'a.txt' });
        parkBilledRow(session, 3, 500_000);
      },
    });
    try {
      const end = await removal.mount.runTurnEnd(removal.session, 3);
      assert.ok(end.atRest !== null, 'the turn-end at-rest pass returned a result');
      assert.equal(end.atRest.status, 'applied',
        'the turn-end pass applied the reread removal');
      assert.ok((end.atRest.removedBytes ?? 0) > 0, 'the apply removed bytes');
      assert.equal(removal.entry.billedPromptTokens, null,
        'the turn-end removal drops the parked row');
      const before = removal.records.records.length;
      const step = await removal.mount.runStep(removal.session, { turn: 4, step: 1 });
      assert.equal(step.atRest?.status, 'unchanged',
        'the next boundary finds nothing left to remove');
      const line = removal.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the next boundary journals its bar reading');
      assert.equal(line['billedPromptTokens'], null,
        'the pre-removal row does not reach the next boundary');
      assert.equal(line['barReading'], 'local-estimate');
      assert.equal(line['crossed'], false, 'the removed depth does not fire a pass');
      assert.equal(removal.records.records.slice(before)
        .some(record => record['kind'] === 'prune-recorded'), false,
      'no pass is attempted on the removed depth');
    } finally {
      await removal.mount.close();
    }
    const seal = await mounted({
      id: 's-1106-turn-end-seal', window: 1_000_000, bar: 100_000,
      seed: (session) => {
        seedMiss(session, { turn: 1, step: 1, callId: 'g1', path: 'a.txt' });
        seedMiss(session, { turn: 1, step: 2, callId: 'g2', path: 'b.txt', endTurn: true });
        parkBilledRow(session, 2, 500_000);
      },
    });
    try {
      const end = await seal.mount.runTurnEnd(seal.session, 2);
      assert.ok(end.atRest !== null, 'the turn-end at-rest pass returned a result');
      assert.equal(end.atRest.status, 'applied', 'the turn-end pass applied the seal');
      assert.equal(end.atRest.removedBytes ?? 0, 0, 'the seal removed no bytes');
      assert.equal(seal.entry.billedPromptTokens, 500_000,
        'a seal-only turn-end apply keeps the host row');
      const before = seal.records.records.length;
      await seal.mount.runStep(seal.session, { turn: 3, step: 1 });
      const line = seal.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the next boundary journals its bar reading');
      assert.equal(line['billedPromptTokens'], 500_000,
        'the parked host row survives a seal-only turn-end apply');
      assert.equal(line['barReading'], 'host-billed-prompt');
    } finally {
      await seal.mount.close();
    }
  });

test('ISSUE-1106: a manual forget applied at turn-end drops the parked row',
  async () => {
    const env = await mounted({
      id: 's-1106-turn-end-forget', window: 1_000_000, bar: 100_000,
      seed: (session) => {
        seedRead(session, { turn: 1, callId: 'c1', target: 'a.txt', readMeta: true });
        parkBilledRow(session, 2, 500_000);
      },
    });
    try {
      await scheduleForget(env, 'a.txt');
      const end = await env.mount.runTurnEnd(env.session, 2);
      const forget = env.records.records
        .filter(record => record['kind'] === 'forget').at(-1);
      assert.ok(forget !== undefined, 'the turn-end boundary journals the forget');
      assert.equal(forget['status'], 'applied', 'the manual forget applied');
      assert.equal(env.entry.billedPromptTokens, null,
        'the turn-end forget apply drops the parked row');
      assert.equal(end.atRest?.status, 'unchanged',
        'the at-rest pass found nothing left to remove');
      const before = env.records.records.length;
      await env.mount.runStep(env.session, { turn: 3, step: 1 });
      const line = env.records.records.slice(before)
        .filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the next boundary journals its bar reading');
      assert.equal(line['billedPromptTokens'], null,
        'the pre-removal row does not reach the next boundary');
      assert.equal(line['barReading'], 'local-estimate');
      assert.equal(line['crossed'], false, 'the removed depth does not fire a pass');
    } finally {
      await env.mount.close();
    }
  });

test('the native-compaction backstop: with the flag on a compaction re-arms the latch', async () => {
  const passCount = (records: { readonly kind: string }[]): number =>
    records.filter(record => record['kind'] === 'prune-recorded').length;
  for (const backstop of [true, false]) {
    const env = await mounted({ id: `s-compaction-${String(backstop)}`, window: 300,
      backstop, answer: '{"1":{"keepall":true}}' });
    try {
      await env.mount.runStep(env.session, { turn: 4, step: 1 });
      await env.mount.runStep(env.session, { turn: 4, step: 2 });
      assert.equal(passCount(env.records.records), 1,
        'the first crossing fired, the grown session did not re-fire');
      env.mount.observe(env.session, env.session.append('compaction/end', {
        turn: 4, summary: 'the host summarized the conversation' }));
      const line = env.records.records.find(record => record['kind'] === 'native-compaction');
      assert.ok(line !== undefined, 'the compaction is observed and journaled either way');
      assert.equal(line['rearmed'], backstop);
      await env.mount.runStep(env.session, { turn: 4, step: 3 });
      assert.equal(passCount(env.records.records), backstop ? 2 : 1,
        backstop
          ? 'the flag on: the next above-half observation fires again'
          : 'the flag off: the observation is ignored and the latch keeps its baseline');
    } finally {
      await env.mount.close();
    }
  }
});

test('the prune round persists across a remount on a durable root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-round-'));
  try {
    const first = await mounted({ id: 's-round', root, answer: '{"1":{"keepall":true}}',
      window: 1_000_000 });
    let firstRound: number;
    try {
      firstRound = first.entry.pruneRounds;
      assert.equal(firstRound, 0, 'a fresh session starts at round 0');
      await first.mount.runPrune(first.session);
      assert.equal(first.entry.pruneRounds, 1, 'the pass took round 1');
      await first.mount.runPrune(first.session);
      assert.equal(first.entry.pruneRounds, 2, 'and the next one round 2');
    } finally {
      await first.mount.close();
    }
    const second = await mounted({ id: 's-round', root, answer: '{"1":{"keepall":true}}',
      window: 1_000_000 });
    try {
      assert.equal(second.entry.pruneRounds, 2, 'the counter survives the remount');
      const resumed = second.records.records.find(record => record['kind'] === 'prune-round-resumed');
      assert.equal(resumed?.['round'], 2, 'the read-back is journaled');
      await second.mount.runPrune(second.session);
      assert.equal(second.entry.pruneRounds, 3, 'the resumed process continues the count');
      const pass = second.records.records.find(record => record['kind'] === 'prune-recorded');
      assert.equal(pass?.['round'], 3, 'the pass stamps the continued ordinal');
    } finally {
      await second.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a corrupt round file reads as 0 and never as garbage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-corrupt-'));
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = join(root, 'sessions', 's-corrupt');
    mkdirSync(dir, { recursive: true });
    const target = { databasePath: join(dir, 'ledger.sqlite'),
      blobRoot: join(dir, 'blobs') };
    const { readPruneRound } = await import('../src/prune-round-store.js');
    for (const junk of ['{not json', '{"round":"two"}', '{"round":-1}', '{"round":1.5}', 'null']) {
      writeFileSync(join(dir, PRUNE_ROUND_FILE), junk, 'utf8');
      assert.equal(readPruneRound(target), 0, `"${junk}" is not a round and must not be trusted`);
    }
    const { writePruneRound } = await import('../src/prune-round-store.js');
    const journaled: string[] = [];
    assert.equal(writePruneRound(target, 7, (kind) => { journaled.push(kind); }, 's-corrupt'),
      true);
    assert.equal(readPruneRound(target), 7);
    assert.deepEqual(journaled, [], 'a good write journals nothing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-336: the latch state rides the round file and fails open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-latch-store-'));
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = join(root, 'sessions', 's-latch-store');
    mkdirSync(dir, { recursive: true });
    const target = { databasePath: join(dir, 'ledger.sqlite'),
      blobRoot: join(dir, 'blobs') };
    const { readPruneTriggerState, writePruneRound } = await import('../src/prune-round-store.js');
    assert.equal(readPruneTriggerState(target), null, 'no file is no state');
    const state = { lastFireUsage: 214_000, belowSinceFire: false, baselinePending: true };
    assert.equal(writePruneRound(target, 3, () => {}, 's-latch-store', state), true);
    assert.deepEqual(readPruneTriggerState(target), state, 'the state reads back unchanged');
    writeFileSync(join(dir, PRUNE_ROUND_FILE), '{"round":3}\n', 'utf8');
    assert.equal(readPruneTriggerState(target), null, 'an old round-only file has no latch state');
    for (const junk of ['{not json',
      '{"round":1,"trigger":{"lastFireUsage":-5,"belowSinceFire":false,"baselinePending":true}}',
      '{"round":1,"trigger":{"lastFireUsage":null,"belowSinceFire":"no","baselinePending":true}}',
      '{"round":1,"trigger":7}']) {
      writeFileSync(join(dir, PRUNE_ROUND_FILE), junk, 'utf8');
      assert.equal(readPruneTriggerState(target), null, `"${junk}" must not be trusted`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a killed write never tears the round file: the old ordinal survives (ISSUE-347)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-kill-'));
  try {
    const dir = join(root, 'sessions', 's-kill');
    const target = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
    const { writePruneRound, readPruneRound, PRUNE_ROUND_FILE } = await import('../src/prune-round-store.js');
    const journaled: { kind: string; [field: string]: unknown }[] = [];
    const journal = (kind: string, fields: Record<string, unknown>): void => {
      journaled.push({ kind, ...fields });
    };
    assert.equal(writePruneRound(target, 5, journal, 's-kill'), true);
    assert.equal(readPruneRound(target), 5);
    const realWrite = fs.writeFileSync.bind(fs);
    t.mock.method(fs, 'writeFileSync', ((path: fs.PathLike) => {
      realWrite(path, '{"round":', 'utf8');
      throw new Error('kill mid-write');
    }) as typeof fs.writeFileSync);
    assert.equal(writePruneRound(target, 6, journal, 's-kill'), false,
      'the caller learns the round is not durable');
    assert.equal(readPruneRound(target), 5,
      'the old ordinal survives a killed write; it never silently restarts to 0');
    const failed = journaled.find(record => record['kind'] === 'prune-round-error');
    assert.ok(failed !== undefined, 'the failure is named, not swallowed');
    assert.equal(failed['round'], 6);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name !== PRUNE_ROUND_FILE), [],
      'a killed write leaves no torn temp beside the round file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-336: the post-pass latch baseline survives a remount on a durable root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-latch-'));
  try {
    const first = await mounted({ id: 's-latch', root, window: 1_000_000, bar: 100,
      answer: '{"1":{"keepall":true}}' });
    try {
      await first.mount.runStep(first.session, { turn: 4, step: 1 });
      const passes = first.records.records.filter(record => record['kind'] === 'prune-recorded');
      assert.equal(passes.length, 1, 'the first crossing fired one pass');
    } finally {
      await first.mount.close();
    }
    const second = await mounted({ id: 's-latch', root, window: 1_000_000, bar: 100,
      answer: '{"1":{"keepall":true}}' });
    try {
      const resumed = second.records.records
        .find(record => record['kind'] === 'prune-trigger-resumed');
      assert.ok(resumed !== undefined, 'the latch read-back is journaled');
      assert.equal(resumed['baselinePending'], true, 'the post-pass baseline is what resumed');
      await second.mount.runStep(second.session, { turn: 4, step: 1 });
      const afterFirst = second.records.records
        .filter(record => record['kind'] === 'prune-recorded');
      assert.equal(afterFirst.length, 0,
        'the first above-bar reading after the remount is the baseline, not a wasted re-ask');
      assert.equal(second.records.records
        .filter(record => record['kind'] === 'prune-threshold').at(-1)?.['crossed'], false);
      const seen = second.session.log.length;
      seedRead(second.session, { turn: 5, callId: 'c5', target: 'five.txt',
        body: 'growth bytes '.repeat(120) });
      for (const event of second.session.log.slice(seen)) {
        second.mount.observe(second.session, event);
      }
      await second.mount.runStep(second.session, { turn: 5, step: 1 });
      const afterGrowth = second.records.records
        .filter(record => record['kind'] === 'prune-recorded');
      assert.equal(afterGrowth.length, 1, 'one bar of growth past the rehydrated baseline fires');
    } finally {
      await second.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the round file is published by temp+rename, never written in place (ISSUE-347)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-atomic-'));
  try {
    const dir = join(root, 'sessions', 's-atomic');
    const target = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
    const { writePruneRound, readPruneRound, PRUNE_ROUND_FILE } = await import('../src/prune-round-store.js');
    const renames: { from: string; to: string }[] = [];
    const realRename = fs.renameSync.bind(fs);
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      renames.push({ from: String(from), to: String(to) });
      realRename(from, to);
    });
    assert.equal(writePruneRound(target, 9, () => {}, 's-atomic'), true);
    assert.equal(readPruneRound(target), 9);
    const final = join(dir, PRUNE_ROUND_FILE);
    assert.equal(renames.length, 1, 'exactly one atomic publish');
    assert.equal(renames[0]?.to, final, 'the rename targets the round file');
    assert.notEqual(renames[0]?.from, final, 'the source is a temp, not the round file itself');
    assert.match(renames[0]?.from ?? '', /\.tmp$/u, 'the temp name is distinguishable from the round file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-905: every round-file write runs under the ledger lock, and a held lock loses no fact',
  async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-lock-'));
  try {
    const id = 's-lock';
    const target = resolveSessionStorage(root, id);
    const ledger = await openLedger(target, { nowMs: () => 1 });
    await ledger.close();
    const journal: { kind: string; [field: string]: unknown }[] = [];
    const record = (kind: string, fields: Record<string, unknown>): void => {
      journal.push({ kind, ...fields });
    };
    assert.equal(writePruneRound(target, 1, record, id), true);
    assert.equal(writeTableAskFired(target, false, record, id), true);
    const roundFile = join(root, 'sessions', id, PRUNE_ROUND_FILE);
    const before = readFileSync(roundFile, 'utf8');
    const realExec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (String(sql) === 'BEGIN IMMEDIATE') {
        const error = new Error('SQLITE_BUSY: database is locked') as NodeJS.ErrnoException;
        error.code = 'SQLITE_BUSY';
        throw error;
      }
      return realExec.call(this, sql);
    });
    const writers: readonly { fact: string; kind: string; write: () => boolean }[] = [
      { fact: 'round', kind: 'prune-round-error', write: () => writePruneRound(target, 2, record, id) },
      { fact: 'tableAskFired', kind: 'prune-round-error',
        write: () => writeTableAskFired(target, true, record, id) },
      { fact: 'appends', kind: 'append-persist-error',
        write: () => writePendingAppends(target,
          [{ recordId: 'r1', bytesBase64: Buffer.from('owed').toString('base64') }], record, id) },
    ];
    for (const writer of writers) {
      assert.equal(writer.write(), false,
        `the ${writer.fact} write refuses while a peer holds the ledger lock`);
      const refusal = journal.filter(line => line.kind === writer.kind
        && line['refused'] === true).at(-1);
      assert.ok(refusal !== undefined, `the ${writer.fact} refusal is named`);
      assert.match(String(refusal['reason']), /backup's cross-process lock/u,
        `the ${writer.fact} refusal names the lock it could not take`);
    }
    t.mock.restoreAll();
    assert.equal(readFileSync(roundFile, 'utf8'), before,
      'no refused write published a document built from a stale read');
    assert.equal(writePruneRound(target, 2, record, id), true);
    assert.equal(writeTableAskFired(target, true, record, id), true);
    const doc = JSON.parse(readFileSync(roundFile, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['round'], 2, 'the round write lands');
    assert.equal(doc['tableAskFired'], true, 'the first-ask flag lands beside the round');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a warm watermark at the removal\'s node applies; one node deeper refuses', async () => {
  const atFence = await mounted({ id: 's-watermark-at', window: 1_000_000,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const items = atFence.entry.port.transcript();
    const at = items.findIndex(item => item.id === `dsh:${atFence.session.id}:result:c2`);
    assert.ok(at > 0, 'turn 2\'s read is a live node');
    atFence.entry.port.updateState({ cache: { kind: 'warm', watermarkNodeIndex: at } });
    const outcome = await atFence.mount.runPrune(atFence.session);
    assert.equal(outcome?.application?.removals.length, 1, 'the judged removal is unchanged');
    const applied = atFence.records.records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'applied',
      `the cut lands exactly at the fence: ${JSON.stringify(applied?.['issues'])}`);
    assert.equal(atFence.entry.port.transcript().some(item =>
      new TextDecoder().decode(item.bytes) === BODY('two.txt')), false,
    'the removal at the fence applied and moved the bytes');
  } finally {
    await atFence.mount.close();
  }

  const deeper = await mounted({ id: 's-watermark-deeper', window: 1_000_000,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const items = deeper.entry.port.transcript();
    const at = items.findIndex(item => item.id === `dsh:${deeper.session.id}:result:c2`);
    assert.ok(at > 0, 'the same node is live in the second fixture');
    deeper.entry.port.updateState({ cache: { kind: 'warm', watermarkNodeIndex: at + 1 } });
    const outcome = await deeper.mount.runPrune(deeper.session);
    assert.equal(outcome?.application?.removals.length, 1, 'the same removal is planned');
    const applied = deeper.records.records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'rejected', 'one node deeper the fence refuses');
    const issues = applied?.['issues'] as readonly { code?: string }[];
    assert.deepEqual(issues.map(issue => issue.code), ['cut-below-watermark'],
      'and speaks the fence\'s own code');
    const done = deeper.session.log.find(event => event.type === 'command/done');
    const doneData = done?.data as { kind?: string; text?: string } | undefined;
    assert.equal(doneData?.kind, 'error', 'a rejected apply does not settle success');
    assert.match(doneData?.text ?? '', /rejected/u, 'the text names the apply status');
    assert.match(doneData?.text ?? '', /cut-below-watermark/u, 'and the guard code');
    assert.equal(deeper.session.log.filter(event => event.surfaceOp !== undefined
      && event.surfaceOp !== 'append').length, 0, 'nothing moved on the host surface');
  } finally {
    await deeper.mount.close();
  }
});

test('ISSUE-824: a refused apply names its reason on the prune-apply line', async () => {
  const env = await mounted({ id: 's-prune-refused', window: 1_000_000,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    (env.entry.port as unknown as { failApply: 'not-applied' }).failApply = 'not-applied';
    await env.mount.runPrune(env.session);
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'unchanged', 'a refused apply reads unchanged');
    assert.equal(applied?.['reason'], 'host-error',
      `the line names why nothing was applied: ${JSON.stringify(applied)}`);
    assert.equal(env.entry.port.transcript().some(item =>
      new TextDecoder().decode(item.bytes) === BODY('two.txt')), true, 'the read stayed on the surface');
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1427: an unpriced rewrite names price-unavailable on the prune-apply line', async () => {
  const env = await mounted({ id: 's-prune-unpriced', window: 1_000_000, priceMeter: false,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const outcome = await env.mount.runPrune(env.session);
    assert.equal(outcome?.application?.removals.length, 1, 'the pass planned one removal');
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.ok(applied !== undefined,
      `the pass reached the apply leg: ${JSON.stringify(env.records.records.map(record => record['kind']))}`);
    assert.equal(applied?.['status'], 'unchanged', 'the refusal applied nothing');
    assert.equal(applied?.['reason'], 'price-unavailable',
      `the line names the refusal's code: ${JSON.stringify(applied)}`);
    assert.equal(applied?.['detail'],
      'The host session has no shadow-price meter, so a replacement cannot be priced',
      'and carries the refusal sentence');
    assert.equal('removedBytes' in (applied ?? {}), false, 'a refusal claims no removed bytes');
    assert.deepEqual(env.entry.port.refusal?.() ?? null, { code: 'price-unavailable',
      detail: 'The host session has no shadow-price meter, so a replacement cannot be priced' },
    'the port keeps the same code and sentence for the ledger and the next reader');
    const rows = [];
    for await (const row of env.entry.ledger.events('s-prune-unpriced')) rows.push(row);
    const abandoned = rows.filter(row => row.event.kind === 'abandoned');
    assert.equal(abandoned.length, 1, 'the ledger closed the refused intent once');
    const closed = abandoned[0]?.event;
    assert.equal(closed?.kind === 'abandoned' ? closed.code : null, 'price-unavailable',
      'the ledger row names the refusal code');
    assert.equal(closed?.kind === 'abandoned' ? closed.detail : null,
      'The host session has no shadow-price meter, so a replacement cannot be priced',
      'and the refusal sentence');

    assert.equal(env.entry.port.transcript().some(item =>
      new TextDecoder().decode(item.bytes) === BODY('two.txt')), true, 'the read stayed on the surface');
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-824: an unchanged line with nothing refused carries no reason field', async () => {
  const env = await mounted({ id: 's-prune-no-reason', window: 1_000_000, enforcement: 'record-only',
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    await env.mount.runPrune(env.session);
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'unchanged');
    assert.equal('reason' in (applied ?? {}), false, `no reason field: ${JSON.stringify(applied)}`);
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-619: a model switch does not refuse the pass; it asks and removes', async () => {
  const env = await mounted({ id: 's-prune-seed-stale', window: 1_000_000,
    answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
  try {
    env.session.setRoute({ provider: 'a6', model: 'gpt-6-astra' });
    const outcome = await env.mount.runPrune(env.session);
    assert.ok((env.llm?.calls.length ?? 0) >= 1, 'the pass asked');
    for (const call of env.llm?.calls ?? []) {
      assert.equal(call['model'], 'gpt-6-astra', 'every ask went to the live route');
      assert.equal(call['provider'], 'a6');
    }
    assert.equal(outcome?.refusedFor, null, 'nothing refused the request');
    assert.equal(outcome?.application?.removals.length, 1, 'the judged removal applied');
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-seed').length, 1,
      'the captured prefix still seeded the fork');
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'applied', JSON.stringify(applied?.['issues']));
  } finally {
    await env.mount.close();
  }
});

test('the pre-first-usage fallback estimate counts the captured system+tools prefix', async () => {
  const BIG_SYSTEM = 'S'.repeat(2000);
  const env = await mounted({ id: 's-trigger-prefix', window: 1_000, mainSystem: BIG_SYSTEM,
    answer: '{"1":{"keepall":true}}' });
  try {
    const prefixTokens = Math.ceil(canonicalManifestBytes({
      system: BIG_SYSTEM, tools: HOST_MAIN.tools }).byteLength / 4);
    const contentTokens = (await env.entry.port.snapshot()).nodes
      .reduce((sum, node) => sum + Math.ceil(node.bytes.length / 4), 0);
    assert.ok(contentTokens < 500,
      `the transcript-only reading (${String(contentTokens)}) is below the line`);
    assert.ok(prefixTokens > 0, 'the captured request has a prefix to count');
    assert.ok(contentTokens + prefixTokens >= 500,
      'the prefix carries the whole-request reading over the line');

    await env.mount.runStep(env.session, { turn: 4, step: 1 });

    const threshold = env.records.records.find(record => record['kind'] === 'prune-threshold');
    assert.ok(threshold !== undefined, 'the crossing is journaled');
    assert.equal(threshold['estimatedTokens'], contentTokens + prefixTokens,
      'the estimate is the whole request');
    assert.equal(threshold['contentTokens'], contentTokens,
      'the transcript share is reported on its own field');
    assert.equal(threshold['prefixTokens'], prefixTokens,
      'and the captured system+tools share is its own field');
    assert.equal(threshold['estimate'], 'content+prefix',
      'the line names the denominator it used');
    assert.equal(threshold['barReading'], 'local-estimate',
      'no usage row yet, so the bar took the fallback estimate');
    assert.equal(threshold['billedPromptTokens'], null,
      'and there is no host reading to report');
    assert.equal(threshold['threshold'], 500);
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded').length,
      1, 'the crossing scheduled exactly one pass');
  } finally {
    await env.mount.close();
  }

  const control = await mounted({ id: 's-trigger-no-prefix', window: 400, capture: false,
    answer: '{"1":{"keepall":true}}' });
  try {
    await control.mount.runStep(control.session, { turn: 4, step: 1 });
    const evaluated = control.records.records.filter(record => record['kind'] === 'prune-threshold');
    assert.equal(evaluated.length, 1, 'a below-the-line boundary still journals its evaluation');
    assert.equal(evaluated[0]?.['crossed'], false, 'and it is not a crossing');
    assert.equal(evaluated[0]?.['barReading'], 'local-estimate',
      'the fallback source is named even though nothing fired');
    assert.equal(control.records.records.some(record => record['kind'] === 'prune-recorded'),
      false, 'and schedules no pass');
  } finally {
    await control.mount.close();
  }
});

test('a command step still observes the latch, and one step runs one pass', async () => {
  const env = await mounted({ id: 's-command-observe', window: 300,
    answer: '{"1":{"keepall":true}}' });
  try {
    env.session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'user-prune' }, { surfaceOp: 'append' });
    env.mount.observe(env.session, env.session.log.at(-1)!);
    await env.mount.runStep(env.session, { turn: 4, step: 1 });
    const threshold = env.records.records.filter(record => record['kind'] === 'prune-threshold');
    assert.equal(threshold.length, 1, 'the command step observed the latch and crossed');
    assert.equal(threshold[0]?.['crossed'], true, 'and the answer was a fire');
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded').length,
      1, 'the command and the crossing share ONE pass, never two');
    await env.mount.runStep(env.session, { turn: 4, step: 2 });
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded').length,
      1, 'a consumed crossing never re-fires');
  } finally {
    await env.mount.close();
  }
});

test('a manual pass with no window runs: the ask leaves, the document applies, and the fallback is named',
  async () => {
    const env = await mounted({ id: 's-no-window-removal',
      answer: '{"2":{"forgetall":true,"summary":"an old read"}}' });
    try {
      assert.ok(env.llm !== undefined, 'the model seam exists, so a send was possible');
      const outcome = await env.mount.runPrune(env.session);
      assert.ok(outcome !== null, 'the pass ran with no window');
      assert.ok(env.llm.calls.length >= 1, 'the ask left the seam');
      assert.equal(env.records.records.some(record => record['kind'] === 'prune-off'), false,
        'nothing stood down for the missing window');
      const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
      assert.equal(applied?.['status'], 'applied', 'the document applied');
      assert.equal(applied?.['window'], null, 'the event carried the unknown window');
      const named = env.records.records.filter(record => record['kind'] === 'prune-window-fallback');
      assert.equal(named.length, 1, 'one row per session names the fallback');
      assert.equal(named[0]?.['t1BarTokens'], 100_000, 'the tier-1 bar');
      assert.equal(named[0]?.['escalationTokens'], 160_000, 'and the escalation line');
    } finally {
      await env.mount.close();
    }
  });

test('a pass whose answers remove nothing sends no engine event at all', async () => {
  const env = await mounted({ id: 's-no-removals', window: 1_000_000,
    answer: '{"1":{"keepall":true},"2":{"keepall":true},"3":{"keepall":true}}' });
  try {
    const outcome = await env.mount.runPrune(env.session);
    assert.equal(outcome?.application?.removals.length, 0, 'every answer kept');
    assert.equal(env.records.records.some(record => record['kind'] === 'prune-apply'), false,
      'an empty document is not sent to the engine');
    const skipped = env.records.records.find(record => record['kind'] === 'prune-apply-skipped');
    assert.equal(skipped?.['reason'], 'no-removals');
  } finally {
    await env.mount.close();
  }
});

test('a pass that never asked names no-application, not no-removals', async () => {
  const env = await mounted({ id: 's-no-application', window: 1_000_000 });
  try {
    const outcome = await env.mount.runPrune(env.session);
    assert.equal(outcome?.application, null, 'no model seam: no document');
    const skipped = env.records.records.find(record => record['kind'] === 'prune-apply-skipped');
    assert.equal(skipped?.['reason'], 'no-application',
      'the line separates an unasked pass from an all-keep pass');
  } finally {
    await env.mount.close();
  }
});


function seedArgumentsOnly(session: ReturnType<typeof fakeSession>): void {
  seedRead(session, { turn: 1, callId: 'c1', target: `${'p'.repeat(96)}.txt`,
    body: 'tiny\n' });
}

function seedArgumentsReceipt(session: ReturnType<typeof fakeSession>, params: {
  turn: number; callId: string; recallId: string; body: string;
}): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  const marker = argumentsMarkerFor(params.recallId);
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: 1 });
  session.append('system/message', { turn: params.turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(params.turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text(`read ${params.callId}`)],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` },
  { surfaceOp: 'append' });
  session.append('tool/call', { turn: params.turn, step: 1, callId: params.callId,
    name: 'read', arguments: marker });
  session.append('assistant/message', { turn: params.turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [text('reading'), { type: 'tool-call', id: params.callId, name: 'read',
      arguments: marker }],
    id: `asst-${params.callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: params.turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: params.callId }, toolCallId: params.callId,
    content: [text(params.body)], isError: false, id: `result-${params.callId}` } },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: params.turn, step: 1 });
  session.append('turn/end', { turn: params.turn });
}

test('a receipt marker in call arguments is not tabled by the next tier 1 fire', async () => {
  const recallId = `recall:sha256:${"d".repeat(64)}`;
  const root = mkdtempSync(join(tmpdir(), 'racoons-arguments-receipt-'));
  try {
    const env = await mounted({ id: 's-arguments-receipt', window: 1_000_000, root,
      askScope: 'expanded',
      fixture: session => {
        seedArgumentsReceipt(session, { turn: 1, callId: 'c_receipt', recallId, body: 'tiny\n' });
        seedRead(session, { turn: 2, callId: 'c_plain', target: 'plain.txt' });
      },
      answer: '{"1":{"keepall":true}}' });
    try {
      const outcome = await env.mount.runPrune(env.session);
      assert.ok(outcome !== null, 'the pass settled');
      assert.equal(outcome.plan.askRows.some(row => row.unit.kind === 'tool-call-arguments'),
        false, 'the receipt marker is not a row');
      assert.equal(outcome.plan.askRows.length, 1, 'only the ordinary read is tabled');
      assert.equal(JSON.stringify(env.session.log).includes(recallId), true,
        'the first recall id still stands in the request');
    } finally {
      await env.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a withheld-only pass applies nothing, receipts nothing and keeps the id durable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-withheld-only-'));
  try {
    const env = await mounted({ id: 's-withheld-only', window: 1_000_000, root,
      askScope: 'expanded', fixture: seedArgumentsOnly,
      answer: '{"1":{"forgetall":true,"summary":"unused arguments"}}' });
    try {
      const ledgerBefore: string[] = [];
      for await (const row of env.entry.ledger.events(env.entry.sessionId)) {
        ledgerBefore.push(row.event.kind);
      }
      const before = await env.entry.port.snapshot();
      assert.equal(before.scopeNodes?.length, 1,
        'the harvested tool-call arguments node is published beside the surface');

      const outcome = await env.mount.runPrune(env.session);
      assert.ok(outcome !== null, 'the pass settled');
      const argsUnit = outcome.plan.askRows[0]?.unit;
      assert.ok(argsUnit !== undefined, 'the arguments unit is the one row');
      assert.equal(outcome.plan.askRows.length, 1, 'the under-bar result is not a row');
      assert.equal(argsUnit.kind, 'tool-call-arguments', 'the row is the arguments unit');
      assert.equal(argsUnit.apply, 'withheld', 'and it is declared withheld');
      const row = outcome.plan.askRows[0]!;
      const target = `${'p'.repeat(96)}.txt`;
      assert.ok('anchors' in row.anchor, 'the scope row quotes its captured node');
      if ('anchors' in row.anchor) {
        assert.equal(row.anchor.kind, `read ${target} arguments`,
          'the label names the tool, its target and the arguments marker');
        assert.equal(row.anchor.anchors.length, 2,
          'the one-line body carries the two byte-share quotes');
      }
      const firstAsk = (env.llm?.calls[0]?.messages as readonly
        { content?: { text?: string }[] }[] | undefined)?.at(-1)?.content?.[0]?.text ?? '';
      assert.ok(firstAsk.includes(`read ${target} arguments`),
        'the asked table carries the label');
      assert.equal(firstAsk.includes('anchor unavailable'), false,
        'no scope row renders a missing-node refusal');
      assert.equal(outcome.application?.removals.length, 0,
        'a withheld verdict is never in removals');
      assert.deepEqual(outcome.application?.withheld, [{
        unitId: argsUnit.id, kind: 'tool-call-arguments',
        action: 'forgetall', answeredInRound: 1, keepWhole: false,
      }], 'the verdict is judged and recorded as withheld');
      assert.deepEqual(outcome.application?.kept, [argsUnit.id],
        'its bytes stay, so the unit is kept');
      assert.deepEqual(outcome.record.l2RemovalCount,
        { keeplines: 0, forgetall: 0, forgetlines: 0 },
        'the pass record counts no removal');
      assert.deepEqual(outcome.withheldCount,
        { 'tool-result': 0, 'tool-call-arguments': 1, 'assistant-reasoning': 0, 'checkpoint-card': 0 },
        'and counts the withheld verdict by kind');

      const withheldLines = env.records.records.filter(record =>
        record['kind'] === 'prune-withheld');
      assert.equal(withheldLines.length, 1, 'one line per withheld verdict');
      assert.deepEqual([withheldLines[0]?.['unitId'], withheldLines[0]?.['unitKind'],
        withheldLines[0]?.['action'], withheldLines[0]?.['round']],
      [argsUnit.id, 'tool-call-arguments', 'forgetall', 1],
      'the line names the unit, its kind, the action and the pass round');
      assert.equal(env.records.records.some(record => record['kind'] === 'prune-verdict'), false,
        'a withheld verdict is not a removal line');
      assert.equal(env.records.records.some(record => record['kind'] === 'prune-apply'), false,
        'nothing was handed to the engine');
      const skipped = env.records.records.find(record => record['kind'] === 'prune-apply-skipped');
      assert.equal(skipped?.['reason'], 'no-removals',
        'the pass with only withheld verdicts skips as no-removals');
      assert.equal(env.session.log.filter(event => event.surfaceOp !== undefined
        && event.surfaceOp !== 'append').length, 0, 'no replacement landed');
      const ledgerAfter: string[] = [];
      for await (const row of env.entry.ledger.events(env.entry.sessionId)) {
        ledgerAfter.push(row.event.kind);
      }
      assert.deepEqual(ledgerAfter, ledgerBefore, 'the ledger gained no row');
      assert.equal(JSON.stringify(outcome.application).includes('recall:sha256:'), false,
        'no recall id is claimed');
      assert.equal(env.records.records.some(record =>
        record['kind'] === 'prune-recorded'
        && JSON.stringify(record).includes('recall:sha256:')), false,
      'the record claims no recall id');

      const roundFile = join(root, 'sessions', env.entry.sessionId, PRUNE_ROUND_FILE);
      const stored = JSON.parse(readFileSync(roundFile, 'utf8')) as {
        withheldUnitIds?: readonly string[] };
      assert.deepEqual(stored.withheldUnitIds, [argsUnit.id],
        'the durable header names the withheld id');
      const callsAfterFirst = env.llm?.calls.length ?? 0;
      const second = await env.mount.runPrune(env.session);
      assert.ok(second !== null, 'the second crossing settled');
      assert.deepEqual(second.plan.alreadyWithheld, [argsUnit.id],
        'the judged id is named as already withheld');
      assert.equal(second.plan.askRows.length, 0, 'and is not re-asked');
      assert.equal(second.plan.askOnly.size, 1, 'it is still an ask-only unit');
      assert.equal(env.llm?.calls.length, callsAfterFirst,
        'no second table left the seam: there was nothing to ask');
      assert.equal(env.records.records.filter(record =>
        record['kind'] === 'prune-withheld').length, 1,
      'no second withheld line exists');
    } finally {
      await env.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a keep on a scope unit is withheld, settles it, and is never re-asked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-withheld-keep-'));
  try {
    const env = await mounted({ id: 's-withheld-keep', window: 1_000_000, root,
      askScope: 'expanded', fixture: seedArgumentsOnly,
      answer: '{"1":{"keeplines":[[1,1]],"summary":"None"}}' });
    try {
      const outcome = await env.mount.runPrune(env.session);
      assert.ok(outcome !== null, 'the pass settled');
      const argsUnit = outcome.plan.askRows[0]?.unit;
      assert.ok(argsUnit !== undefined, 'the arguments row exists');
      assert.deepEqual(outcome.application?.withheld, [{ unitId: argsUnit.id,
        kind: 'tool-call-arguments', action: 'keepall', answeredInRound: 1,
        keepWhole: true }],
      'the keep is a withheld verdict, never a refusal');
      assert.equal(outcome.application?.removals.length, 0, 'and removes nothing');
      assert.deepEqual(outcome.withheldCount,
        { 'tool-result': 0, 'tool-call-arguments': 1, 'assistant-reasoning': 0, 'checkpoint-card': 0 },
        'the record counts the keep under its kind');
      const stored = JSON.parse(readFileSync(join(root, 'sessions', env.entry.sessionId,
        PRUNE_ROUND_FILE), 'utf8')) as { withheldUnitIds?: readonly string[] };
      assert.deepEqual(stored.withheldUnitIds, [argsUnit.id],
        'the keep settles the id durably');
      const calls = env.llm?.calls.length ?? 0;
      const second = await env.mount.runPrune(env.session);
      assert.deepEqual(second?.plan.alreadyWithheld, [argsUnit.id],
        'the next crossing knows it was judged');
      assert.equal(second?.plan.askRows.length, 0, 'and does not re-ask it');
      assert.equal(env.llm?.calls.length, calls, 'no second send left the seam');
    } finally {
      await env.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1029: an in-memory mount remembers its withheld and kept verdicts', async () => {
  const env = await mounted({ id: 's-in-memory-verdicts', window: 1_000_000,
    askScope: 'expanded', fixture: seedArgumentsOnly,
    answer: '{"1":{"keeplines":[[1,1]],"summary":"None"}}' });
  try {
    const first = await env.mount.runPrune(env.session);
    assert.ok(first !== null, 'the first pass settled');
    const argsUnit = first.plan.askRows[0]?.unit;
    assert.ok(argsUnit !== undefined, 'the arguments row exists');
    assert.equal(env.entry.withheldUnitIds.has(argsUnit.id), true,
      'the in-memory set names the judged unit');
    assert.equal(env.entry.keptUnits.has(argsUnit.id), true,
      'the in-memory keep record carries the kept unit');
    const calls = env.llm?.calls.length ?? 0;
    const second = await env.mount.runPrune(env.session);
    assert.deepEqual(second?.plan.alreadyWithheld, [argsUnit.id],
      'the next pass names the unit as already judged');
    assert.equal(second?.plan.askRows.length, 0, 'and does not ask it again');
    assert.equal(env.llm?.calls.length, calls, 'no second table left the seam');
  } finally {
    await env.mount.close();
  }
});

test('a bulk partial keep is re-tabled next crossing under its shaped unit, never the original id',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'racoons-partial-retable-'));
    try {
      const env = await mounted({ id: 's-partial-retable', window: 1_000_000, root,
        seedTurnCount: 1,
        answer: ['{"1":{"keeplines":[[1,1]],"summary":"kept the first line"}}',
          '{"1":{"forgetall":true,"summary":"the rest"}}'] });
      try {
        const first = await env.mount.runPrune(env.session);
        assert.ok(first !== null, 'the first pass settled');
        const removal = first.application?.removals[0];
        assert.ok(removal?.origin === 'l2' && removal.action === 'keeplines',
          'the partial keep is one judged keeplines removal');
        const originalUnit = first.plan.units.find(unit => unit.id === removal.unitId);
        assert.ok(originalUnit !== undefined, 'the removal names a unit of the pass');
        const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
        assert.equal(applied?.['status'], 'applied', JSON.stringify(applied?.['issues']));
        env.mount.syncTranscript(env.entry, env.session);
        const items = env.entry.port.transcript();
        const shapedItem = items.find(item => item.id === originalUnit.nodeId);
        assert.ok(shapedItem !== undefined, 'the shaped body keeps the result id');
        const shapedText = new TextDecoder().decode(shapedItem.bytes);
        assert.notEqual(shapedItem.bytes.length, originalUnit.byteLength,
          'the shaped bytes differ from the pre-shape body');
        assert.ok(shapedText.includes('f1.txt line one is the first body line'),
          'the kept bytes took their place');
        assert.ok(shapedText.includes('[not retained]'),
          'and the receipt marker marks the dropped lines');

        const second = await env.mount.runPrune(env.session);
        assert.ok(second !== null, 'the next crossing settled');
        const shaped = second.plan.units.filter(unit => unit.kind === 'tool-result'
          && unit.id !== originalUnit.id);
        assert.equal(shaped.length, 1, 'the shaped body mints exactly one result unit');
        const shapedUnit = shaped[0]!;
        assert.notEqual(shapedUnit.id, originalUnit.id,
          'the shaped bytes are a new content identity');
        assert.equal(second.plan.askRows.some(row => row.unit.id === shapedUnit.id), true,
          'the shaped unit is re-tabled');
        assert.equal(second.plan.askRows.some(row => row.unit.id === originalUnit.id), false,
          'the original pre-shape id is not the one re-asked');
        assert.deepEqual(second.plan.alreadyWithheld, [],
          'no withheld id excluded the shaped unit');
        assert.equal(second.plan.askOnly.size, 0, 'no scope unit is involved');
      } finally {
        await env.mount.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1148: a pass that drops a kept unit drops its keep row from the durable record',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'racoons-keep-release-'));
    try {
      const env = await mounted({ id: 's-keep-release', window: 1_000_000, root,
        seedTurnCount: 1,
        answer: ['{"1":{"keeplines":[[1,3]],"summary":"None"}}',
          '{"1":{"keeplines":[[1,1]],"summary":"kept the first line"}}'] });
      try {
        const target = resolveSessionStorage(root, env.entry.sessionId);
        const first = await env.mount.runPrune(env.session);
        assert.ok(first !== null, 'the first pass settled');
        const unit = first.plan.askRows[0]?.unit;
        assert.ok(unit !== undefined, 'the read is the one asked row');
        assert.deepEqual(readKeptUnits(target),
          [{ unitId: unit.id, nodeId: unit.nodeId, kind: 'tool-result' }],
          'the whole keep mints its durable row');
        const second = await env.mount.runPrune(env.session);
        assert.ok(second !== null, 'the second pass settled');
        const removal = second.application?.removals[0];
        assert.equal(removal?.unitId, unit.id, 'the partial keep removes the kept unit');
        const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
        assert.equal(applied?.['status'], 'applied', JSON.stringify(applied?.['issues']));
        assert.equal(env.entry.keptUnits.has(unit.id), false, 'the in-memory keep is gone');
        assert.deepEqual(readKeptUnits(target), [],
          'the durable row goes with the unit the pass dropped');
        const keptNodeIds = new Set(readKeptUnits(target).map(row => row.nodeId));
        const { text } = foldTextOf(env.session, env.session.surfaceNodes, undefined,
          keptNodeIds);
        assert.equal(text.includes('[not retained]'), false,
          'the removal receipt is not carried as kept content');
      } finally {
        await env.mount.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('two removals on one result node report conflicting-operations', async () => {
  const env = await mounted({ id: 's-conflict', window: 1_000_000 });
  try {
    const snapshot = await env.entry.port.snapshot();
    const units = new UnitTracker({ sessionId: env.entry.sessionId, barBytes: 64 })
      .units(snapshot);
    const unit = units.find(candidate => candidate.kind === 'tool-result');
    assert.ok(unit !== undefined, 'the fixture has a result unit');
    const removal = { unitId: unit.id, origin: 'l2' as const, action: 'forgetall' as const,
      summary: 'twice', answeredInRound: 1 };
    const result = await env.entry.engine.process({ kind: 'prune', eventId: 'conflict-1',
      round: 1, window: 1_000_000, verdicts: {
        removals: [removal, removal], kept: [], refused: [], rejected: [],
      } });
    assert.equal(result.status, 'rejected', 'the pass is refused whole');
    const codes = result.validation?.ok === false
      ? result.validation.issues.map(issue => issue.code) : [];
    assert.ok(codes.includes('conflicting-operations'),
      `two removals on one node conflict (${JSON.stringify(codes)})`);
    assert.equal(env.session.log.filter(event => event.surfaceOp !== undefined
      && event.surfaceOp !== 'append').length, 0, 'nothing moved');
  } finally {
    await env.mount.close();
  }
});

test('ADR-0131: a row that keeps every line is named once, and the rest applies', async () => {
  const env = await mounted({ id: 's-row-named', window: 1_000_000,
    answer: '{"1":{"keeplines":[[1,3]],"summary":"None"},'
      + '"2":{"forgetall":true,"summary":"stale"},'
      + '"3":{"forgetall":true,"summary":"stale"}}' });
  try {
    const outcome = await env.mount.runPrune(env.session);
    assert.ok(outcome !== null, 'the pass settled');
    const first = outcome.plan.askRows[0];
    assert.ok(first !== undefined, 'the pass asked row 1');
    const keptUnitId = first.unit.id;
    assert.equal(outcome.application?.removals.length, 2, 'the two forgets are the document');

    assert.equal(outcome.application?.wholeKeeps?.[0]?.unitId, keptUnitId,
      'the merge names the whole keep');

    const kept = env.records.records.filter(record => record['kind'] === 'prune-verdict-kept');
    assert.equal(kept.length, 1, 'the keep is named once');
    assert.equal(kept[0]?.['unitId'], keptUnitId, 'the line names the unit');
    assert.equal(kept[0]?.['action'], 'keepall', 'and the answer the merge holds');
    assert.equal(kept[0]?.['round'], 1, 'and the pass round');
    const applied = env.records.records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'applied', 'the rest of the answer applies');
    assert.equal(applied?.['removals'], 2, 'two rows removed, the keep untouched');
    assert.equal(env.records.records.some(record => record['kind'] === 'prune-verdict-ignored'),
      false, 'a keep is never named as an ignored row');
  } finally {
    await env.mount.close();
  }
});

test('ADR-0131: a decision the pass applies nothing for is named as ignored', async () => {
  const written: { kind: RacoonsJournalKind; fields: Record<string, unknown> }[] = [];
  const stub = { process: async () => ({ status: 'unchanged' as const, intentId: null,
    validation: { ok: true as const, application: { replacements: [], appendRecords: [] },
      unapplied: [{ unitId: 'unit:sha256:row', action: 'forgetall', keepsWhole: false }] } }) };
  const result = await applyPrunePass({ sessionId: 's-row-ignored',
    engine: stub as unknown as Parameters<typeof applyPrunePass>[0]['engine'],
    application: { removals: [{ unitId: 'unit:sha256:row', origin: 'l2' as const,
      action: 'forgetall' as const, summary: 'stale', answeredInRound: 1 }],
    kept: [], refused: [], rejected: [] },
    round: 2, windowTokens: 1_000_000,
    journal: (kind, fields) => { written.push({ kind, fields }); } });
  assert.ok(result !== null, 'the leg reports the engine result');
  const ignored = written.filter(entry => entry.kind === 'prune-verdict-ignored');
  assert.equal(ignored.length, 1, 'the ignored row is named once');
  assert.equal(ignored[0]?.fields['unitId'], 'unit:sha256:row');
  assert.equal(ignored[0]?.fields['action'], 'forgetall');
  assert.equal(ignored[0]?.fields['reason'], 'no-removal', 'and why it was ignored');
  assert.equal(ignored[0]?.fields['round'], 2, 'the pass round rides the line');
});



test('a failed round write journals prune-round-error and loses only durability', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-prune-unwritable-'));
  try {
    const { writeFileSync } = await import('node:fs');
    const blocker = join(root, 'blocked');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const target = { databasePath: join(blocker, 'ledger.sqlite'),
      blobRoot: join(blocker, 'blobs') };
    const { writePruneRound, readPruneRound } = await import('../src/prune-round-store.js');
    const journaled: { kind: string; [field: string]: unknown }[] = [];
    assert.equal(writePruneRound(target, 4,
      (kind, fields) => { journaled.push({ kind, ...fields }); }, 's-unwritable'), false,
    'the caller learns the round is not durable');
    const failed = journaled.find(record => record['kind'] === 'prune-round-error');
    assert.ok(failed !== undefined, 'the failure is named, not swallowed');
    assert.equal(failed['round'], 4);
    assert.equal(typeof failed['message'], 'string');
    assert.equal(readPruneRound(target), 0, 'nothing was persisted');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});



test('an explicit prune bar fires at 60,000 on a 400,000 window, not at the half',
  () => {
    const trigger = new PruneWindowTrigger(400_000, 60_000);
    assert.equal(trigger.enabled, true);
    assert.equal(trigger.threshold, 60_000);
    assert.equal(trigger.observe(30_000), false, 'below the bar is an excursion only');
    assert.equal(trigger.observe(59_999), false, 'one token under the bar does not fire');
    assert.equal(trigger.observe(60_000), true, 'the explicit bar fires at 60,000');
  });

test('after a fire at the bar, the next fire needs one bar of growth', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  assert.equal(trigger.observe(60_000), true);
  assert.equal(trigger.observe(100_000), false, '40,000 of growth is under one bar');
  assert.equal(trigger.observe(119_999), false, 'one token under the re-arm delta');
  assert.equal(trigger.observe(120_000), true, 'one bar of growth re-fires');
});

test('after a pass, the next fire is one bar above the post-removal reading', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  assert.equal(trigger.observe(254_000), true, 'the pre-pass reading fires');
  trigger.notePassCompleted();
  assert.equal(trigger.observe(214_000), false,
    'the post-removal reading only becomes the baseline, even though it is above the bar');
  assert.equal(trigger.observe(273_999), false, 'one token under the corrected bar');
  assert.equal(trigger.observe(274_000), true,
    'one bar of NEW growth above what the pass left re-fires');
});

test('the pass baseline is not the pre-pass reading when nothing was removed', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  assert.equal(trigger.observe(200_000), true);
  trigger.notePassCompleted();
  assert.equal(trigger.observe(200_000), false, 'the unchanged reading is the new baseline');
  assert.equal(trigger.observe(259_999), false, 'one token short of one bar of growth');
  assert.equal(trigger.observe(260_000), true);
});

test('a compaction clears a pending pass baseline and keeps the immediate backstop', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  assert.equal(trigger.observe(254_000), true);
  trigger.notePassCompleted();
  trigger.noteNativeCompaction();
  assert.equal(trigger.observe(214_000), true,
    'the host rewrite re-arms a fresh latch; the next above-bar observation fires');
});

test('the automatic ask is skipped at or above 70% only while the host point is ahead', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  trigger.setHostPointTokens(360_000);
  assert.equal(trigger.skipThreshold, 280_000);
  assert.equal(trigger.observe(279_999), true, 'just under the line is a normal fire');
  assert.equal(trigger.observe(280_000), false, 'the stop line itself never fires');
  assert.equal(trigger.observe(319_999), false, 'nor does a deeper reading under the point');
  const behind = new PruneWindowTrigger(400_000, 60_000);
  behind.setHostPointTokens(250_000);
  assert.equal(behind.observe(290_000), true,
    'at or over the point the boundary takes the turn (ISSUE-1436)');
  assert.equal(new PruneWindowTrigger(400_000, 60_000).observe(290_000), true,
    'with no point named the line does not silence the trigger');
  assert.equal(new PruneWindowTrigger(200_000, 60_000).skipThreshold, 140_000,
    'the 200k window stops at 140,000');
  assert.equal(new PruneWindowTrigger(null, 60_000).skipThreshold, null,
    'no window means no stop guard');
});

test('no automatic ask after a pass whose post-removal reading is over 55% of the window', () => {
  const trigger = new PruneWindowTrigger(400_000, 20_000);
  assert.equal(trigger.observe(250_000), true, 'the pass before fires');
  trigger.notePassCompleted();
  assert.equal(trigger.observe(224_000), false, '224,000 is the baseline: over 220,000');
  assert.equal(trigger.observe(244_000), false, 'one bar of growth above it does not fire');
  trigger.noteNativeCompaction();
  assert.equal(trigger.observe(100_000), true, 'the host compaction ends the cycle');
});

test('a fractional 70% line is the first integer at or above it', () => {
  const under = new PruneWindowTrigger(333_333, 60_000);
  assert.equal(under.skipThreshold, 233_334,
    'the stop line is the ceiling, not the fractional 233,333.1');
  assert.equal(under.observe(233_333), true, 'one token under the line still fires');
  const at = new PruneWindowTrigger(333_333, 60_000);
  assert.equal(at.skipThreshold, 233_334);
  assert.equal(at.observe(233_334), true, 'with no point named the line takes the turn');
  const ahead = new PruneWindowTrigger(333_333, 60_000);
  ahead.setHostPointTokens(300_000);
  assert.equal(ahead.observe(233_334), false,
    'the line still stops the ask while the host point is ahead');
});

test('a skipped reading keeps the latch; compaction then re-arms a fresh trigger', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  assert.equal(trigger.observe(150_000), true, 'the first crossing fires');
  trigger.notePassCompleted();
  assert.equal(trigger.observe(310_000), false, 'the post-pass reading above 70% is skipped');
  assert.equal(trigger.observe(319_999), false, 'still skipped before the host compaction');
  trigger.noteNativeCompaction();
  assert.equal(trigger.observe(100_000), true,
    'after compaction the fresh latch fires on the first above-bar reading');
});

test('an observation below the bar lowers the baseline; the next fire is one bar above it (ADR-0121)', () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  assert.equal(trigger.observe(60_000), true);
  assert.equal(trigger.observe(59_999), false, 'the low reading fires nothing by itself');
  assert.equal(trigger.snapshot().lastFireUsage, 59_999, 'the low is the baseline');
  assert.equal(trigger.observe(119_998), false, 'one token under one bar above the low');
  assert.equal(trigger.observe(119_999), true, 'one bar above the low fires');
});

test('a bad prune bar is refused by name, in the trigger and in the config', () => {
  for (const bad of [0, -1, 1.5]) {
    assert.throws(() => new PruneWindowTrigger(400_000, bad), /pruneThresholdTokens/u,
      `the latch refuses ${String(bad)}`);
    assert.throws(() => resolvePluginConfig({ pruneThresholdTokens: bad }), /pruneThresholdTokens/u,
      `the config refuses ${String(bad)}`);
  }
});

test('ISSUE-1332: the mount refuses a malformed unknown-window count and keeps the shipped pair', () => {
  const shipped = resolvePluginConfig({});
  assert.equal(shipped.windowlessT1BarTokens, 100_000,
    'an absent tier-1 bar is the shipped 100,000');
  assert.equal(shipped.windowlessEscalationTokens, 160_000,
    'an absent fold line is the shipped 160,000');
  const declared = resolvePluginConfig({
    windowlessT1BarTokens: 42_000, windowlessEscalationTokens: 0,
  });
  assert.equal(declared.windowlessT1BarTokens, 42_000,
    'a declared bar reaches the trigger unchanged');
  assert.equal(declared.windowlessEscalationTokens, 0, 'zero is a legal fold line');
  const malformed: unknown[] = [-1, 1.5, 2 ** 53, Number.NaN,
    Number.POSITIVE_INFINITY, '100000'];
  for (const bad of [0, ...malformed]) {
    assert.throws(() => resolvePluginConfig({ windowlessT1BarTokens: bad as number }),
      /windowlessT1BarTokens must be a positive safe integer/u,
      `the mount refuses windowlessT1BarTokens ${String(bad)}`);
  }
  for (const bad of malformed) {
    assert.throws(() => resolvePluginConfig({ windowlessEscalationTokens: bad as number }),
      /windowlessEscalationTokens must be a non-negative safe integer/u,
      `the mount refuses windowlessEscalationTokens ${String(bad)}`);
  }
});

test('the window-only compatibility path still fires at half the window', () => {
  const windowOnly = new PruneWindowTrigger(400_000);
  assert.equal(windowOnly.enabled, true, 'a window alone still arms the latch');
  assert.equal(windowOnly.threshold, 200_000, 'the deprecated bar is the window half');
  assert.equal(windowOnly.observe(199_999), false);
  assert.equal(windowOnly.observe(200_000), true, 'half the window fires as before');
  const disabled = new PruneWindowTrigger(null);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.threshold, null);
  assert.equal(disabled.observe(1_000_000), false, 'nothing is armed without a bar');
  const barOnly = new PruneWindowTrigger(null, 60_000);
  assert.equal(barOnly.enabled, true, 'an explicit bar arms with no window at all');
  assert.equal(barOnly.threshold, 60_000);
  assert.equal(barOnly.observe(60_000), true);
});

test('ISSUE-894: a resumed latch never takes the local estimate as its baseline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-restart-baseline-'));
  try {
    const { mkdirSync } = await import('node:fs');
    const id = 's-restart-baseline';
    const dir = join(root, 'sessions', id);
    mkdirSync(dir, { recursive: true });
    const target = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
    const { writePruneRound } = await import('../src/prune-round-store.js');
    assert.equal(writePruneRound(target, 1, () => {}, id,
      { lastFireUsage: 21_000, belowSinceFire: false, baselinePending: true }), true,
    'the fixture writes the post-pass baseline a restart reads back');
    const env = await mounted({ id, root, window: 40_000, capture: false,
      answer: '{"1":{"keepall":true}}' });
    try {
      await env.mount.runStep(env.session, { turn: 4, step: 1 });
      const deferred = env.records.records.find(record =>
        record['kind'] === 'prune-threshold' && record['deferred'] === 'awaiting-host-reading');
      assert.ok(deferred !== undefined, 'the boundary names the local reading it declined');
      assert.equal(deferred['barReading'], 'local-estimate');
      assert.equal(deferred['billedPromptTokens'], null);
      assert.equal(deferred['crossed'], false, 'the local estimate fires nothing');
      const local = deferred['estimatedTokens'] as number;
      assert.ok(local < 21_000, `the local reading (${String(local)}) is below the saved baseline`);

      env.session.append('assistant/message', { turn: 4, step: 1,
        usage: { inputTokens: 21_000, outputTokens: 90, cacheReadTokens: 0 },
        message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'ok' }], id: 'asst-usage-4-1' } });
      env.mount.observe(env.session, env.session.log.at(-1)!);
      await env.mount.runStep(env.session, { turn: 4, step: 2 });

      const observed = env.records.records.filter(record => record['kind'] === 'prune-threshold');
      assert.equal(observed.filter(record => record['crossed'] === true).length, 0,
        'no pass fires after the restart without real growth');
      const host = observed.find(record => record['billedPromptTokens'] === 21_000);
      assert.ok(host !== undefined, 'the first host row is the process\'s first latch reading');
      assert.equal(host['crossed'], false, 'and the saved baseline step is not a crossing');
      assert.deepEqual(host['latch'], { lastFireUsage: 21_000, belowSinceFire: false,
        baselinePending: true }, 'the host row consumes the saved baseline step itself');
      assert.equal(env.records.records.some(record => record['kind'] === 'prune-recorded'), false,
        'no paid pass runs');
    } finally {
      await env.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-894: a local-scale baseline is judged by local readings, then re-based on the host',
  async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-restart-baseline-local-'));
  try {
    const { mkdirSync } = await import('node:fs');
    const id = 's-restart-baseline-local';
    const dir = join(root, 'sessions', id);
    mkdirSync(dir, { recursive: true });
    const target = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
    const { writePruneRound, withTriggerScale } = await import('../src/prune-round-store.js');
    assert.equal(writePruneRound(target, 1, () => {}, id,
      withTriggerScale({ lastFireUsage: 2_000, belowSinceFire: false, baselinePending: false },
        'local')), true);
    const env = await mounted({ id, root, window: 1_000_000, bar: 100, capture: false,
      answer: '{"1":{"keepall":true}}' });
    try {
      await env.mount.runStep(env.session, { turn: 4, step: 1 });
      const local = env.records.records.find(record => record['kind'] === 'prune-threshold');
      assert.ok(local !== undefined, 'the local reading is judged, not deferred');
      assert.equal(local['barReading'], 'local-estimate');
      assert.equal(local['crossed'], false, 'no growth, no fire');
      env.session.append('assistant/message', { turn: 4, step: 1,
        usage: { inputTokens: 3_600, outputTokens: 90, cacheReadTokens: 0 },
        message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'ok' }], id: 'asst-usage-4-2' } });
      env.mount.observe(env.session, env.session.log.at(-1)!);
      await env.mount.runStep(env.session, { turn: 4, step: 2 });
      const lines = env.records.records.filter(record => record['kind'] === 'prune-threshold');
      assert.equal(lines.filter(record => record['crossed'] === true).length, 0,
        'the first host row never reads as growth over a local baseline');
      const host = lines.find(record => record['billedPromptTokens'] === 3_600);
      assert.ok(host !== undefined, 'the host row was observed');
      assert.equal(host['firstHostReading'], true, 'and it re-based the latch');
      assert.equal(host['crossed'], false, 'without a fire');
      assert.equal(env.records.records.some(record => record['kind'] === 'prune-recorded'), false);
    } finally {
      await env.mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-947: a typed /cremate survives an unload and runs on the next step', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-restart-cremate-'));
  const id = 's-restart-cremate';
  const first = await mounted({ id, root, window: 1_000_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}' });
  try {
    first.session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'user-cremate' }, { surfaceOp: 'append' });
    first.mount.observe(first.session, first.session.log.at(-1)!);
    assert.equal(first.records.records.filter(record =>
      record['kind'] === 'prune-requested' && record['restored'] !== true).length, 1,
    'the typed request is observed');
    assert.equal(first.records.records.some(record => record['kind'] === 'prune-recorded'), false);
  } finally {
    await first.mount.close();
  }
  const { readTypedPruneRequest: readTyped } = await import('../src/mount-state.js');
  assert.notEqual(readTyped(resolveSessionStorage(root, id)), null,
    'the typed request is durable before the restart');
  let storedSeq: number | undefined;
  const second = await mounted({ id, root, window: 1_000_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}',
    seed: (session) => {
      seedFixture(session);
      storedSeq = session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
        source: { kind: 'user' }, role: 'user', id: 'user-cremate' }, { surfaceOp: 'append' }).seq;
    } });
  try {
    const restored = second.records.records.filter(record =>
      record['kind'] === 'prune-requested' && record['restored'] === true);
    assert.equal(restored.length, 1, 'the restarted mount replays the typed request');
    assert.equal(restored[0]?.['seq'], storedSeq,
      'and names the stored message it came from');
    await second.mount.runStep(second.session, { turn: 4, step: 1 });
    assert.equal(second.records.records.filter(record => record['kind'] === 'prune-recorded')
      .length, 1, 'the pass runs on the next step');
    const target = resolveSessionStorage(root, id);
    const { readTypedPruneRequest } = await import('../src/mount-state.js');
    assert.equal(readTypedPruneRequest(target), null, 'the durable request is cleared');
  } finally {
    await second.mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});


function askTextOf(options: DshLlmStreamOptions): string {
  const messages = options.messages as readonly Readonly<Record<string, unknown>>[];
  const last = messages[messages.length - 1];
  const content = Array.isArray(last?.['content'])
    ? last['content'] as readonly Readonly<Record<string, unknown>>[] : [];
  return content.map(block => typeof block['text'] === 'string' ? block['text'] : '').join('\n');
}

function askIndexList(text: string): readonly string[] {
  return [...text.matchAll(/(?:^|\n)(\d+)\. \[/gu)].map(match => match[1]!);
}

const MANUAL_LEGACY_TIERED = Object.freeze({
  enabled: true, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
});

async function manualEnv(params: {
  id: string;
  tiered: boolean | {
    enabled: boolean;
    keepReasoningTurns?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
  };
  window: number;
  bar: number;
  turns?: number;
  bodyChars?: number;
  answer?: string | readonly string[];
  llm?: FakeLlm;
  hostReading?: () => number;
}) {
  const session = fakeSession(params.id);
  const turns = params.turns ?? 12;
  const bodyChars = params.bodyChars ?? 12_000;
  for (let turn = 1; turn <= turns; turn += 1) {
    seedRead(session, { turn, callId: `c${String(turn)}`, target: `f${String(turn)}.txt`,
      body: `f${String(turn)} ${'x'.repeat(bodyChars)}` });
  }
  const records = collector();
  const mainWire = createMainWireCapture();
  mainWire.note({ sessionId: session.id, provider: 'a6', model: 'prune-model', ...HOST_MAIN });
  const llm = params.llm ?? fakeLlm(params.answer ?? '{"1":{"keepall":true}}');
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64,
      contextWindowTokens: params.window,
      pruneThresholdTokens: params.bar,
      pruneAskScope: 'results',
      tieredCompaction: params.tiered }),
    storage: resolveStorage(undefined),
    journal: records.sink, mainWire, llm, estimateMessage,
    ...(params.hostReading === undefined ? {} : {
      hostCompaction: async () => ({ found: true, reading: params.hostReading!(),
        thresholdTokens: params.window / 10, windowTokens: params.window, source: 'host' }),
    }),
  });
  const entry = await mount.sessionFor(session.id, session);
  for (const event of session.log) mount.observe(session, event);
  mount.syncTranscript(entry, session);
  return { session, mount, entry, records, llm };
}

const keepAllLlm: FakeLlm = {
  calls: [],
  stream(options) {
    this.calls.push(options);
    return (async function* emit() {
      yield { type: 'text-delta', index: 0,
        text: `{${askIndexList(askTextOf(options))
          .map(index => `"${index}":{"keepall":true}`).join(',')}}` };
      yield { type: 'finish', reason: 'stop' };
    })();
  },
};

test('ISSUE-1000 (a), ADR-0129 over ADR-0105: a manual pass over 45% arms tier 2 from its post-pass baseline, not the at-line reading', async () => {
  const env = await manualEnv({ id: 's-manual-queue', tiered: MANUAL_LEGACY_TIERED,
    window: 20_000, bar: 10_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}' });
  try {
    env.mount.requestPrune(env.session.id, 100);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded')
      .length, 1, 'the manual request ran one pass');
    assert.equal(env.entry.pruneTrigger.snapshot().baselinePending, true,
      'the pass leaves its post-pass reading owed');
    const readings = env.records.records.filter(record => record['kind'] === 'prune-threshold');
    assert.equal(readings.length, 1, 'the boundary journals one reading');
    const atLine = readings[0]!;
    assert.equal(atLine['tierReason'], 'stood-down', 'the tiered trigger stands down at the line');
    assert.equal(atLine['crossed'], false, 'the reading is not a tier-1 pass');
    assert.equal(atLine['t2Armed'], undefined, 'the row names no arm (ADR-0129 retired it)');
    assert.equal(atLine['t2Queued'], false, 'the at-line reading queued nothing');
    assert.ok((atLine['estimatedTokens'] as number) >= 14_000,
      'the reading is at or above the 20,000 window\'s 70% line');
    const passIndex = env.records.records.findIndex(record => record['kind'] === 'prune-recorded');
    assert.ok(env.records.records.indexOf(atLine) < passIndex,
      'the reading is journaled before the manual pass');
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false,
      'the queue is set by a baseline over the line, never by a reading');
    assert.equal(env.entry.pruneTrigger.tierState.t1Failed45, false,
      'the pass itself set no 45% miss; that decision waits for the next reading');
    assert.equal(env.entry.pruneTrigger.snapshot().baselineReason, 'post-t1',
      'the owed reading is the pass result itself');
    await env.mount.runStep(env.session, { turn: 14, step: 1 });
    assert.equal(env.entry.pruneTrigger.tierState.t1Failed45, true,
      'the post-pass baseline is still over 45%');
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, true,
      'a manual pass over 45% queues tier 2 like an automatic tier-1 pass');
    const baseline = env.records.records.filter(record => record['kind'] === 'prune-threshold').at(-1);
    assert.ok(baseline !== undefined, 'the reading is journaled');
    assert.equal(baseline['tierReason'], 'baseline', 'the post-pass reading is the baseline');
    assert.equal(baseline['t2Armed'], undefined,
      'the baseline arms through the 45% miss, not an at-line arm');
    assert.equal(baseline['t2Queued'], true, 'the journal says the queue is armed');
    assert.ok((baseline['estimatedTokens'] as number) >= 9_001,
      `the post-pass reading is ${String(baseline['estimatedTokens'])}`);
    assert.equal(env.entry.latchBaselineScale, 'local',
      'the consumed local baseline is tagged at its own scale (ISSUE-894)');
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1392, ADR-0129 over ADR-0105: an at-line tiered reading journals no arm and queues nothing', async () => {
  const env = await manualEnv({ id: 's-manual-at-line', tiered: MANUAL_LEGACY_TIERED,
    window: 20_000, bar: 10_000 });
  try {
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    const rows = env.records.records.filter(record => record['kind'] === 'prune-threshold');
    assert.equal(rows.length, 1, 'one boundary observes the line');
    const row = rows[0]!;
    assert.equal(row['t2Armed'], undefined, 'the row names no arm (ADR-0129 retired it)');
    assert.equal(row['tierReason'], 'stood-down');
    assert.equal(row['crossed'], false);
    assert.equal(row['t2Queued'], false, 'the reading queued nothing');
    assert.ok((row['estimatedTokens'] as number) >= 14_000,
      'the reading is at or above the 20,000 window\'s 70% line');
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded')
      .length, 0, 'a stand-down runs no pass');
    const state = env.entry.pruneTrigger.snapshot();
    assert.equal(state.t2Queued, false, 'the queue is untouched');
    assert.equal(state.lastFireUsage, null, 'a stand-down consumes no baseline');
    assert.equal(state.baselinePending, false, 'no pass left a baseline owed');
    assert.equal(state.t1Failed45, false, 'no pass set the 45% miss');
    await env.mount.runStep(env.session, { turn: 14, step: 1 });
    assert.equal(env.entry.pruneTrigger.snapshot().t2Queued, false,
      'a second standalone reading arms nothing');
    assert.ok(env.records.records.filter(record => record['kind'] === 'prune-threshold')
      .every(record => record['t2Armed'] === undefined && record['t2Queued'] === false),
      'no reading in this case names an arm');
    const after = env.entry.pruneTrigger.snapshot();
    assert.equal(after.lastFireUsage, null, 'neither reading consumed a baseline');
    assert.equal(after.baselinePending, false);
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1000 (b): a manual /cremate pass at or below 45% queues nothing', async () => {
  const forgetAll = `{${Array.from({ length: 12 }, (_, index) =>
    `"${String(index + 1)}":{"forgetall":true,"summary":"old"}`).join(',')}}`;
  const env = await manualEnv({ id: 's-manual-under', tiered: MANUAL_LEGACY_TIERED,
    window: 20_000, bar: 10_000, answer: forgetAll });
  try {
    env.mount.requestPrune(env.session.id, 100);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    await env.mount.runStep(env.session, { turn: 14, step: 1 });
    assert.equal(env.entry.pruneTrigger.tierState.t1Failed45, false);
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false,
      'a manual pass that reaches 45% queues nothing');
    const line = env.records.records.filter(record => record['kind'] === 'prune-threshold').at(-1);
    assert.ok(line !== undefined);
    assert.ok((line['estimatedTokens'] as number) <= 9_000,
      `the post-pass reading is ${String(line['estimatedTokens'])}`);
    assert.equal(line['t2Queued'], false);
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1000 (c): single-tier mode keeps the old manual baseline rule', async () => {
  const env = await manualEnv({ id: 's-manual-single', tiered: false,
    window: 20_000, bar: 10_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const outcome = await env.mount.runPrune(env.session);
    assert.ok(outcome !== null, 'the manual pass settled');
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    const line = env.records.records.filter(record => record['kind'] === 'prune-threshold').at(-1);
    assert.ok(line !== undefined, 'the single-tier latch evaluated the reading');
    assert.equal(line['crossed'], false, 'the post-pass reading is the baseline, not a fire');
    assert.equal((line['latch'] as Record<string, unknown> | null)?.['baselinePending'], true,
      'the old baseline marker is what ran');
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false);
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded')
      .length, 1, 'no automatic pass followed the manual one');
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1000 (d): a manual pass with the ladder switch off keeps the old rule', async () => {
  assert.equal(resolvePluginConfig({ tieredCompaction: { enabled: false } }).tieredCompaction,
    null);
  const env = await manualEnv({ id: 's-manual-off',
    tiered: { enabled: false }, window: 20_000, bar: 10_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}' });
  try {
    const outcome = await env.mount.runPrune(env.session);
    assert.ok(outcome !== null, 'the manual pass settled');
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    const line = env.records.records.filter(record => record['kind'] === 'prune-threshold').at(-1);
    assert.ok(line !== undefined);
    assert.equal(line['crossed'], false, 'the old baseline rule holds');
    assert.equal((line['latch'] as Record<string, unknown> | null)?.['baselinePending'], true);
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false);
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1000 (e): a manual pass that throws leaves the automatic baseline rule', async () => {
  const env = await manualEnv({ id: 's-manual-throw', tiered: MANUAL_LEGACY_TIERED,
    window: 20_000, bar: 10_000,
    answer: '{"1":{"keepall":true}}' });
  try {
    const port = env.entry.port as { transcript: () => unknown };
    const original = port.transcript;
    port.transcript = () => { throw new Error('manual pass threw'); };
    try {
      const outcome = await env.mount.runPrune(env.session);
      assert.equal(outcome, null, 'the throwing pass settled as a named failure');
    } finally {
      port.transcript = original;
    }
    assert.equal(env.records.records.some(record => record['kind'] === 'prune-error'), true,
      'the throw is journaled by name');
    assert.equal(env.entry.pruneTrigger.snapshot().baselinePending, true,
      'the next reading is still the baseline');
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false,
      'the throw itself queues nothing');
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, true,
      'the post-throw reading tests the 45% line');
    const line = env.records.records.filter(record => record['kind'] === 'prune-threshold').at(-1);
    assert.equal(line?.['t2Queued'], true);
  } finally {
    await env.mount.close();
  }
});

test('ISSUE-1000 (f): the host compaction point runs the hijack on the manual queue', async () => {
  let hostReading = 500;
  const env = await manualEnv({ id: 's-manual-hijack',
    tiered: { ...MANUAL_LEGACY_TIERED, keepReasoningTurns: 2 },
    window: 20_000, bar: 10_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}',
    llm: keepAllLlm, hostReading: () => hostReading });
  try {
    env.mount.requestPrune(env.session.id, 100);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    await env.mount.runStep(env.session, { turn: 14, step: 1 });
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, true, 'the manual pass armed the queue');
    assert.equal(env.records.records.filter(record => record['kind'] === 't2-folded').length, 0,
      'the queue waits for the host compaction point');

    hostReading = 2_500;
    await env.mount.runStep(env.session, { turn: 15, step: 1 });
    const forced = env.records.records.find(record => record['kind'] === 'tier-hijack-t1');
    assert.ok(forced !== undefined, 'the hijack runs the step pass when no boundary pass fired');
    const hijack = env.records.records.find(record => record['kind'] === 'tier-hijack');
    assert.ok(hijack !== undefined);
    assert.equal(hijack['forcedT1'], true, 'the hijack served its own forced pass');
    assert.equal(hijack['decision'], 'write-t2',
      'the dry fold reaches 45% and is written at the host compaction point');
    assert.equal(env.records.records.filter(record => record['kind'] === 't2-folded').length, 1);
    assert.equal(env.entry.pruneTrigger.tierState.t2Count, 1);
    assert.equal(env.entry.pruneTrigger.tierState.t2Queued, false, 'the hijack consumes the queue');
  } finally {
    await env.mount.close();
  }
});

test('ADR-0111: a manual /cremate pass is never replaced at a due host point', async () => {
  const env = await manualEnv({ id: 's-manual-not-hijacked',
    tiered: { ...MANUAL_LEGACY_TIERED, keepReasoningTurns: 2 },
    window: 20_000, bar: 10_000,
    answer: '{"1":{"forgetall":true,"summary":"an old read"}}',
    hostReading: () => 2_500 });
  try {
    env.mount.requestPrune(env.session.id, 100);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded')
      .length, 1, 'the manual pass ran');
    assert.equal(env.records.records.filter(record =>
      record['kind'] === 't2-folded' || record['kind'] === 't3-summarized').length, 0,
    'the manual pass wrote no tier-2 fold or tier-3 summary');
    assert.equal(env.records.records.filter(record => record['kind'] === 'tier-hijack').length, 0,
      'the manual step wrote no hijack row');
  } finally {
    await env.mount.close();
  }
});

test('ADR-0111: a typed /cremate keepall pass is not hijacked either', async () => {
  const env = await manualEnv({ id: 's-manual-not-hijacked-typed',
    tiered: { ...MANUAL_LEGACY_TIERED, keepReasoningTurns: 2 },
    window: 20_000, bar: 10_000,
    answer: '{"1":{"keepall":true}}', llm: keepAllLlm,
    hostReading: () => 2_500 });
  try {
    env.mount.requestPrune(env.session.id, 100);
    await env.mount.runStep(env.session, { turn: 13, step: 1 });
    assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded')
      .length, 1, 'the typed manual pass ran and kept the surface');
    assert.equal(env.records.records.filter(record =>
      record['kind'] === 't2-folded' || record['kind'] === 't3-summarized').length, 0,
    'a typed manual pass is never replaced by a fold or a summary');
    for (const row of env.records.records.filter(record => record['kind'] === 'tier-hijack')) {
      assert.ok(row['decision'] === 't1-sufficient' || row['decision'] === 'none',
        `the host point stood down (decision ${String(row['decision'])})`);
    }
  } finally {
    await env.mount.close();
  }
});

test('ADR-0104: a host compaction defers the rebuilt baseline to the first host-billed reading',
  async () => {
    const env = await mounted({ id: 's-adr0104-deferred-baseline', window: 200_000,
      bar: 100_000, tiered: true, backstop: true, answer: '{"1":{"keepall":true}}' });
    try {
      const bill = (turn: number, inputTokens: number): void => {
        env.session.append('turn/start', { turn });
        env.session.append('step/start', { turn, step: 1 });
        env.mount.observe(env.session, env.session.append('assistant/message', {
          turn, step: 1,
          message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
            content: [{ type: 'text', text: 'previous answer' }],
            id: `asst-billed-${String(turn)}` },
          usage: { inputTokens, outputTokens: 10 },
        }, { surfaceOp: 'append' }));
      };
      env.entry.pruneTrigger.restore({
        lastFireUsage: 90_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: null,
        t1Count: 1,
        t2Count: 0,
        t1Failed45: false,
        t2Queued: false,
        rebuildBaseline: false,
      });
      env.entry.latchBaselineScale = 'host';
      env.entry.hostReadingSeen = true;

      env.session.append('compaction/start', { turn: 21, compactionId: 'cmp-adr0104' });
      env.mount.observe(env.session,
        env.session.append('compaction/end', { turn: 21, compactionId: 'cmp-adr0104' }));
      assert.equal(env.entry.pruneTrigger.snapshot().lastFireUsage, null,
        'the pre-compaction baseline is gone');
      assert.equal(env.entry.pruneTrigger.snapshot().baselinePending, true,
        'the first post-compaction reading is deferred, not consumed as a baseline');
      assert.equal(env.entry.latchBaselineScale, 'host',
        'the deferred baseline waits for a host-scale reading');

      env.session.append('turn/start', { turn: 22 });
      env.session.append('user/message', { content: [{ type: 'text',
        text: 'local pressure '.repeat(100_000) }], source: { kind: 'user' }, role: 'user',
      id: 'user-local-pressure' }, { surfaceOp: 'append' });
      await env.mount.runStep(env.session, { turn: 22, step: 1 });
      const deferredRow = env.records.records.find(record =>
        record['kind'] === 'prune-threshold' && record['deferred'] !== undefined);
      assert.equal(deferredRow?.['deferred'], 'awaiting-host-reading');
      assert.equal(deferredRow?.['barReading'], 'local-estimate');
      assert.equal(deferredRow?.['crossed'], false,
        'the local estimate is never compared to the host bar');
      assert.equal(env.entry.pruneTrigger.snapshot().lastFireUsage, null,
        'the local estimate did not become the baseline');
      assert.equal(env.records.records.filter(record => record['kind'] === 'prune-recorded').length,
        0, 'no pass ran on the local estimate');

      bill(23, 120_000);
      const after = await env.mount.runStep(env.session, { turn: 23, step: 1 });
      const state = after.entry.pruneTrigger.snapshot();
      assert.equal(state.lastFireUsage, 120_000, 'the host reading is the new baseline');
      assert.equal(state.baselinePending, false);
      const firstHost = env.records.records.filter(record =>
        record['kind'] === 'prune-threshold' && record['estimatedTokens'] === 120_000);
      assert.equal(firstHost.length, 1, 'the re-base is journaled once');
      assert.equal(firstHost[0]?.['barReading'], 'host-billed-prompt');
      assert.equal(firstHost[0]?.['tierReason'], 'baseline',
        'the deferred baseline is consumed as a baseline step');
      assert.equal(firstHost[0]?.['crossed'], false,
        'a re-base is a baseline step, not a fire');
    } finally {
      await env.mount.close();
    }
  });

test('the event id is content-derived, so a repeated round is a different event', () => {
  const doc = (unitId: string): Parameters<typeof pruneEventId>[2] => ({
    removals: [{ unitId, origin: 'l2', action: 'forgetall', summary: 'old', answeredInRound: 1 }],
    kept: [], refused: [], rejected: [],
  });
  const first = pruneEventId('s', 1, doc('u-1'));
  assert.equal(pruneEventId('s', 1, doc('u-1')), first, 'identical content is one event');
  assert.notEqual(pruneEventId('s', 1, doc('u-2')), first,
    'the same round over a different document is a new event');
  assert.notEqual(pruneEventId('s', 2, doc('u-1')), first, 'and so is a new round');
  assert.match(first, /^dsh:s:prune:1:[0-9a-f]{64}$/u,
    'the session and round stay legible; the digest is the identity');
});

runSuite("test/prune-apply.test.ts");
