import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSuite, test } from './support/cases.mjs';
import {
  LedgerError, canonicalManifestBytes, sha256Sync, UnitTracker,
} from '@cremator/core';
import type { RecallRecord } from '@cremator/core';
import type { DshLlmService, DshMountContext, DshMountEvent, DshMountSession }
  from '../src/plugin.js';
import {
  CREMATOR_PLUGIN_INJECT, CREMATOR_PLUGIN_NAME, createRacoonsMount, createRacoonsPlugin,
  engineConfig, eventIdFor, publishAppend, registerPluginTools, resolvePluginConfig,
  resolveSessionStorage, resolveStorage, resultFactsFromMeta, singleLiveSession,
  surfaceTranscript, targetFromInput, toolResultItem, warnConfigSpellings,
} from '../src/plugin.js';
import type { Label, Row } from './rows.js';
import { runRows } from './rows.js';
import { createMainWireCapture } from '../src/main-wire.js';
import { decideForget } from '../src/forget-tool.js';
import { CREMATE_QUEUED_TEXT } from '../src/cremate-command.js';
import type { DshCommand } from '../src/cremate-command.js';
import { writeRebuildBegin } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import { RECALL_MISSING_LINE } from '../src/tools.js';
import { SessionPolicyStore } from '../src/session-policy.js';

const estimateMessage = (message: unknown): number => Math.ceil(JSON.stringify(message).length / 4);

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
  setRoute(provider: string, model: string): void;
}

function fakeSession(id = 'session-plugin-1', cwd?: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  let route: { readonly provider: string; readonly model: string } | undefined;
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session = {
    id,
    ...(cwd === undefined ? {} : { header: { cwd } }),
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    requestHeader: () => route === undefined ? undefined : { config: route },
    setRoute(provider: string, model: string) { route = { provider, model }; },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage(event: DshMountEvent): unknown {
      const data = event.data as Record<string, unknown>;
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
        if (start < 0 || end < 0) {
          throw new Error(`surface replace: seq out of surface (${String(op.startSeq)}..${String(op.endSeq)})`);
        }
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const sourceEventSeqs = options['sourceEventSeqs'];
      const event: DshMountEvent = Object.freeze({
        type,
        seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
        ...sourceEventSeqs === undefined ? {}
          : { sourceEventSeqs: Object.freeze([...(sourceEventSeqs as number[])]) },
      });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener: (session: FakeSession, event: DshMountEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

function step(session: FakeSession, params: {
  turn: number;
  step: number;
  toolCall?: { id: string; name: string; input: Record<string, unknown> };
  result?: { content: unknown[]; meta?: unknown; isError?: boolean };
  usage?: Record<string, unknown> | null;
  userText?: string;
  endTurn?: boolean;
}): void {
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: params.step });
  session.append('system/message', { turn: params.turn, step: params.step,
    message: { role: 'system', content: [{ type: 'text', text: 'sys' }],
      source: { kind: 'system-prompt' }, id: `sys-${String(params.turn)}-${String(params.step)}` } },
  { surfaceOp: 'append' });
  session.append('user/message', { content: [{ type: 'text',
    text: params.userText ?? `task ${String(params.turn)}` }],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` }, { surfaceOp: 'append' });
  if (params.toolCall !== undefined) {
    const call = params.toolCall;
    const callSeq = session.append('tool/call', { turn: params.turn, step: params.step,
      callId: call.id, name: call.name, arguments: JSON.stringify(call.input) }).seq;
    session.append('assistant/message', { turn: params.turn, step: params.step,
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'tool-call', id: call.id, name: call.name,
          arguments: JSON.stringify(call.input) }], id: `asst-${call.id}` } },
    { surfaceOp: 'append' });
    if (params.result !== undefined) {
      const result = params.result;
      session.append('tool/result', { turn: params.turn, step: params.step,
        message: { role: 'tool', source: { kind: 'tool', callId: call.id },
          toolCallId: call.id, content: result.content, isError: result.isError === true,
          id: `result-${call.id}` },
        ...result.meta === undefined ? {} : { meta: result.meta } },
      { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
    }
  }
  if (params.toolCall === undefined && params.usage !== undefined && params.usage !== null) {
    session.append('assistant/message', { turn: params.turn, step: params.step,
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: `answer ${String(params.turn)}` }],
        id: `asst-${String(params.turn)}-${String(params.step)}` },
      usage: params.usage }, { surfaceOp: 'append' });
  }
  if (params.toolCall === undefined && params.usage === null) {
    session.append('assistant/message', { turn: params.turn, step: params.step,
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: `answer ${String(params.turn)}` }],
        id: `asst-${String(params.turn)}-${String(params.step)}` } },
    { surfaceOp: 'append' });
  }
  session.append('step/end', { turn: params.turn, step: params.step });
  if (params.endTurn === true) {
    session.append('turn/end', { turn: params.turn, reason: { kind: 'completed' } });
  }
}

function oversizedBody(bytes: number, line = 'x'.repeat(63)): string {
  const lines: string[] = [];
  let size = 0;
  while (size < bytes) { lines.push(line); size += line.length + 1; }
  return lines.join('\n');
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-plugin-'));
}

function cleanup(dir: string, mount?: { sessions: Map<string, { ledger: { close(): Promise<void> } }> }): void {
  if (mount !== undefined) {
    for (const entry of mount.sessions.values()) void entry.ledger.close();
    mount.sessions.clear();
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

const journalLines: { kind: string; [field: string]: unknown }[] = [];
function journal(): { kind: string; [field: string]: unknown }[] { return journalLines; }

let floorSessionOrdinal = 0;
async function sessionFloor(config: Parameters<typeof resolvePluginConfig>[0],
  route: { provider: string; model: string } | undefined): Promise<number> {
  floorSessionOrdinal += 1;
  const session = fakeSession(`session-floor-${String(floorSessionOrdinal)}`);
  const journal: { kind: string; [field: string]: unknown }[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig(config), storage: resolveStorage(undefined),
    journal: (record) => { journal.push(record); },
    ...route === undefined ? {} : { judgeRoute: route },
  });
  try {
    const entry = await mount.sessionFor(session.id, session);
    const capabilities = journal.find((line) => line['kind'] === 'capabilities');
    assert.ok(capabilities !== undefined, 'the mount journals its capabilities line');
    assert.equal(typeof capabilities['floorBytes'], 'number',
      'the capabilities line states floorBytes');
    assert.equal(capabilities['floorBytes'], entry.floorBytes,
      'the stated floor is the floor the session resolved');
    return entry.floorBytes;
  } finally {
    await mount.close();
  }
}


const LIVE_ROW = { inputTokens: 605, outputTokens: 165, totalTokens: 8194, cacheReadTokens: 7424 };

async function mountedWithListener(options: {
  readonly session: FakeSession;
  readonly plugin: ReturnType<typeof createRacoonsPlugin>;
  readonly listeners: Map<string, (...args: never[]) => unknown>;
  readonly llm?: DshLlmService;
}): Promise<{
  preStep(payload: unknown): Promise<unknown>;
  dispose(): Promise<void>;
}> {
  const cleanups: (() => unknown)[] = [];
  await options.plugin.apply({
    logger: { warn: () => {} },
    on: (event, listener) => {
      options.listeners.set(event, listener);
      return () => options.listeners.delete(event);
    },
    effect: (register) => { const fn = register(); if (typeof fn === 'function') cleanups.push(fn); },
    ...(options.llm === undefined ? {} : { llm: options.llm }),
  } as DshMountContext, {});
  options.session.on((session, event) => {
    const listener = options.listeners.get('session/event');
    if (listener !== undefined) {
      (listener as (session: FakeSession, event: DshMountEvent) => void)(session, event);
    }
  });
  const preStep = options.listeners.get('agent/pre-step') as
    (payload: unknown, next: () => unknown) => Promise<unknown>;
  return {
    preStep: payload => preStep(payload, async () => ({ kind: 'enter', messages: [] })),
    dispose: async () => { for (const fn of cleanups) await fn(); },
  };
}

function windowLlm(answer: (provider: string, model: string) => number | Error): {
  readonly llm: DshLlmService;
  readonly calls: string[];
} {
  const calls: string[] = [];
  const llm = {
    async resolveModelInfo(provider: string, model: string) {
      calls.push(`${provider}/${model}`);
      const value = answer(provider, model);
      if (value instanceof Error) throw value;
      return { context: { contextWindow: value } };
    },
    async *stream() { throw new Error('no ask expected in a window test'); },
  } as unknown as DshLlmService;
  return { llm, calls };
}

async function until(done: () => boolean, turns = 200): Promise<boolean> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (done()) return true;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  return done();
}

function settleWithin(pending: Promise<unknown>, ms: number): Promise<'settled' | 'hung'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { resolve('hung'); }, ms);
    pending.then(
      () => { clearTimeout(timer); resolve('settled'); },
      () => { clearTimeout(timer); resolve('settled'); },
    );
  });
}

function boundary(session: FakeSession, turn: number): Record<string, unknown> {
  return { agent: { session }, messages: [], turn, step: 1,
    signal: new AbortController().signal };
}


const PUBLISH_ROWS: readonly {
  readonly name: string;
  readonly id: string;
  run(context: {
    readonly session: FakeSession;
    readonly mount: ReturnType<typeof createRacoonsMount>;
    readonly journal: { kind: string; [field: string]: unknown }[];
    readonly at: Label;
  }): Promise<void>;
}[] = [
  {
    name: 'sealed episode',
    id: 'session-seal',
    async run({ session, mount, journal, at }) {
      session.on((s, event) => { mount.observe(s, event); });
      const missMeta = { shape: 'matches', files: [], truncated: false, total: 0 };
      step(session, { turn: 1, step: 1,
        toolCall: { id: 'g1', name: 'grep', input: { pattern: 'NEEDLE', path: 'a.txt' } },
        result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta } });
      step(session, { turn: 1, step: 2,
        toolCall: { id: 'g2', name: 'grep', input: { pattern: 'NEEDLE', path: 'b.txt' } },
        result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta },
        endTurn: true });
      step(session, { turn: 2, step: 1 });
      const stepResult = await mount.runStep(session, { turn: 2, step: 1 });
      assert.equal(stepResult.atRest?.status, 'applied', at('the at-rest pass applied'));
      const request = stepResult.appendRequest;
      assert.ok(request !== null, at('the pass requested one publication'));
      assert.equal(request.application.mode, 'append', at('the publication is an append'));
      assert.equal(request.application.appendRecords.length, 1,
        at('one negative fact for the whole episode'));
      assert.equal(request.application.sealedEpisodeIds.length, 1,
        at('the episode is sealed once'));
      const text = new TextDecoder().decode(
        request.application.appendRecords[0]?.bytes ?? new Uint8Array());
      assert.match(text, /^\[search: NEEDLE\] not found in: /u,
        at('the fact states the pattern and the paths'));
      assert.equal(journal.some((line) => line['kind'] === 'publish'), true,
        at('the publication is journaled'));
      const config = resolvePluginConfig({});
      const appended = publishAppend(session, request, config);
      assert.equal(appended.length, 1, at('exactly one host append landed'));
      assert.equal(appended[0]?.surfaceOp, 'append', at('the fact was appended'));
      const again = await mount.runStep(session, { turn: 2, step: 2 });
      assert.equal(again.appendRequest, null, at('a sealed episode is never published twice'));
      const atRest = journal.find(line => line['kind'] === 'at-rest');
      assert.equal(atRest?.['reason'], 'step', at('the trigger cause keeps the name `reason`'));
      assert.equal('applyReason' in (atRest ?? {}), false, at('an applied pass carries no apply reason'));
    },
  },
  {
    name: 'at-rest line names a refused apply',
    id: 'session-at-rest-refused',
    async run({ session, mount, journal, at }) {
      step(session, { turn: 1, step: 1 });
      const quiet = await mount.runStep(session, { turn: 1, step: 1 });
      assert.equal(quiet.atRest?.status, 'unchanged', at('nothing is at rest yet'));
      const quietLine = journal.find(line => line['kind'] === 'at-rest');
      assert.equal(quietLine?.['status'], 'unchanged', at('the line keeps its status word'));
      assert.equal('applyReason' in (quietLine ?? {}), false,
        at('an unchanged pass with nothing to remove carries no apply reason'));

      const entry = await mount.sessionFor(session.id, session);
      (entry.port as unknown as { failApply: 'not-applied' }).failApply = 'not-applied';
      const missMeta = { shape: 'matches', files: [], truncated: false, total: 0 };
      step(session, { turn: 2, step: 1,
        toolCall: { id: 'g1', name: 'grep', input: { pattern: 'NEEDLE', path: 'a.txt' } },
        result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta } });
      step(session, { turn: 2, step: 2,
        toolCall: { id: 'g2', name: 'grep', input: { pattern: 'NEEDLE', path: 'b.txt' } },
        result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta },
        endTurn: true });
      step(session, { turn: 3, step: 1 });
      const refused = await mount.runStep(session, { turn: 3, step: 1 });
      assert.equal(refused.appendRequest, null, at('the refused apply published nothing'));
      const line = journal.filter(line2 => line2['kind'] === 'at-rest').at(-1);
      assert.equal(line?.['kind'], 'at-rest', at('the line keeps its kind'));
      assert.equal(line?.['status'], refused.atRest?.status, at('the line keeps the status word'));
      assert.equal(line?.['reason'], 'step', at('the trigger cause is still `reason`'));
      assert.equal(line?.['applyReason'], 'host-error', at('the word of the port rides the line'));
    },
  },
];


const DEFAULT_WINDOW = 200_000;

test('ADR-0139: a NEW pair whose ask never settles returns at once under the default window', { timeout: 15_000 }, async () => {
  const session = fakeSession('s-window-newpair');
  session.setRoute('p', 'm1');
  const calls: string[] = [];
  const { llm } = windowLlm(() => DEFAULT_WINDOW);
  (llm as unknown as { resolveModelInfo: unknown }).resolveModelInfo =
    (provider: string, model: string) => {
      calls.push(`${provider}/${model}`);
      return new Promise<never>(() => {});
    };
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({ session, plugin, listeners: new Map(), llm });
  try {
    const started = Date.now();
    await mounted.preStep(boundary(session, 1));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `the boundary returns at once: ${elapsed} ms`);
    const threshold = records.filter(line => line.kind === 'prune-threshold');
    assert.equal(threshold.length, 0, 'no bar row: the product stands aside');
    assert.ok(records.some(line => line.kind === 'tier-hijack-off'
      && line['reason'] === 'window-unknown'), 'the boundary names the unknown window');
    assert.equal(calls.length, 1, 'the ask was sent once');
    assert.equal(records.some(line => line.kind === 'window-lookup-timeout'), false,
      'no timeout row: the kind is gone');
    await mounted.preStep(boundary(session, 2));
    assert.equal(calls.length, 1, 'a pending ask is not sent again');
  } finally {
    await mounted.dispose();
  }
});

test('ADR-0139: an ask that settles after the first boundary is used by the next one', { timeout: 15_000 }, async () => {
  const session = fakeSession('s-window-late');
  session.setRoute('p', 'm');
  const settle: { release: (() => void) | null } = { release: null };
  const { llm } = windowLlm(() => DEFAULT_WINDOW);
  (llm as unknown as { resolveModelInfo: unknown }).resolveModelInfo =
    (provider: string, model: string) => new Promise((resolve) => {
      settle.release = () => resolve({ context: { contextWindow: 320_000 }, defaultMaxTokens: 8_000 });
    });
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({ session, plugin, listeners: new Map(), llm });
  try {
    await mounted.preStep(boundary(session, 1));
    assert.equal(records.some(line => line.kind === 'window-resolved'), false,
      'nothing is known on the first boundary');
    settle.release?.();
    await new Promise(resolve => setTimeout(resolve, 10));
    await mounted.preStep(boundary(session, 2));
    const resolved = records.filter(line => line.kind === 'window-resolved');
    assert.equal(resolved.filter(line => line['source'] === 'host-model-info').length, 1,
      'the answer is journaled once as the host answer');
    assert.equal(resolved.at(-1)?.['window'], 320_000, 'the known window is stored');
    const threshold = records.filter(line => line.kind === 'prune-threshold').at(-1);
    assert.equal(threshold?.['window'], 320_000, 'the next boundary uses the known window');
  } finally {
    await mounted.dispose();
  }
});

test('ADR-0139: an unchanged pair is asked once more on the next turn', { timeout: 15_000 }, async () => {
  const session = fakeSession('s-window-samepair');
  session.setRoute('p', 'm');
  const { llm, calls } = windowLlm(() => DEFAULT_WINDOW);
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({ session, plugin, listeners: new Map(), llm });
  try {
    await mounted.preStep(boundary(session, 1));
    const after = calls.length;
    const started = Date.now();
    await mounted.preStep(boundary(session, 2));
    assert.ok(Date.now() - started < 2_000, 'the boundary does not wait');
    assert.equal(calls.length, after + 1, 'the next turn asks the pair in force once');
    const threshold = records.filter(line => line.kind === 'prune-threshold').at(-1);
    assert.equal(threshold?.['window'], DEFAULT_WINDOW, 'the window in force is unchanged');
  } finally {
    await mounted.dispose();
  }
});

test('ADR-0139: a rejected ask is journaled once, the default stays, the next boundary asks again', { timeout: 15_000 }, async () => {
  const session = fakeSession('s-window-reject');
  session.setRoute('p', 'm');
  let calls = 0;
  const { llm } = windowLlm(() => DEFAULT_WINDOW);
  (llm as unknown as { resolveModelInfo: unknown }).resolveModelInfo =
    () => { calls += 1; return Promise.reject(new Error('the catalog went away')); };
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({ session, plugin, listeners: new Map(), llm });
  try {
    await mounted.preStep(boundary(session, 1));
    await Promise.resolve();
    const unresolved = records.filter(line => line.kind === 'window-unresolved');
    assert.equal(unresolved.length, 1, 'named once, by the mount');
    assert.equal(unresolved[0]?.['reason'], 'model-info-failed', 'and names the failure');
    assert.equal(records.some(line => line.kind === 'window-resolved'), false,
      'nothing is resolved, so no window is claimed');
    await mounted.preStep(boundary(session, 2));
    assert.equal(calls, 3, 'mount, the boundary, and the retry');
  } finally {
    await mounted.dispose();
  }
});


test('ADR-0071: the routed model window arms the latch when none is configured', async () => {
  const session = fakeSession('s-window-resolve');
  session.setRoute('p', 'm');
  const { llm, calls } = windowLlm(() => 200_000);
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({
    session, plugin, listeners: new Map(), llm,
  });
  try {
    await mounted.preStep(boundary(session, 1));
    const resolved = records.filter(line => line.kind === 'window-resolved'
      && line['source'] === 'host-model-info');
    assert.equal(resolved.length, 1, 'one line names the resolved window');
    assert.equal(resolved[0]?.['window'], 200_000);
    assert.equal(resolved[0]?.['source'], 'host-model-info');
    const threshold = records.filter(line => line.kind === 'prune-threshold');
    assert.equal(threshold.at(-1)?.['window'], 200_000,
      'the bar line names the window in force');
    assert.equal(threshold.at(-1)?.['windowSource'], 'host-model-info');

    const beforeNextTurn = calls.length;
    await mounted.preStep(boundary(session, 2));
    assert.equal(calls.length, beforeNextTurn + 1, 'an unchanged route asks once more this turn');
    assert.equal(records.some(line => line.kind === 'model-switch'), false,
      'an unchanged route is not a switch');
  } finally {
    await mounted.dispose();
  }
});

test('ADR-0071 / ADR-0104: a configured window is authoritative and the host is asked once for the completion default',
  async () => {
    const session = fakeSession('s-window-config');
    session.setRoute('p', 'm');
    const { llm, calls } = windowLlm(() => 1);
    const records: { kind: string; [field: string]: unknown }[] = [];
    const plugin = createRacoonsPlugin({
      config: { contextWindowTokens: 400_000, pruneThresholdTokens: 60_000 },
      journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
    });
    const mounted = await mountedWithListener({
      session, plugin, listeners: new Map(), llm,
    });
    try {
      await mounted.preStep(boundary(session, 1));
      assert.equal(calls.length, 1, 'one model-info lookup for the completion default');
      assert.equal(records.some(line => line.kind === 'window-resolved'), false,
        'no resolution line for a configured window');
      const threshold = records.filter(line => line.kind === 'prune-threshold');
      assert.equal(threshold.at(-1)?.['window'], 400_000);
      assert.equal(threshold.at(-1)?.['windowSource'], 'config');
    } finally {
      await mounted.dispose();
    }
  });

test('ADR-0104: a host abort releases the configured-window open instead of hanging on the model-info seam',
  { timeout: 5_000 }, async () => {
    const session = fakeSession('s-window-open-abort');
    session.setRoute('p', 'm');
    const seamSignals: (AbortSignal | undefined)[] = [];
    let lookups = 0;
    const llm = {
      resolveModelInfo(_provider: string, _model: string, signal?: AbortSignal) {
        lookups += 1;
        seamSignals.push(signal);
        if (lookups > 1) {
          return Promise.resolve({ context: { contextWindow: 400_000 }, defaultMaxTokens: 1 });
        }
        return new Promise<never>((_resolve, reject) => {
          if (signal === undefined) return;
          signal.addEventListener('abort', () => {
            reject(new Error('the model-info lookup was aborted'));
          }, { once: true });
        });
      },
      async *stream() { throw new Error('no ask expected in a window test'); },
    } as unknown as DshLlmService;
    const records: { kind: string; [field: string]: unknown }[] = [];
    const plugin = createRacoonsPlugin({
      config: { contextWindowTokens: 400_000, pruneThresholdTokens: 60_000 },
      journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
    });
    const mounted = await mountedWithListener({
      session, plugin, listeners: new Map(), llm,
    });
    let hung = false;
    try {
      const controller = new AbortController();
      const first = mounted.preStep({ agent: { session }, messages: [], turn: 1, step: 1,
        signal: controller.signal });
      assert.equal(await until(() => seamSignals.length > 0), true,
        'the open reaches the model-info seam');
      const seamSignal = seamSignals[0];
      controller.abort();
      const settled = await settleWithin(first, 250);
      hung = settled === 'hung';
      assert.equal(settled, 'settled',
        `the aborted boundary settles rather than hanging on the seam (seam signal: ${
          seamSignal === undefined ? 'undefined' : 'the host signal'})`);
      assert.equal(seamSignal, controller.signal,
        'the seam receives the host boundary signal, not undefined');
      assert.deepEqual(await first, { kind: 'enter', messages: [] },
        'the aborted open completes under the existing error handling and the step proceeds');
      const second = new AbortController();
      const next = await mounted.preStep({ agent: { session }, messages: [], turn: 2, step: 1,
        signal: second.signal });
      assert.deepEqual(next, { kind: 'enter', messages: [] },
        'the next boundary enters under the existing error handling');
      assert.equal(seamSignals.length, 2,
        'the aborted lookup cached no answer, so the next boundary asks once');
      assert.equal(seamSignals[1], second.signal,
        'the boundary lookup also carries its host signal');
      assert.equal(records.filter(line => line.kind === 'window-resolved').length, 0,
        'a configured window writes no resolution line');
    } finally {
      if (!hung) await mounted.dispose();
    }
  });

test('ADR-0071: an unresolved window writes one line per route and leaves the latch off',
  async () => {
    const session = fakeSession('s-window-unresolved');
    session.setRoute('p', 'm');
    const { llm } = windowLlm(() => new Error('no capacity'));
    const records: { kind: string; [field: string]: unknown }[] = [];
    const plugin = createRacoonsPlugin({
      config: { pruneThresholdTokens: 60_000 },
      journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
    });
    const mounted = await mountedWithListener({
      session, plugin, listeners: new Map(), llm,
    });
    try {
      await mounted.preStep(boundary(session, 1));
      await mounted.preStep(boundary(session, 2));
      const unresolved = records.filter(line => line.kind === 'window-unresolved');
      assert.equal(unresolved.length, 1, 'one line for the route, not one per boundary');
      assert.equal(unresolved[0]?.['reason'], 'model-info-failed');
      assert.equal(records.filter(line => line.kind === 'prune-threshold').length, 0,
        'no automatic observation runs without a window');
    } finally {
      await mounted.dispose();
    }
  });

test('ADR-0072: a route change re-arms and journals model-switch without a pass', async () => {
  const session = fakeSession('s-window-switch');
  session.setRoute('p', 'm1');
  const { llm, calls } = windowLlm((_provider, model) =>
    model === 'm1' ? 200_000 : 100_000);
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({
    session, plugin, listeners: new Map(), llm,
  });
  try {
    await mounted.preStep(boundary(session, 1));
    const afterFirstBoundary = calls.length;
    session.setRoute('p', 'm2');
    await mounted.preStep(boundary(session, 2));

    const switched = records.filter(line => line.kind === 'model-switch');
    assert.equal(switched.length, 1, 'one line for the changed route');
    assert.deepEqual(switched[0]?.['from'],
      { provider: 'p', model: 'm1', window: 200_000 });
    assert.deepEqual(switched[0]?.['to'],
      { provider: 'p', model: 'm2', window: null });
    assert.equal(switched[0]?.['windowSource'], 'unresolved');
    await new Promise(resolve => setTimeout(resolve, 10));
    await mounted.preStep(boundary(session, 3));
    const known = records.filter(line => line.kind === 'window-resolved').at(-1);
    assert.equal(known?.['window'], 100_000, 'the stored answer is the model\'s own window');
    const threshold = records.filter(line => line.kind === 'prune-threshold').at(-1);
    assert.equal(threshold?.['window'], 100_000, 'and the later boundary runs under it');
    assert.equal(records.filter(line => line.kind === 'window-resolved'
      && line['source'] === 'host-model-info').length, 2, 'each route resolves once');
    const rows = records.filter(line => line.kind === 'prune-threshold');
    assert.equal(rows.at(-1)?.['crossed'], false, 'the switch itself fires no pass');
    assert.equal(calls.length, afterFirstBoundary + 2, 'one lookup per route and one per turn');
  } finally {
    await mounted.dispose();
  }
});

test('ISSUE-1379: a valid policy value survives a model switch and an out-of-window bar resets alone',
  async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-policy-switch-'));
  const store = new SessionPolicyStore();
  const session = fakeSession('s-policy-switch');
  session.setRoute('p', 'm1');
  const kept = { t1TriggerRatio: 0.35, stopAutoTriggerNearCompaction: false,
    pruneThresholdTokens: 150_000 } as const;
  store.write(root, session.id, kept);
  const { llm } = windowLlm((_provider, model) =>
    model === 'm1' ? 400_000 : model === 'm2' ? 200_000 : 100_000);
  const plugin = createRacoonsPlugin({ config: { crematorStorageRoot: root } });
  const mounted = await mountedWithListener({ session, plugin, listeners: new Map(), llm });
  try {
    const settle = async (turn: number): Promise<void> => {
      await mounted.preStep(boundary(session, turn));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await mounted.preStep(boundary(session, turn + 1));
    };
    await settle(1);
    assert.deepEqual(store.read(root, session.id), kept,
      'the valid bar and share survive the load at 400,000');

    session.setRoute('p', 'm2');
    await settle(3);
    assert.deepEqual(store.read(root, session.id), kept,
      'the same valid bar survives a switch to the 200,000 window');

    session.setRoute('p', 'm3');
    await settle(5);
    assert.deepEqual(store.read(root, session.id),
      { t1TriggerRatio: 0.35, stopAutoTriggerNearCompaction: false },
      'only the 150,000 bar that no longer fits the 100,000 window reset');
  } finally {
    await mounted.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0072 / ADR-0104: a route change re-arms and re-resolves the default even when the window is configured',
  async () => {
  const session = fakeSession('s-window-config-switch');
  session.setRoute('p', 'm1');
  const { llm, calls } = windowLlm(() => 1);
  const records: { kind: string; [field: string]: unknown }[] = [];
  const plugin = createRacoonsPlugin({
    config: { contextWindowTokens: 400_000, pruneThresholdTokens: 60_000 },
    journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
  });
  const mounted = await mountedWithListener({
    session, plugin, listeners: new Map(), llm,
  });
  try {
    await mounted.preStep(boundary(session, 1));
    session.setRoute('p', 'm2');
    await mounted.preStep(boundary(session, 2));

    const switched = records.filter(line => line.kind === 'model-switch');
    assert.equal(switched.length, 1, 'the route change is named');
    assert.deepEqual(switched[0]?.['from'],
      { provider: 'p', model: 'm1', window: 400_000 });
    assert.deepEqual(switched[0]?.['to'],
      { provider: 'p', model: 'm2', window: 400_000 });
    assert.equal(switched[0]?.['windowSource'], 'config');
    assert.equal(calls.length, 2, 'one model-info lookup per route');
    assert.equal(records.some(line => line.kind === 'window-resolved'), false);
    const threshold = records.filter(line => line.kind === 'prune-threshold');
    assert.equal(threshold.at(-1)?.['windowSource'], 'config');
    assert.equal(threshold.at(-1)?.['crossed'], false,
      'the switch itself fires no pass');
  } finally {
    await mounted.dispose();
  }
});

test('ISSUE-1095: a routed model switch does not carry the old model\'s billed row into the new reading',
  async () => {
    const session = fakeSession('s-1095-switch-billed');
    session.setRoute('p', 'm1');
    const { llm } = windowLlm(() => 1_000_000);
    const records: { kind: string; [field: string]: unknown }[] = [];
    const plugin = createRacoonsPlugin({
      config: { pruneThresholdTokens: 500_000 },
      journal: record => { records.push(record as unknown as { kind: string; [field: string]: unknown }); },
    });
    const mounted = await mountedWithListener({
      session, plugin, listeners: new Map(), llm,
    });
    try {
      session.append('user/message', { content: [{ type: 'text', text: 'abcde' }],
        source: { kind: 'user' }, role: 'user', id: 'user-1' }, { surfaceOp: 'append' });
      await mounted.preStep(boundary(session, 1));
      session.append('assistant/message', { turn: 1, step: 1, message: {
        role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm1' },
        content: [], id: 'asst-billed-1' },
      usage: { inputTokens: 300_000, outputTokens: 10 } }, { surfaceOp: 'append' });

      session.setRoute('p', 'm2');
      const switchedAt = records.length;
      await mounted.preStep(boundary(session, 2));
      const switched = records.slice(switchedAt);
      assert.equal(switched.filter(line => line.kind === 'model-switch').length, 1,
        'the switch boundary names the route change');
      const line = switched.filter(line => line.kind === 'prune-threshold').at(-1);
      assert.ok(line !== undefined, 'the switch boundary journals its bar reading');
      assert.equal(line['billedPromptTokens'], null,
        'the old model\'s billed row does not survive the switch');
      assert.equal(line['barReading'], 'local-estimate');
      assert.equal(line['estimatedTokens'],
        Number(line['contentTokens']) + Number(line['prefixTokens']),
        'the reading is the new model\'s local cold baseline');
      assert.ok(Number(line['estimatedTokens']) < 300_000,
        'the reading is not the row the model just left');

      session.append('assistant/message', { turn: 2, step: 1, message: {
        role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm2' },
        content: [{ type: 'text', text: 'steady answer' }], id: 'asst-billed-2' },
      usage: { inputTokens: 300_000, outputTokens: 10 } }, { surfaceOp: 'append' });
      const steadyAt = records.length;
      await mounted.preStep(boundary(session, 3));
      const steady = records.slice(steadyAt).filter(line => line.kind === 'prune-threshold').at(-1);
      assert.ok(steady !== undefined, 'the steady boundary journals its bar reading');
      assert.equal(records.slice(steadyAt).some(line => line.kind === 'model-switch'), false,
        'the unchanged route is not a switch');
      assert.equal(steady['billedPromptTokens'], 300_000,
        'a boundary with no route change still reads the parked host row');
      assert.equal(steady['barReading'], 'host-billed-prompt');
      assert.equal(steady['estimatedTokens'], 300_000);
    } finally {
      await mounted.dispose();
    }
  });

test('a failed result is never queued, and a sealed episode publishes one fact', async () => {
  await runRows(PUBLISH_ROWS.map((scenario): Row => ({
    name: scenario.name,
    async run(at) {
      const dir = scratch();
      journalLines.length = 0;
      let mount: ReturnType<typeof createRacoonsMount> | undefined;
      try {
        const session = fakeSession(scenario.id);
        mount = createRacoonsMount({ config: resolvePluginConfig({}),
          storage: resolveStorage(undefined),
          journal: (record) => journalLines.push(record) });
        await scenario.run({ session, mount, journal: journalLines, at });
      } finally {
        await mount?.close();
        cleanup(dir);
      }
    },
  })));
});

test('a publishAppend that throws mid-list recovers its records on the next pass (ISSUE-342)', async () => {
  const dir = scratch();
  journalLines.length = 0;
  let mount: ReturnType<typeof createRacoonsMount> | undefined;
  try {
    const session = fakeSession('session-append-342');
    const created = createRacoonsMount({ config: resolvePluginConfig({}),
      storage: resolveStorage(undefined), journal: (record) => journalLines.push(record) });
    mount = created;
    session.on((s, event) => { created.observe(s, event); });
    const missMeta = { shape: 'matches', files: [], truncated: false, total: 0 };
    step(session, { turn: 1, step: 1,
      toolCall: { id: 'g1', name: 'grep', input: { pattern: 'NEEDLE1', path: 'a.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta } });
    step(session, { turn: 1, step: 2,
      toolCall: { id: 'g2', name: 'grep', input: { pattern: 'NEEDLE2', path: 'b.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta }, endTurn: true });
    step(session, { turn: 2, step: 1 });
    const stepResult = await created.runStep(session, { turn: 2, step: 1 });
    assert.equal(stepResult.atRest?.status, 'applied', 'the at-rest pass applied the seal');
    const request = stepResult.appendRequest;
    assert.ok(request !== null, 'the pass requested one publication');
    assert.equal(request.application.appendRecords.length, 2, 'two negative facts, one per episode');
    const factCount = (): number => {
      let count = 0;
      for (const seq of session.surface?.nodes ?? []) {
        const event = session.eventAt?.(seq);
        if (event?.type === 'user/message'
          && (event.data as { source?: { kind?: string } }).source?.kind === 'racoons/negation') count += 1;
      }
      return count;
    };
    const realAppend = session.append;
    let recordAppends = 0;
    let armed = true;
    session.append = (type: string, data: unknown, options: Record<string, unknown> = {}) => {
      const source = (data as { source?: { kind?: string } }).source;
      if (type === 'user/message' && source?.kind === 'racoons/negation') {
        recordAppends += 1;
        if (armed && recordAppends === 2) { armed = false; throw new Error('host append failed mid-list'); }
      }
      return realAppend(type, data, options);
    };
    assert.throws(() => publishAppend(session, request, resolvePluginConfig({})),
      /host append failed mid-list/u);
    session.append = realAppend;
    assert.equal(factCount(), 1, 'only the first record landed before the throw');
    await created.runStep(session, { turn: 2, step: 2 });
    assert.equal(factCount(), 2,
      'the next pass recovers the missing record; the applied claim is backed by the surface');
  } finally {
    await mount?.close();
    cleanup(dir);
  }
});

test('a committed append survives death before the flush and replays exactly once (ISSUE-374)', async () => {
  const root = scratch();
  journalLines.length = 0;
  let mount: ReturnType<typeof createRacoonsMount> | undefined;
  try {
    const session = fakeSession('session-append-374');
    const created = createRacoonsMount({ config: resolvePluginConfig({}),
      storage: resolveStorage({ root }), journal: (record) => journalLines.push(record) });
    mount = created;
    session.on((s, event) => { created.observe(s, event); });
    const missMeta = { shape: 'matches', files: [], truncated: false, total: 0 };
    step(session, { turn: 1, step: 1,
      toolCall: { id: 'g1', name: 'grep', input: { pattern: 'NEEDLE1', path: 'a.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta } });
    step(session, { turn: 1, step: 2,
      toolCall: { id: 'g2', name: 'grep', input: { pattern: 'NEEDLE2', path: 'b.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta }, endTurn: true });
    step(session, { turn: 2, step: 1 });
    const stepResult = await created.runStep(session, { turn: 2, step: 1 });
    assert.equal(stepResult.atRest?.status, 'applied', 'the at-rest pass applied the seal');
    const request = stepResult.appendRequest;
    assert.ok(request !== null, 'the pass requested one publication');
    assert.equal(request.application.appendRecords.length, 2, 'two negative facts, one per episode');
    const factCount = (): number => {
      let count = 0;
      for (const seq of session.surface?.nodes ?? []) {
        const event = session.eventAt?.(seq);
        if (event?.type === 'user/message'
          && (event.data as { source?: { kind?: string } }).source?.kind === 'racoons/negation') count += 1;
      }
      return count;
    };
    assert.equal(factCount(), 0, 'the host holds no record before the flush');
    const journal2: { kind: string; [field: string]: unknown }[] = [];
    const resumed = createRacoonsMount({ config: resolvePluginConfig({}),
      storage: resolveStorage({ root }), journal: (record) => journal2.push(record) });
    try {
      await resumed.runStep(session, { turn: 2, step: 2 });
      assert.equal(factCount(), 2,
        'recovery replays the committed-but-unflushed append on remount');
      await resumed.runStep(session, { turn: 2, step: 3 });
      assert.equal(factCount(), 2, 'the replay is idempotent — no duplicate host append');
    } finally {
      await resumed.close();
    }
  } finally {
    await mount?.close();
    cleanup(root);
  }
});

test('ISSUE-350: ending or releasing a session evicts its capture and call facts', async () => {
  const dir = scratch();
  journalLines.length = 0;
  const mainWire = createMainWireCapture();
  let mount: ReturnType<typeof createRacoonsMount> | undefined;
  try {
    const created = createRacoonsMount({ config: resolvePluginConfig({}),
      storage: resolveStorage(undefined), journal: (record) => journalLines.push(record),
      mainWire });
    mount = created;
    const open = async (id: string): Promise<FakeSession> => {
      const session = fakeSession(id);
      session.on((s, event) => { created.observe(s, event); });
      await created.sessionFor(id, session);
      created.observeWire({ sessionId: id, messages: [
        { role: 'user', content: [{ type: 'text', text: `main ${id}` }] }] });
      session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read',
        arguments: '{"path":"a"}' });
      return session;
    };
    const live = await open('session-350-live');
    const endedA = await open('session-350-ended-a');
    const endedB = await open('session-350-ended-b');
    for (const session of [live, endedA, endedB]) {
      assert.ok(mainWire.last(session.id) !== null, `capture held for ${session.id}`);
    }
    endedA.append('session/end', {});
    endedB.append('session/end', {});
    await created.endSession(endedA);
    await created.endSession(endedB);
    assert.equal(mainWire.last(endedA.id), null, 'the ended session leaves no capture');
    assert.equal(mainWire.last(endedB.id), null, 'the second ended session leaves no capture');
    assert.ok(mainWire.last(live.id) !== null, 'the live session keeps its capture');
    await created.close();
    mount = undefined;
    assert.equal(mainWire.last(live.id), null, 'a released entry leaves no capture');
  } finally {
    await mount?.close();
    cleanup(dir);
  }
});

test('G8: a reconciled usage reading reaches telemetry and the meter', async () => {
  const dir = scratch();
  journalLines.length = 0;
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const plugin = createRacoonsPlugin({ journal: (record) => journalLines.push(record),
    storage: { databasePath: ':memory:' }, config: { barBytes: 64 } });
  try {
    const session = fakeSession('session-usage');
    const mounted = await mountedWithListener({ session, plugin, listeners });
    step(session, { turn: 1, step: 1 });
    await mounted.preStep({ agent: { session }, messages: [], turn: 1, step: 1, signal: {} });
    assert.equal(journalLines.filter((line) => line['kind'] === 'usage-reconciled').length, 0,
      'no row yet: nothing to reconcile');
    step(session, { turn: 1, step: 2, usage: LIVE_ROW });
    const reconciled = journalLines.filter((line) => line['kind'] === 'usage-reconciled');
    assert.equal(reconciled.length, 1, 'one host row, one reconciled reading');
    assert.equal(reconciled[0]?.['inputTokens'], 605 + 7424, 'cached input is inside the prompt');
    assert.equal(reconciled[0]?.['outputTokens'], 165);
    assert.equal(reconciled[0]?.['cachedInputTokens'], 7424, 'the cache share stays readable');
    const estimated = Number(reconciled[0]?.['estimatedInputTokens']);
    assert.ok(Number.isSafeInteger(estimated) && estimated > 0,
      'the reading names the estimate it was measured against');
    const telemetry = journalLines
      .filter((line) => line['kind'] === 'telemetry')
      .map((line) => line['event'] as { kind?: string; reading?: { inputTokens?: number;
        cachedInputTokens?: number | null; estimateErrorTokens?: number } });
    const usageEvents = telemetry.filter((event) => event.kind === 'usage-reconciled');
    assert.equal(usageEvents.length, 1, 'one telemetry event per reconciled request');
    assert.equal(usageEvents[0]?.reading?.inputTokens, 8029);
    assert.equal(usageEvents[0]?.reading?.cachedInputTokens, 7424);
    assert.equal(usageEvents[0]?.reading?.estimateErrorTokens, 8029 - estimated);
    step(session, { turn: 1, step: 3,
      usage: { inputTokens: 240, outputTokens: 81, cacheReadTokens: 7296 } });
    assert.equal(journalLines.filter((line) => line['kind'] === 'usage-reconciled').length, 2);
    await mounted.dispose();
  } finally {
    cleanup(dir);
  }
});

test('ISSUE-909: a zero or non-finite host usage row is never a depth reading', async () => {
  const dir = scratch();
  journalLines.length = 0;
  let mount: ReturnType<typeof createRacoonsMount> | undefined;
  try {
    const session = fakeSession('session-usage-zero');
    const created = createRacoonsMount({ config: resolvePluginConfig({
      contextWindowTokens: 1_000_000, pruneThresholdTokens: 100_000 }),
    storage: resolveStorage(undefined), journal: (record) => journalLines.push(record) });
    mount = created;
    step(session, { turn: 1, step: 1 });
    await created.runStep(session, { turn: 1, step: 1 });
    const entry = await created.sessionFor(session.id, session);
    assert.equal(entry.billedPromptTokens, null, 'no row yet');

    const zero = session.append('assistant/message', { turn: 1, step: 1,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: 'ok' }], id: 'asst-zero' } });
    created.observe(session, zero);
    const zeroLine = journalLines.find(line => line['kind'] === 'usage-missing'
      && line['seq'] === zero.seq);
    assert.equal(zeroLine?.['reason'], 'zero-input-tokens', 'the zero row is named missing');
    assert.equal(entry.billedPromptTokens, null, 'and it never becomes the depth');

    await created.runStep(session, { turn: 1, step: 2 });
    const threshold = journalLines.filter(line => line['kind'] === 'prune-threshold').at(-1);
    assert.equal(threshold?.['billedPromptTokens'], null, 'no zero depth was recorded');
    assert.equal(threshold?.['barReading'], 'local-estimate');
    assert.ok(Number(threshold?.['estimatedTokens']) > 0, 'the local reading is a real number');
    assert.equal(threshold?.['crossed'], false, 'and nothing fires');

    const nan = session.append('assistant/message', { turn: 1, step: 2,
      usage: { inputTokens: Number.NaN, outputTokens: 1 },
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: 'ok' }], id: 'asst-nan' } });
    created.observe(session, nan);
    const nanLine = journalLines.find(line => line['kind'] === 'usage-missing'
      && line['seq'] === nan.seq);
    assert.equal(typeof nanLine?.['reason'], 'string', 'the non-finite row is named missing');
    assert.match(String(nanLine?.['reason']), /non-negative safe integers/u);
    assert.equal(entry.billedPromptTokens, null, 'a non-finite reading never lands');
  } finally {
    await mount?.close();
    cleanup(dir);
  }
});


function walkMonotone(items: readonly { id: string; turnOrdinal: number; stepOrdinal: number }[],
  at: (what: string) => string): void {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    assert.ok(previous !== undefined && current !== undefined,
      at(`item ${String(index)} has both neighbours`));
    assert.ok(current.turnOrdinal > previous.turnOrdinal
      || (current.turnOrdinal === previous.turnOrdinal
        && current.stepOrdinal >= previous.stepOrdinal),
    at(`the walked ordinal decreases at ${current.id}: ${String(previous.turnOrdinal)}:`
      + `${String(previous.stepOrdinal)} -> ${String(current.turnOrdinal)}:`
      + `${String(current.stepOrdinal)} (a replace must not renumber the surface)`));
  }
}

const ORDINAL_ROWS: readonly Row[] = [
  {
    name: 'ordinary append',
    run(at) {
      const session = fakeSession('session-append-ordinals');
      step(session, { turn: 1, step: 1,
        toolCall: { id: 'c1', name: 'read', input: { file_path: 'big.txt' } },
        result: { content: [{ type: 'text', text: 'body' }] } });
      step(session, { turn: 1, step: 2 });
      step(session, { turn: 1, step: 3, endTurn: true });
      const projected = surfaceTranscript(session, { sessionId: session.id });
      assert.deepEqual(projected.items.map((item) => [item.role, item.turnOrdinal,
        item.stepOrdinal]), [
        ['system', 1, 1], ['user', 1, 1], ['assistant', 1, 1], ['tool', 1, 1],
        ['system', 1, 2], ['user', 1, 2],
        ['system', 1, 3], ['user', 1, 3],
      ], at('an append keeps the ordinal it was written with'));
      assert.equal(projected.currentTurnOrdinal, 1, at('the current turn is 1'));
      assert.equal(projected.currentStepOrdinal, 3,
        at('dsh restarts step per turn; the walk does not'));
      assert.equal(projected.completedThroughTurnOrdinal, 1, at('turn/end completed turn 1'));
    },
  },
  {
    name: 'global numbering',
    run(at) {
      const session = fakeSession();
      step(session, { turn: 1, step: 1 });
      step(session, { turn: 1, step: 2, endTurn: true });
      step(session, { turn: 2, step: 1 });
      const synced = surfaceTranscript(session, { sessionId: session.id });
      assert.equal(synced.currentTurnOrdinal, 2, at('the walk reaches turn 2'));
      assert.equal(synced.currentStepOrdinal, 3, at('the step ordinal keeps counting'));
      assert.equal(synced.completedThroughTurnOrdinal, 1, at('only turn 1 completed'));
      const steps = synced.items.filter((item) => item.role === 'user')
        .map((item) => item.stepOrdinal);
      assert.deepEqual(steps, [1, 2, 3], at('the user turns are numbered 1, 2, 3'));
    },
  },
  {
    name: 'replace at a later seq',
    run(at) {
      const session = fakeSession('session-replaced-ordinal');
      for (let at = 1; at <= 4; at += 1) step(session, { turn: 1, step: at });
      step(session, { turn: 1, step: 5,
        toolCall: { id: 'c5', name: 'read', input: { file_path: 'big.txt' } },
        result: { content: [{ type: 'text', text: 'ORIGINAL BODY' }] } });
      session.append('user/message', { content: [{ type: 'text', text: 'an ask that stays put' }],
        source: { kind: 'user' }, role: 'user', id: 'ask-1' }, { surfaceOp: 'append' });
      for (let at = 6; at <= 28; at += 1) step(session, { turn: 1, step: at });
      const origin = session.log.find((event) => event.type === 'tool/result'
        && event.surfaceOp === 'append');
      assert.ok(origin !== undefined, at('the step-5 result is on the surface'));

      session.append('tool/result', { turn: 1, step: 5,
        message: { role: 'tool', source: { kind: 'tool', callId: 'c5' }, toolCallId: 'c5',
          content: [{ type: 'text', text: '[not retained] necromancy recall:sha256:0' }], isError: false,
          id: 'result-c5' } },
      { surfaceOp: { op: 'replace', startSeq: origin.seq, endSeq: origin.seq },
        sourceEventSeqs: [origin.seq] });

      const projected = surfaceTranscript(session, { sessionId: session.id });
      const result = projected.items.find((item) =>
        item.id === 'dsh:session-replaced-ordinal:result:c5');
      assert.ok(result !== undefined, at('the replaced result is on the surface'));
      assert.deepEqual([result.turnOrdinal, result.stepOrdinal], [1, 5],
        at('the replacement carries the ordinal of the position it occupies, '
          + 'not its arrival seq (1:28)'));
      walkMonotone(projected.items, at);

      const head = session.surface?.nodes?.[0];
      assert.ok(head !== undefined, at('the system head is on the surface'));
      session.append('system/message', { turn: 1, step: 28,
        message: { role: 'system', content: [{ type: 'text', text: 'sys v2' }],
          source: { kind: 'system-prompt' }, id: 'sys-normalized' } },
      { surfaceOp: { op: 'replace', startSeq: head, endSeq: head },
        sourceEventSeqs: [head] });
      const laterHead = session.log.find((event) => event.type === 'system/message'
        && event.surfaceOp === 'append' && event.seq > head);
      assert.ok(laterHead !== undefined, at('a later system head is on the surface'));
      session.append('system/message', { turn: 1, step: 28,
        message: { role: 'system', content: [],
          source: { kind: 'system-prompt' }, id: 'sys-emptied' } },
      { surfaceOp: { op: 'replace', startSeq: laterHead.seq, endSeq: laterHead.seq },
        sourceEventSeqs: [laterHead.seq] });
      const normalized = surfaceTranscript(session, { sessionId: session.id });
      assert.deepEqual([normalized.items[0]?.turnOrdinal, normalized.items[0]?.stepOrdinal],
        [1, 1], at('the rewritten head keeps position 0\'s ordinal, not its 1:28 stamp'));
      const emptied = normalized.items.find((item) => item.role === 'system'
        && item.bytes.length === 0);
      assert.ok(emptied !== undefined, at('the emptied system node is still projected'));
      assert.deepEqual([emptied.turnOrdinal, emptied.stepOrdinal], [1, 2],
        at('the emptied node keeps its position\'s ordinal, not its 1:28 stamp'));
      walkMonotone(normalized.items, at);
    },
  },
  {
    name: 'a replace over a block\'s copy',
    run(at) {
      const session = fakeSession('session-replaced-copy');
      step(session, { turn: 1, step: 1, endTurn: true });
      step(session, { turn: 2, step: 1, endTurn: true,
        toolCall: { id: 'c2', name: 'read', input: { file_path: 'big.ts' } },
        result: { content: [{ type: 'text', text: 'ORIGINAL BODY' }] } });
      session.append('user/message', { content: [{ type: 'text', text: 'thanks' }],
        source: { kind: 'user' }, role: 'user', id: 'user-2b' }, { surfaceOp: 'append' });
      const rowOf = (type: string, id: string): DshMountEvent => {
        const event = session.log.find((candidate) => candidate.type === type
          && JSON.stringify(candidate.data).includes(`"${id}"`));
        assert.ok(event !== undefined, at(`${type} ${id} is in the log`));
        return event;
      };
      const assistant = rowOf('assistant/message', 'asst-c2');
      const call = session.log.find((event) => event.type === 'tool/call');
      const origin = rowOf('tool/result', 'result-c2');
      const later = rowOf('user/message', 'user-2b');
      assert.ok(call !== undefined, at('the call row is in the log'));
      session.append('turn/start', { turn: 3 });
      session.append('step/start', { turn: 3, step: 76 });
      const stamp = { turn: 3, step: 76 };
      const messageOf = (event: DshMountEvent): Record<string, unknown> =>
        structuredClone((event.data as { message: Record<string, unknown> }).message);
      const receipt = session.append('user/message', { id: 'receipt-1', role: 'user',
        content: [{ type: 'text', text: '[not retained] big.ts' }],
        source: { kind: 'cremator-receipt' } },
      { surfaceOp: { op: 'replace', startSeq: assistant.seq, endSeq: later.seq } });
      const assistantCopy = session.append('assistant/message', { ...stamp, stream: [],
        message: { ...messageOf(assistant), id: 'asst-copy' } }, { surfaceOp: 'append' });
      const callCopy = session.append('tool/call', { ...stamp, callId: 'c2', name: 'read',
        arguments: '{"file_path":"big.ts"}' });
      const resultCopy = session.append('tool/result', { ...stamp,
        message: { ...messageOf(origin), id: 'result-copy' } },
      { surfaceOp: 'append', sourceEventSeqs: [callCopy.seq] });
      const userCopy = session.append('user/message',
        { ...(later.data as Record<string, unknown>), id: 'user-copy' }, { surfaceOp: 'append' });
      const origins = new Map([[assistantCopy.seq, assistant.seq], [callCopy.seq, call.seq ?? 0],
        [resultCopy.seq, origin.seq], [userCopy.seq, later.seq]]);
      const tailOf = (id: string): string => id.slice(id.lastIndexOf(':'));
      const ordinalsOf = (items: readonly { id: string; turnOrdinal: number; stepOrdinal: number }[]) =>
        items.map((item) => [tailOf(item.id), item.turnOrdinal, item.stepOrdinal]);
      const copied = surfaceTranscript(session, { sessionId: session.id, copyOriginBySeq: origins });
      const [s0, s1, s2, s3] = session.surface?.nodes ?? [];
      assert.deepEqual(copied.items.map((item) => [tailOf(item.id), item.turnOrdinal, item.stepOrdinal]), [
        [`:${String(s0)}`, 1, 1], [`:${String(s1)}`, 1, 1],
        [`:${String(s2)}`, 2, 2], [`:${String(s3)}`, 2, 2],
        [`:${String(receipt.seq)}`, 2, 2],
        [`:${String(assistant.seq)}`, 2, 2], [':c2', 2, 2], [`:${String(later.seq)}`, 2, 2],
      ], at('every copy reads as its origin, in order'));
      assert.deepEqual(copied.seqs, session.surface?.nodes, at('the walk follows the surface'));

      const rewrite = session.append('tool/result', { ...stamp,
        message: { ...messageOf(origin), content: [{ type: 'text',
          text: '[not retained] necromancy recall:sha256:0' }] } },
      { surfaceOp: { op: 'replace', startSeq: resultCopy.seq, endSeq: resultCopy.seq },
        sourceEventSeqs: [resultCopy.seq] });
      assert.equal(session.surface?.nodes?.[6], rewrite.seq, at('the rewrite took the copy\'s place'));

      const projected = surfaceTranscript(session, { sessionId: session.id, copyOriginBySeq: origins });
      const replaced = projected.items.find((item) => item.id === `dsh:session-replaced-copy:result:c2`);
      assert.ok(replaced !== undefined, at('the rewritten result is on the surface'));
      assert.deepEqual([replaced.turnOrdinal, replaced.stepOrdinal], [2, 2],
        at('the rewrite stands where the copy stood: the origin\'s ordinal, not the committing step\'s'));
      assert.equal(new TextDecoder().decode(replaced.bytes), '[not retained] necromancy recall:sha256:0',
        at('the rewrite carries the engine\'s receipt'));
      walkMonotone(projected.items, at);
      assert.deepEqual(ordinalsOf(projected.items), ordinalsOf(copied.items),
        at('the rewrite changed one node\'s bytes and no ordinal'));
    },
  },
  {
    name: 'compaction checkpoint inherits the shadowed span',
    run(at) {
      const session = fakeSession('session-compacted-ordinals');
      for (const turn of [1, 2, 3]) {
        step(session, { turn, step: 1, endTurn: true,
          toolCall: { id: 'c' + turn, name: 'read', input: { file_path: 'f' + turn + '.txt' } },
          result: { content: [{ type: 'text', text: 'body ' + turn }] } });
      }
      const start = session.log.find((event) => event.type === 'user/message');
      const end = session.log.find((event) => event.type === 'tool/result'
        && (event.data as { message?: { toolCallId?: string } }).message?.toolCallId === 'c2');
      assert.ok(start !== undefined && end !== undefined, at('the shadowed span exists'));
      session.append('compaction/start', { turn: 3, compactionId: 'cmp-1' });
      const summary = session.append('compaction/summary', { compactionId: 'cmp-1',
        summary: [{ type: 'text', text: 'summary of the shadowed span' }],
        shadowedRange: { start: start.seq, end: end.seq } });
      const checkpoint = session.append('user/message', { role: 'user',
        content: [{ type: 'text', text: 'checkpoint condensing the earlier span' }],
        source: { kind: 'compaction', compactionId: 'cmp-1' }, id: 'checkpoint-1' },
      { surfaceOp: { op: 'replace', startSeq: start.seq, endSeq: end.seq },
        sourceEventSeqs: [summary.seq] });
      session.append('compaction/end', { turn: 3, compactionId: 'cmp-1' });
      step(session, { turn: 4, step: 1,
        toolCall: { id: 'c4', name: 'read', input: { file_path: 'f4.txt' } },
        result: { content: [{ type: 'text', text: 'body 4' }] } });
      const projected = surfaceTranscript(session, { sessionId: session.id });
      const checkpointId = 'dsh:session-compacted-ordinals:message:' + String(checkpoint.seq);
      const stamped = projected.items.find((item) => item.id === checkpointId);
      assert.ok(stamped !== undefined, at('the checkpoint is on the compacted surface'));
      assert.deepEqual([stamped.turnOrdinal, stamped.stepOrdinal], [1, 1],
        at('the checkpoint inherits the shadowed span\'s first position, not its arrival seq'));
      const head = session.surface?.nodes?.[0];
      assert.ok(head !== undefined, at('the system head is on the surface'));
      session.append('system/message', { turn: 4, step: 1,
        message: { role: 'system', content: [{ type: 'text', text: 'sys v2' }],
          source: { kind: 'system-prompt' }, id: 'sys-normalized' } },
      { surfaceOp: { op: 'replace', startSeq: head, endSeq: head },
        sourceEventSeqs: [head] });
      const normalized = surfaceTranscript(session, { sessionId: session.id });
      assert.deepEqual([normalized.items[0]?.turnOrdinal, normalized.items[0]?.stepOrdinal],
        [1, 1], at('the normalized head keeps position 0\'s ordinal'));
      const restamped = normalized.items.find((item) => item.id === checkpointId);
      assert.ok(restamped !== undefined, at('the checkpoint survives the normalization'));
      assert.deepEqual([restamped.turnOrdinal, restamped.stepOrdinal], [1, 1],
        at('the checkpoint still carries the shadowed span\'s ordinal'));
      for (let index = 1; index < normalized.items.length; index += 1) {
        const previous = normalized.items[index - 1];
        const current = normalized.items[index];
        assert.ok(previous !== undefined && current !== undefined, at('both neighbours exist'));
        assert.ok(current.turnOrdinal > previous.turnOrdinal
          || (current.turnOrdinal === previous.turnOrdinal
            && current.stepOrdinal >= previous.stepOrdinal),
        at(`the walked ordinal decreases at ${current.id} (the report's adjacency-changed)`));
      }
    },
  },
];

test('the ordinal projection holds for an append, a global walk, a late replacement '
  + 'and a compacted transcript (ISSUE-064, ISSUE-608, ISSUE-883)', async () => {
  await runRows(ORDINAL_ROWS);
});

test('the tool result carries the call\'s declared argument payload (ISSUE-151)', () => {
  const session = fakeSession('session-call-echo');
  const input = { todos: [{ content: 'one', status: 'pending' }] };
  step(session, { turn: 1, step: 1,
    toolCall: { id: 'todo-1', name: 'TodoWrite', input },
    result: { content: [{ type: 'text', text: JSON.stringify({ todos: input.todos }) }] } });
  const projected = surfaceTranscript(session, { sessionId: session.id });
  const tool = projected.items.find((item) => item.role === 'tool');
  assert.ok(tool !== undefined, 'the tool item was projected');
  assert.equal(tool.callArguments, JSON.stringify(input),
    'the request payload is carried verbatim, not re-rendered');
  assert.deepEqual(tool.input, input, 'the parsed evidence input is unchanged');
});


const REASONING_ROWS: readonly {
  name: string;
  content: readonly Record<string, unknown>[];
  blocks: readonly Record<string, unknown>[] | null;
  expect: { text: string; blockOrdinals: readonly number[] } | null;
}[] = [
  { name: 'two signed reasoning parts',
    content: [{ type: 'reasoning', text: 'first thought' },
      { type: 'text', text: 'the answer' },
      { type: 'reasoning', text: 'second thought' }],
    blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' },
      { type: 'text' },
      { type: 'reasoning', thinkingSignature: 'reasoning_content' }],
    expect: { text: 'first thought\nsecond thought', blockOrdinals: [0, 2] } },
  { name: 'one part with no signature',
    content: [{ type: 'reasoning', text: 'first thought' },
      { type: 'text', text: 'the answer' },
      { type: 'reasoning', text: 'second thought' }],
    blocks: [{ type: 'reasoning' }, { type: 'text' },
      { type: 'reasoning', thinkingSignature: 'reasoning_content' }],
    expect: null },
  { name: 'parts from different wire fields',
    content: [{ type: 'reasoning', text: 'first thought' },
      { type: 'text', text: 'the answer' },
      { type: 'reasoning', text: 'second thought' }],
    blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning' }, { type: 'text' },
      { type: 'reasoning', thinkingSignature: 'reasoning_text' }],
    expect: null },
  { name: 'an unaligned replay state',
    content: [{ type: 'reasoning', text: 'first thought' },
      { type: 'text', text: 'the answer' },
      { type: 'reasoning', text: 'second thought' }],
    blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' },
      { type: 'text' }],
    expect: null },
  { name: 'a blank reasoning part only',
    content: [{ type: 'reasoning', text: '   ' }],
    blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }],
    expect: null },
  { name: 'no replay state at all',
    content: [{ type: 'reasoning', text: 'first thought' }],
    blocks: null,
    expect: null },
];

function appendReasoningMessage(session: FakeSession, params: {
  turn: number;
  step: number;
  content: readonly Record<string, unknown>[];
  blocks: readonly Record<string, unknown>[] | null;
}): number {
  const source: Record<string, unknown> = { kind: 'model', provider: 'p', model: 'm' };
  if (params.blocks !== null) source['replayState'] = { blocks: [...params.blocks] };
  return session.append('assistant/message', { turn: params.turn, step: params.step,
    message: { role: 'assistant', source, content: [...params.content],
      id: `asst-reasoning-${String(params.turn)}-${String(params.step)}` } },
  { surfaceOp: 'append' }).seq;
}

test('the expanded scope keeps only resendable reasoning, one row per case (ADR-0079)', () => {
  for (const row of REASONING_ROWS) {
    const session = fakeSession(`session-reasoning-${row.name.replace(/\W+/gu, '-')}`);
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    const seq = appendReasoningMessage(session, { turn: 1, step: 1, content: row.content,
      blocks: row.blocks });
    const projected = surfaceTranscript(session, { sessionId: session.id });
    const parentId = `dsh:${session.id}:message:${String(seq)}`;
    const message = projected.items.find((item) => item.id === parentId);
    assert.ok(message !== undefined, `row: ${row.name} — the parent message is projected`);
    const reasoning = projected.scopeItems.find((item) => item.kind === 'assistant-reasoning');
    if (row.expect === null) {
      assert.equal(reasoning, undefined, `row: ${row.name} — no reasoning item is built`);
    } else {
      assert.ok(reasoning !== undefined, `row: ${row.name} — one reasoning item is built`);
      if (reasoning !== undefined) {
        assert.equal(new TextDecoder().decode(reasoning.bytes), row.expect.text,
          `row: ${row.name} — the parts are joined with a newline, in order`);
        assert.deepEqual(reasoning.blockOrdinals, row.expect.blockOrdinals,
          `row: ${row.name} — the content-part ordinals are carried`);
        assert.equal(reasoning.parentMessageId, parentId,
          `row: ${row.name} — the item names its assistant message`);
        assert.deepEqual([reasoning.turnOrdinal, reasoning.stepOrdinal], [1, 1],
          `row: ${row.name} — the turn and step ordinals are carried`);
      }
    }
    const expectedText = row.content.filter((part) => part['type'] === 'text')
      .map((part) => part['text']).join('');
    assert.equal(new TextDecoder().decode(message?.bytes ?? new Uint8Array()),
      expectedText, `row: ${row.name} — the message bytes carry no reasoning`);
  }
});

test('the expanded scope harvests a call\'s argument string verbatim (ADR-0079)', () => {
  const session = fakeSession('session-argument-scope');
  const input = { path: 'src/a.ts', limit: 40 };
  step(session, { turn: 1, step: 1,
    toolCall: { id: 'read-1', name: 'read', input } });
  const projected = surfaceTranscript(session, { sessionId: session.id });
  const args = projected.scopeItems.find((item) => item.kind === 'tool-call-arguments');
  assert.ok(args !== undefined, 'the declared call yields an arguments item');
  if (args === undefined) return;
  assert.equal(new TextDecoder().decode(args.bytes), JSON.stringify(input),
    'the host argument string is carried byte for byte');
  assert.equal(args.callId, 'read-1', 'the call id is the node\'s identity');
  const parent = projected.items.find((item) => item.id === args.parentMessageId);
  assert.ok(parent !== undefined && parent.role === 'assistant',
    'the parent is the assistant message that declared the call');
  assert.deepEqual(parent?.toolCallIds, ['read-1'], 'the parent declares the same one call');
  assert.deepEqual([args.turnOrdinal, args.stepOrdinal], [1, 1],
    'the call event\'s own ordinals are carried');
  assert.equal(new TextDecoder().decode(parent?.bytes ?? new Uint8Array()), '',
    'a call-only message carries no text bytes');

  const shifted = fakeSession('session-argument-ordinal');
  shifted.append('turn/start', { turn: 1 });
  shifted.append('step/start', { turn: 1, step: 1 });
  shifted.append('tool/call', { turn: 1, step: 1, callId: 'shifted-1', name: 'read',
    arguments: '{"folder":"src"}' });
  shifted.append('step/start', { turn: 1, step: 2 });
  shifted.append('assistant/message', { turn: 1, step: 2,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: 'shifted-1', name: 'read' }], id: 'asst-shifted' } },
  { surfaceOp: 'append' });
  const shiftedProjected = surfaceTranscript(shifted, { sessionId: shifted.id });
  const shiftedArgs = shiftedProjected.scopeItems
    .find((item) => item.kind === 'tool-call-arguments');
  assert.ok(shiftedArgs !== undefined, 'the shifted call still yields an arguments item');
  if (shiftedArgs !== undefined) {
    assert.deepEqual([shiftedArgs.turnOrdinal, shiftedArgs.stepOrdinal], [1, 1],
      'the arguments node carries the call event\'s pair');
    const shiftedParent = shiftedProjected.items
      .find((item) => item.id === shiftedArgs.parentMessageId);
    assert.deepEqual([shiftedParent?.turnOrdinal, shiftedParent?.stepOrdinal], [1, 2],
      'the parent message keeps its own pair');
  }
});

test('a call with no string argument payload is skipped by name, never guessed (ADR-0079)', () => {
  const session = fakeSession('session-argument-skip');
  session.append('tool/call', { turn: 1, step: 1, callId: 'edit-1', name: 'edit',
    arguments: { file_path: 'src/a.ts' } });
  session.append('assistant/message', { turn: 1, step: 1,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: 'edit-1', name: 'edit',
        arguments: '{"file_path":"src/a.ts"}' }], id: 'asst-edit-1' } },
  { surfaceOp: 'append' });
  session.append('tool/call', { turn: 1, step: 2, callId: 'empty-1', name: 'read',
    arguments: '' });
  session.append('assistant/message', { turn: 1, step: 2,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: 'empty-1', name: 'read', arguments: '' }],
      id: 'asst-empty-1' } }, { surfaceOp: 'append' });
  const projected = surfaceTranscript(session, { sessionId: session.id });
  const argumentCalls = projected.scopeItems
    .filter((item) => item.kind === 'tool-call-arguments')
    .map((item) => item.callId);
  assert.deepEqual(argumentCalls, [],
    'neither a structured nor an empty payload becomes an arguments item');
});

test('the port snapshot carries scopeNodes beside the surface-aligned nodes (ADR-0079)', async () => {
  const dir = scratch();
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: () => {} });
  try {
    const session = fakeSession('session-scope-nodes');
    const entry = await mount.sessionFor(session.id, session);
    step(session, { turn: 1, step: 1,
      toolCall: { id: 'c1', name: 'read', input: { file_path: 'big.txt' } },
      result: { content: [{ type: 'text', text: 'body' }] } });
    appendReasoningMessage(session, { turn: 1, step: 2,
      content: [{ type: 'reasoning', text: 'a resendable thought' },
        { type: 'text', text: 'answer' }],
      blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' },
        { type: 'text' }] });
    mount.syncTranscript(entry, session);
    const snapshot = await entry.port.snapshot();
    assert.deepEqual(snapshot.scopeNodes?.map((node) => node.kind),
      ['tool-call-arguments', 'assistant-reasoning'],
      'the two harvested kinds ride the scope list');
    assert.equal(snapshot.nodes.some((node) => node.kind === 'tool-call-arguments'
      || node.kind === 'assistant-reasoning'), false,
    'the surface-aligned list holds no scope node');
    const units = new UnitTracker({ sessionId: session.id, barBytes: 1 }).units(snapshot);
    assert.deepEqual(units.filter((unit) => unit.apply === 'withheld').map((unit) => unit.kind),
      ['tool-call-arguments', 'assistant-reasoning'],
      'the two scope kinds mint withheld units from the snapshot');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});


const SOURCE_BODY = 'alpha line\nbeta line\ngamma line\n';
const SOURCE_LINES = ['alpha line', 'beta line', 'gamma line'];

function readMeta(path: string, lines: readonly string[]): Record<string, unknown> {
  return { path, offset: 1, totalLines: lines.length,
    lines: lines.map((text, number) => ({ number: number + 1, text })) };
}

test('G3: a synced transcript carries per-path byte rows on the snapshot (ISSUE-053)', async () => {
  const dir = scratch();
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: () => {} });
  try {
    const session = fakeSession('session-coverage');
    const entry = await mount.sessionFor(session.id, session);
    step(session, { turn: 1, step: 1,
      toolCall: { id: 'c1', name: 'read', input: { file_path: 'big.txt' } },
      result: { content: [{ type: 'text', text: SOURCE_BODY }], meta: readMeta('big.txt', SOURCE_LINES) } });
    const shell = 'shell copy\n';
    step(session, { turn: 1, step: 2,
      toolCall: { id: 'c2', name: 'pwsh', input: { command: 'cat big.txt', path: 'big.txt' } },
      result: { content: [{ type: 'text', text: shell }] } });
    mount.syncTranscript(entry, session);
    const snapshot = await entry.port.snapshot();
    assert.deepEqual(snapshot.pathCoverage, [{ pathKey: 'big.txt',
      bytes: SOURCE_BODY.length + shell.length, hitBytes: SOURCE_BODY.length,
      missBytes: 0, unknownBytes: shell.length, observations: 2 }],
    'one row per path: byte facts only, no threshold, bar or score (ADR-0006)');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

interface RecallMount {
  readonly dir: string;
  readonly root: string | null;
  readonly ledgerPath: string;
  readonly recallId: string;
  recall(args: unknown): Promise<Record<string, unknown>>;
  dispose(): Promise<void>;
}

async function forgetThenRecall(options: {
  readonly workspace: boolean;
  readonly sessionId: string;
}): Promise<RecallMount> {
  const dir = scratch();
  const root = options.workspace ? join(dir, 'work') : null;
  if (root !== null) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'big.txt'), SOURCE_BODY);
  }
  const storageRoot = join(dir, 'storage');
  const tools = new Map<string, { execute(args: unknown): Promise<unknown> }>();
  const listeners = new Map<string,
    (payload: unknown, next: () => unknown) => Promise<unknown>>();
  const cleanups: (() => unknown)[] = [];
  const plugin = createRacoonsPlugin({ journal: () => {},
    storage: { root: storageRoot }, config: { barBytes: 8 }, estimateMessage });
  await plugin.apply({
    logger: { warn: () => {} },
    tools: { register(tool: { name: string; execute(args: unknown): Promise<unknown> }) {
      tools.set(tool.name, tool);
      return () => { tools.delete(tool.name); };
    } },
    on: (event: string, listener: (payload: unknown, next: () => unknown) => Promise<unknown>) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    effect: (register: () => (() => unknown) | void) => {
      const outcome = register();
      if (typeof outcome === 'function') cleanups.push(outcome);
    },
  } as unknown as DshMountContext, {});
  const session = fakeSession(options.sessionId, root ?? undefined);
  const preStep = listeners.get('agent/pre-step');
  assert.ok(preStep !== undefined, 'the plugin registers a pre-step');
  const boundary = async (turn: number): Promise<void> => {
    await preStep({ agent: { session }, messages: [], turn, step: 1, signal: {} },
      async () => ({ kind: 'enter', messages: [] }));
  };
  step(session, { turn: 1, step: 1,
    toolCall: { id: 'c1', name: 'read', input: { file_path: 'big.txt' } },
    result: { content: [{ type: 'text', text: SOURCE_BODY }], meta: readMeta('big.txt', SOURCE_LINES) } });
  await boundary(1);
  const forget = tools.get('forget');
  assert.ok(forget !== undefined, 'the forget tool is registered');
  assert.deepEqual(await forget.execute({ path: 'big.txt' }),
    { status: 'scheduled', path: 'big.txt', ranges: [] });
  await boundary(2);
  const replaced = session.log.filter((event) => event.type === 'tool/result'
    && typeof event.surfaceOp === 'object' && event.surfaceOp !== null);
  const content = (replaced[0]?.data as
    { message: { content: { type: string; text: string }[] } } | undefined)?.message.content ?? [];
  const receipt = content.map((block) => block.text).join('');
  const recallId = /necromancy (recall:sha256:[0-9a-f]{64})/u.exec(receipt)?.[1];
  assert.ok(recallId !== undefined, 'the applied receipt names a recall id');
  const ledgerPath = resolveSessionStorage(storageRoot, session.id).databasePath;
  const db = new DatabaseSync(ledgerPath, { enableForeignKeyConstraints: false });
  try {
    db.exec('DROP TRIGGER IF EXISTS recalls_no_delete');
    db.prepare('DELETE FROM recalls WHERE recall_id = ?').run(recallId);
  } finally { db.close(); }
  return {
    dir, root, ledgerPath, recallId,
    recall: async (args: unknown) => {
      const recall = tools.get('necromancy');
      assert.ok(recall !== undefined, 'the recall tool is registered');
      return await recall.execute(args) as Record<string, unknown>;
    },
    dispose: async () => {
      for (const fn of cleanups.reverse()) await fn();
      cleanup(dir);
    },
  };
}

const SOURCE_LANE_ROWS: readonly {
  readonly name: string;
  readonly sessionId: string;
  readonly workspace: boolean;
  run(mounted: RecallMount, at: Label): Promise<void>;
}[] = [
  {
    name: 'a named root answers from the source',
    sessionId: 'session-source',
    workspace: true,
    async run(mounted, at) {
      const root = mounted.root;
      assert.ok(root !== null, at('this mount names a workspace root'));
      const restored = await mounted.recall({ id: mounted.recallId });
      assert.equal(restored['text'], SOURCE_BODY, at('the unchanged source answers byte-exactly'));
      assert.equal(restored['byteLength'], SOURCE_BODY.length, at('the byte length matches'));
      const edited = new TextEncoder().encode(SOURCE_BODY);
      edited[0] = (edited[0] ?? 0) ^ 0x20;
      writeFileSync(join(root, 'big.txt'), edited);
      assert.equal(edited.byteLength, SOURCE_BODY.length,
        at('same length, one byte different: a length check alone would pass it'));
      const refused = await mounted.recall({ id: mounted.recallId });
      assert.equal(refused['text'], RECALL_MISSING_LINE,
        at('a changed file refuses instead of answering'));
    },
  },
  {
    name: 'no root keeps the not-found refusal',
    sessionId: 'session-no-root',
    workspace: false,
    async run(mounted, at) {
      assert.equal(mounted.root, null, at('this mount names no root'));
      const refused = await mounted.recall({ id: mounted.recallId });
      assert.equal(refused['text'], RECALL_MISSING_LINE,
        at('no root, no reader: a ledger miss stays a miss'));
    },
  },
];

test('G5: a live recall after a ledger miss answers from the source, or keeps the miss '
  + '(ISSUE-053)', async () => {
  await runRows(SOURCE_LANE_ROWS.map((scenario): Row => ({
    name: scenario.name,
    async run(at) {
      const mounted = await forgetThenRecall(
        { workspace: scenario.workspace, sessionId: scenario.sessionId });
      try {
        await scenario.run(mounted, at);
      } finally {
        await mounted.dispose();
      }
    },
  })));
});


const PROJECTION_ROWS: readonly Row[] = [
  {
    name: 'targetFromInput',
    run(at) {
      assert.deepEqual(targetFromInput('read', { file_path: 'a.txt' }),
        { key: 'a.txt', label: 'a.txt' }, at('a read names its file path'));
      assert.deepEqual(targetFromInput('grep', { pattern: 'NEEDLE' }),
        { key: 'NEEDLE', label: 'NEEDLE' }, at('grep names its pattern'));
      assert.deepEqual(targetFromInput('glob', { pattern: '*.ts' }),
        { key: '*.ts', label: '*.ts' }, at('glob names its pattern'));
      assert.equal(targetFromInput('pwsh', { command: 'dir' }), null,
        at('a shell call names no target: only grep/glob use the pattern'));
    },
  },
  {
    name: 'search miss',
    run(at) {
      const miss = resultFactsFromMeta('grep', { path: 'src' },
        { shape: 'matches', files: [], truncated: false, total: 0 });
      assert.equal(miss.complete, true, at('a complete zero-match grep proves a miss'));
      assert.equal(miss.paths?.[0]?.matchCount, 0, at('the miss names its zero count'));
      const globMiss = resultFactsFromMeta('glob', { pattern: '*.ts' },
        { shape: 'paths', paths: [], truncated: false, total: 0 });
      assert.equal(globMiss.complete, true, at('a complete zero-path glob proves a miss'));
      for (const meta of [
        { shape: 'matches', files: [], truncated: true, total: 0 },
        { shape: 'matches', files: [{ path: 'a' }], truncated: true, total: 1 },
        { shape: 'paths', paths: [], truncated: true, total: 0 },
        { cwd: 'C:/work' },
        null,
      ]) {
        assert.notEqual(resultFactsFromMeta('grep', { pattern: 'N' }, meta).paths?.[0]?.matchCount,
          0, at(`meta ${JSON.stringify(meta)} must not prove a miss`));
      }
    },
  },
  {
    name: 'read span',
    run(at) {
      const partial = resultFactsFromMeta('read', { file_path: 'src/app.ts' }, {
        path: 'src/app.ts', offset: 400, totalLines: 1648,
        lines: Array.from({ length: 130 }, (_, index) => ({ number: 400 + index, text: 'x' })),
      });
      assert.equal(partial.complete, false, at('a read proves no search space'));
      assert.deepEqual(partial.paths,
        [{ path: 'src/app.ts', pathKey: 'src/app.ts', lineCount: 130 }],
        at('the span it covered, never the file total'));
      const renamed = resultFactsFromMeta('read', { file_path: 'a.ts' },
        { path: 'C:\\work\\a.ts', offset: 1, totalLines: 2,
          lines: [{ number: 1, text: 'a' }, { number: 2, text: 'b' }] });
      assert.equal(renamed.paths?.[0]?.pathKey, 'a.ts', at('the call spelling is the key'));
      assert.equal(renamed.paths?.[0]?.displayPath, 'C:\\work\\a.ts',
        at('the meta spelling is the display path'));
      for (const meta of [
        { path: 'a.ts', totalLines: 3 },
        { path: 'a.ts', offset: 1, lines: [] },
        { path: 'a.ts', offset: 0, lines: [{ number: 0, text: 'a' }] },
        { path: 'a.ts', lines: [{ number: 1, text: 'a' }] },
      ]) {
        const facts = resultFactsFromMeta('read', { file_path: 'a.ts' }, meta);
        assert.equal(facts.paths?.[0]?.lineCount, undefined,
          at(`meta ${JSON.stringify(meta)} must not claim a span`));
      }
    },
  },
];

test('the host-fact projections name their target, search space and span', async () => {
  await runRows(PROJECTION_ROWS);
});

const SINGLE_SESSION_ROWS: readonly {
  readonly name: string;
  readonly live: 'none' | 'zero' | 'two' | 'one';
  run(at: Label): void;
}[] = [
  {
    name: 'no sessions seam',
    live: 'none',
    run(at) {
      const ctx = { on: () => undefined } as unknown as DshMountContext;
      assert.equal(singleLiveSession(ctx), undefined, at('a context with no seam picks nothing'));
    },
  },
  {
    name: 'zero live sessions',
    live: 'zero',
    run(at) {
      const ctx = { on: () => undefined, sessions: { list: () => [] } } as unknown as DshMountContext;
      assert.equal(singleLiveSession(ctx), undefined, at('zero live sessions picks nothing'));
    },
  },
  {
    name: 'two live sessions',
    live: 'two',
    run(at) {
      const a = fakeSession('a');
      const b = fakeSession('b');
      const ctx = { on: () => undefined,
        sessions: { list: () => [a, b] } } as unknown as DshMountContext;
      assert.equal(singleLiveSession(ctx), undefined, at('two live sessions picks nothing'));
    },
  },
  {
    name: 'exactly one live session',
    live: 'one',
    run(at) {
      const only = fakeSession('a');
      const ctx = { on: () => undefined,
        sessions: { list: () => [only] } } as unknown as DshMountContext;
      assert.equal(singleLiveSession(ctx), only, at('one live session is picked'));
    },
  },
];

test('the turn-stopping seam seals only for exactly one live session', async () => {
  await runRows(SINGLE_SESSION_ROWS.map((scenario): Row => ({
    name: scenario.name,
    run: at => { scenario.run(at); },
  })));
  const dir = scratch();
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const cleanups: (() => unknown)[] = [];
  const warns: string[] = [];
  const ctx: DshMountContext = {
    logger: { warn: (message: string) => { warns.push(message); } },
    sessions: { list: () => [] },
    on: (event, listener) => { listeners.set(event, listener); return () => listeners.delete(event); },
    effect: (register) => { const fn = register(); if (typeof fn === 'function') cleanups.push(fn); },
  };
  const at: Label = what => `row: the seam over a plugin: ${what}`;
  const plugin = createRacoonsPlugin({ storage: { databasePath: ':memory:' } });
  try {
    const session = fakeSession('session-turn-hook');
    await plugin.apply(ctx, { crematorStoragRoot: 'C:/x' } as never);
    assert.deepEqual(warns, ['racoons: unknown config key ignored: crematorStoragRoot'],
      at('one startup warn names the misspelled key'));
    session.on((s, event) => {
      const listener = listeners.get('session/event');
      if (listener !== undefined) (listener as (session: FakeSession, event: DshMountEvent) => void)(s, event);
    });
    const missMeta = { shape: 'matches', files: [], truncated: false, total: 0 };
    step(session, { turn: 1, step: 1,
      toolCall: { id: 'g1', name: 'grep', input: { pattern: 'NEEDLE', path: 'a.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta } });
    const before = session.seq ?? 0;
    const turnStopping = listeners.get('agent/turn-stopping') as
      (payload: unknown) => Promise<void>;
    await turnStopping({ turn: 1 });
    assert.equal(session.seq, before,
      at('no session was named and none was live, so nothing was appended'));
    (ctx.sessions as { list(): unknown[] }).list = () => [session];
    await turnStopping({ turn: 1 });
    const facts = session.log.filter((event) => event.type === 'user/message'
      && (event.data as { source?: { kind?: string } } | undefined)?.source?.kind
        === 'racoons/negation');
    assert.equal(facts.length, 1, at('the single-session fallback sealed one fact'));
  } finally {
    for (const fn of cleanups) await fn();
    cleanup(dir);
  }
});

const RECALL_ROWS: readonly Row[] = [
  {
    name: 'projected handler output',
    async run(at) {
      const encoder = new TextEncoder();
      const body = 'row 1\r\nrow 2\r\n';
      const bytes = encoder.encode(body);
      const sha = sha256Sync(bytes);
      const source = { nodeId: 'result-1', sha256: sha, byteLength: bytes.length };
      const manifest = { version: 1 as const, sessionId: 'session-recall',
        parts: [{ source, blobSha256: sha, removedRanges: [] }] };
      const record: RecallRecord = {
        id: `recall:sha256:${sha256Sync(canonicalManifestBytes(manifest))}`,
        manifestSha256: sha256Sync(canonicalManifestBytes(manifest)), manifest,
        parts: [{ source, bytes, removedRanges: [] }] };
      let execute: ((args: unknown) => Promise<unknown>) | undefined;
      const host = {
        register: (tool: { name: string; execute: (args: unknown) => Promise<unknown> }) => {
          assert.equal(tool.name, 'necromancy', at('the tool registers under its own name'));
          execute = tool.execute;
          return () => {};
        },
      };
      registerPluginTools(host as never, { recall: async () => record });
      assert.ok(execute !== undefined, at('the recall tool is registered'));
      const output = await execute({ id: record.id }) as Record<string, unknown>;
      assert.deepEqual(output, { recallId: record.id, text: body,
        byteLength: bytes.length, parts: [{ nodeId: 'result-1', byteLength: bytes.length,
          sha256: sha, encoding: 'utf-8', text: body }] },
      at('the output is the projected record'));
      assert.doesNotThrow(() => structuredClone(JSON.parse(JSON.stringify(output))),
        at('the output survives a lossless JSON round trip'));
      assert.equal(JSON.stringify(output).includes('Uint8Array'), false,
        at('no raw bytes reach the host'));
    },
  },
  {
    name: 'multi-part render',
    async run(at) {
      const encoder = new TextEncoder();
      const bodies = ['alpha row\n', 'beta row\n'];
      const recordOf = (given: readonly string[]): RecallRecord => {
        const parts = given.map((body, index) => {
          const bytes = encoder.encode(body), hash = sha256Sync(bytes);
          return { source: { nodeId: `result-${String(index)}`, sha256: hash,
            byteLength: bytes.length },
            bytes, removedRanges: [{ range: { startByte: 0, endByteExclusive: bytes.length },
              sha256: hash }] };
        });
        const manifest = { version: 1 as const, sessionId: 'session-render',
          parts: parts.map(part => ({ source: part.source, blobSha256: part.source.sha256,
            removedRanges: part.removedRanges })) };
        const sha = sha256Sync(canonicalManifestBytes(manifest));
        return { id: `recall:sha256:${sha}`, manifestSha256: sha, manifest, parts };
      };
      let record = recordOf(['only row\n']);
      let execute: ((args: unknown) => Promise<unknown>) | undefined;
      let render: ((args: unknown, value: unknown) => { text: string }[]) | undefined;
      const host = { register: (tool: { name: string; execute(args: unknown): Promise<unknown>;
        output: { render(args: unknown, value: unknown): { text: string }[] } }) => {
        if (tool.name === 'necromancy') { execute = tool.execute; render = tool.output.render; }
        return () => {};
      } };
      registerPluginTools(host as never, { recall: async () => record });
      assert.ok(execute !== undefined, at('the recall tool is registered'));
      assert.ok(render !== undefined, at('the recall tool declares a render'));
      const run = execute, intoText = render;
      const answer = async (): Promise<string[]> => {
        const value = await run({ id: record.id });
        return intoText(undefined, value).map(block => block.text);
      };

      assert.deepEqual(await answer(), ['only row\n'],
        at('a single part renders as its own bytes'));

      record = recordOf(bodies);
      const blocks = await answer();
      assert.equal(blocks.length, 1, at('one text block carries the answer'));
      assert.notEqual(blocks[0], '', at('a multi-part answer never renders as empty text'));
      const parsed = JSON.parse(blocks[0] ?? '') as { text: unknown; parts: { text: string }[] };
      assert.equal(parsed.text, null, at('no single body is claimed for a multi-part record'));
      assert.deepEqual(parsed.parts.map(part => part.text), bodies,
        at('each part restores its own bytes, in part order'));
      assert.notEqual(blocks[0], bodies.join(''), at('the render never joins the parts'));
    },
  },
];

test('the necromancy tool projects plain JSON and renders every part (ISSUE-062)', async () => {
  await runRows(RECALL_ROWS);
});

test('ISSUE-893: agent/disposed flushes owed records, then releases the session', async () => {
  journalLines.length = 0;
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const plugin = createRacoonsPlugin({ storage: { databasePath: ':memory:' },
    journal: (record) => journalLines.push(record) });
  const session = fakeSession('session-893-plugin');
  const mounted = await mountedWithListener({ session, plugin, listeners });
  try {
    const missMeta = { shape: 'matches', files: [], truncated: false, total: 0 };
    step(session, { turn: 1, step: 1,
      toolCall: { id: 'g1', name: 'grep', input: { pattern: 'NEEDLE1', path: 'a.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta } });
    step(session, { turn: 1, step: 2,
      toolCall: { id: 'g2', name: 'grep', input: { pattern: 'NEEDLE2', path: 'b.txt' } },
      result: { content: [{ type: 'text', text: 'no matches' }], meta: missMeta }, endTurn: true });
    step(session, { turn: 2, step: 1 });
    const factCount = (): number => session.log.filter((event) => event.type === 'user/message'
      && (event.data as { source?: { kind?: string } } | undefined)?.source?.kind
        === 'racoons/negation').length;
    const realAppend = session.append;
    session.append = (type: string, data: unknown, options: Record<string, unknown> = {}) => {
      const source = (data as { source?: { kind?: string } } | undefined)?.source;
      if (type === 'user/message' && source?.kind === 'racoons/negation') {
        throw new Error('the host refused the record append');
      }
      return realAppend(type, data, options);
    };
    await mounted.preStep(boundary(session, 2));
    session.append = realAppend;
    assert.equal(factCount(), 0, 'the step flush failed; the records stay queued');

    const disposed = listeners.get('agent/disposed') as
      (payload: unknown) => void;
    disposed({ agent: { session } });
    assert.equal(factCount(), 2,
      'the agent disposal flushed both owed records while appends were legal');
    const evicted = (): typeof journalLines =>
      journalLines.filter((line) => line['kind'] === 'session-evicted');
    for (let attempt = 0; attempt < 200 && evicted().length === 0; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    assert.equal(evicted().length, 1, 'the release ran and journalled once');
    assert.equal(evicted()[0]?.['reason'], 'agent/disposed',
      'the line names the live host event');
    const sessionDisposed = listeners.get('session/disposed') as
      (session: unknown) => void;
    sessionDisposed(session);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    assert.equal(evicted().length, 1, 'a second disposal wrote no second eviction');
  } finally {
    await mounted.dispose();
  }
});

test('ISSUE-901: close waits for the rebuild listener open it tracked', async () => {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const cleanups: (() => unknown)[] = [];
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ledger = {
    prepare: async () => { throw new Error('unused'); },
    append: async () => { throw new Error('unused'); },
    async *events() {  },
    recall: async () => { throw new Error('unused'); },
    close: async () => {},
  };
  const ctx = {
    logger: { warn: () => {} },
    on: (event: string, listener: (...args: never[]) => unknown) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
    effect: (register: () => (() => unknown) | void) => {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
  } as unknown as DshMountContext;
  const plugin = createRacoonsPlugin({
    storage: { databasePath: ':memory:' },
    journal: () => {},
    openLedger: async () => {
      entered();
      await gate;
      return ledger as never;
    },
  });
  await plugin.apply(ctx, {});
  const session = fakeSession('session-901-plugin');
  try {
    const request = listeners.get('agent/request') as
      (payload: unknown, next: () => unknown) => Promise<unknown>;
    const dispatch = request({ agent: { session }, turn: 1, step: 1,
      signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
    await enteredPromise;
    const closing = Promise.resolve(cleanups[0]!());
    const settledEarly = await Promise.race([
      closing.then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 25); }),
    ]);
    assert.equal(settledEarly, false,
      'close stays pending while the tracked open has not settled');
    release();
    await closing;
    await dispatch;
  } finally {
    release();
    for (const cleanup of cleanups) await cleanup();
  }
});

test('ISSUE-903: an open rebuild row rejects the /cremate marker by name', async () => {
  const dir = scratch();
  const root = join(dir, 'racoons');
  journalLines.length = 0;
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const cleanups: (() => unknown)[] = [];
  const commands: DshCommand[] = [];
  const ctx = {
    logger: { warn: () => {} },
    on: (event: string, listener: (...args: never[]) => unknown) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
    effect: (register: () => (() => unknown) | void) => {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    commands: {
      register(command: DshCommand) { commands.push(command); return () => {}; },
    },
  } as unknown as DshMountContext;
  const plugin = createRacoonsPlugin({ storage: { root },
    journal: (record) => journalLines.push(record) });
  try {
    await plugin.apply(ctx, {});
    const session = fakeSession('session-903-marker');
    const target = resolveSessionStorage(root, session.id);
    const begin: RebuildBeginRecord = {
      sessionId: session.id, boundarySeq: 0, lastSeq: 0,
      shadowedSeqs: [], intentId: 'intent-903', removals: [], rows: [], openedAtMs: 1,
    };
    assert.ok(writeRebuildBegin(target, session.id, begin, () => {}),
      'the open row stands before the marker step');

    const command = commands.find(entry => entry.name === 'cremate');
    assert.ok(command !== undefined, 'the command registered');
    const followups: unknown[] = [];
    const agent = {
      session,
      followup: (message: unknown) => { followups.push(message); },
    };
    const card = await command.handler({ rawInput: '', agent });
    assert.deepEqual(card, { kind: 'success', text: CREMATE_QUEUED_TEXT },
      'the command queues its marker and returns at once');
    assert.equal(followups.length, 1, 'the command opened its marker turn');
    const marker = followups[0] as { id: string };

    const preStep = listeners.get('agent/pre-step') as
      (payload: unknown, next: () => unknown) => Promise<unknown>;
    const before = session.seq;
    let nextCalls = 0;
    const result = await preStep({
      agent, messages: [marker], turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => { nextCalls += 1; return { kind: 'enter', messages: [] }; });

    assert.deepEqual(result, { kind: 'reject' },
      'the marker step never enters the model');
    assert.equal(nextCalls, 0, 'no paid request was dispatched');
    assert.equal(session.seq, before, 'the rejected step appended nothing');
    const off = journalLines.filter((line) => line['kind'] === 'prune-off');
    assert.equal(off.length, 1, 'the skip is journaled once');
    assert.equal(off[0]?.['reason'], 'rebuild-open');
    assert.equal(journalLines.some((line) => line['kind'] === 'prune-recorded'), false,
      'no pass ran behind the open row');
  } finally {
    for (const cleanup of [...cleanups].reverse()) await cleanup();
    cleanup(dir);
  }
});

test('ISSUE-899: a field cannot rename the journal record kind or restamp it', async () => {
  const records: { kind: string; atMs: unknown; [field: string]: unknown }[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig({}), storage: resolveStorage(undefined),
    clock: { nowMs: () => 1_234 },
    journal: (record) => { records.push(record as { kind: string; atMs: unknown }); },
  });
  try {
    mount.emitJournal('capabilities', { kind: 'forged', atMs: 1, sessionId: 'session-899' });
    const line = records.at(-1);
    assert.equal(line?.kind, 'capabilities', 'the writer\'s kind always wins');
    assert.equal(line?.atMs, 1_234, 'the writer\'s clock always wins');
    assert.equal(line?.['sessionId'], 'session-899', 'an ordinary field still rides');
  } finally {
    await mount.close();
  }
});
test('ISSUE-1405: a drop boundary defers the next baseline and keeps the stored facts',
  async () => {
    const dir = scratch();
    const session = fakeSession('session-1405-drop');
    const records: { kind: string; [field: string]: unknown }[] = [];
    const mount = createRacoonsMount({
      config: resolvePluginConfig({
        barBytes: 8, contextWindowTokens: 1_000_000,
        pruneThresholdTokens: 100_000, tieredCompaction: true,
      }),
      storage: resolveStorage(undefined),
      estimateMessage,
      journal: (record) => { records.push(record as { kind: string; [field: string]: unknown }); },
    });
    try {
      const entry = await mount.sessionFor(session.id, session);
      entry.pruneTrigger.noteColdBoundary();
      step(session, { turn: 1, step: 1, endTurn: true,
        toolCall: { id: 'c1', name: 'read', input: { file_path: 'big.txt' } },
        result: { content: [{ type: 'text', text: SOURCE_BODY }],
          meta: readMeta('big.txt', SOURCE_LINES) } });
      session.append('turn/start', { turn: 2 });
      session.append('step/start', { turn: 2, step: 1 });
      session.append('assistant/message', { turn: 2, step: 1,
        message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'answer' }], id: 'asst-drop-2' },
        usage: { inputTokens: 300_000, outputTokens: 10 } }, { surfaceOp: 'append' });
      session.append('step/end', { turn: 2, step: 1 });
      session.append('turn/end', { turn: 2 });
      for (const event of session.log) mount.observe(session, event);
      mount.syncTranscript(entry, session);
      await mount.runStep(session, { turn: 3, step: 1 });
      assert.equal(entry.latchBaselineScale, 'host', 'the ladder based on the host row');
      const stored = entry.pruneTrigger.snapshot();
      assert.equal(stored.lastFireUsage, 300_000, 'the host row is the baseline');
      assert.equal(stored.baselinePending, false, 'no deferral stands before a drop');
      const decision = decideForget({ snapshot: await entry.port.snapshot(),
        sessionId: entry.sessionId, request: { source: 'big.txt', ranges: [], label: null },
        live: entry.port.transcript() });
      assert.equal(decision.status, 'scheduled', 'the forget resolves to one held read unit');
      if (decision.status === 'scheduled') entry.pendingForgets.push(decision);
      const ended = await mount.runTurnEnd(session, 2);
      assert.equal(ended.atRest?.status, 'unchanged', 'the at-rest pass found nothing more');
      assert.equal(records.filter(record => record['kind'] === 'forget').at(-1)?.['status'], 'applied',
        'the turn-end boundary applied the removal');
      assert.equal(entry.billedPromptTokens, null, 'the drop invalidated the parked row');
      assert.deepEqual(entry.pruneTrigger.snapshot(), { ...stored, baselinePending: true },
        'the deferral names the next baseline and leaves every stored fact alone');
      assert.equal(entry.pruneTrigger.snapshot().baselineReason, null,
        'a deferral the mount opened carries no result reason');
      await mount.runStep(session, { turn: 4, step: 1 });
      const after = entry.pruneTrigger.snapshot();
      assert.equal(after.baselinePending, false, 'the next reading consumes the deferral');
      assert.equal(after.lastFireUsage, stored.lastFireUsage,
        'a local estimate may not lower a host baseline (ADR-0121)');
      assert.equal(after.t1Count, 0, 'and nothing fires from the removed depth');
      assert.equal(entry.latchBaselineScale, 'local',
        'the reading that consumed the deferral is a local estimate');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

runSuite("test/plugin.test.ts");

