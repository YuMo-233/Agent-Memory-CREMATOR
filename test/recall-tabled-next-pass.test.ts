import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountContext, DshMountEvent,
  DshMountSession, RacoonsJournalRecord,
} from '../src/plugin.js';
import { createRacoonsPlugin } from '../src/plugin.js';
import { PRUNE_COMMAND } from '../src/prune.js';

const ROUTE = { provider: 'p', model: 'm' };
const BAR_BYTES = 512;
const WINDOW_TOKENS = 1_000_000;

const BODY = `${Array.from({ length: 40 }, (_, index) => {
  const line = String(index + 1).padStart(2, '0');
  return `line ${line} of the body ends with marker-${line} ${'z'.repeat(16)}`;
}).join('\n')}\n`;

const SHORT_BODY = `${Array.from({ length: 6 }, (_, index) =>
  `short ${String(index + 1)} ${'y'.repeat(37)}`).join('\n')}\n`;

const BODY_LINES: readonly string[] = BODY.replace(/\n$/u, '').split('\n');

const estimateMessage = (message: unknown): number => Math.ceil(JSON.stringify(message).length / 4);

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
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
    requestHeader: () => ({ provider: ROUTE.provider, model: ROUTE.model,
      config: { provider: ROUTE.provider, model: ROUTE.model }, tools: [] }),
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
      const sourceEventSeqs = options['sourceEventSeqs'];
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
        ...sourceEventSeqs === undefined
          ? {} : { sourceEventSeqs: Object.freeze([...(sourceEventSeqs as number[])]) } });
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

function readMeta(path: string, body: string): Record<string, unknown> {
  const lines = body.replace(/\n$/u, '').split('\n')
    .map((text, index) => ({ number: index + 1, text }));
  return { path, offset: 1, totalLines: lines.length, lines };
}

function landStep(session: FakeSession, params: {
  readonly turn: number; readonly step: number; readonly callId: string;
  readonly toolName: string; readonly input: Readonly<Record<string, unknown>>;
  readonly body: string; readonly meta?: unknown;
}): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  const args = JSON.stringify(params.input);
  const message = (id: string, role: string, content: unknown[], source: unknown): void => {
    session.append(`${role}/message`, { turn: params.turn, step: params.step,
      message: { role, content, source, id } }, { surfaceOp: 'append' });
  };
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: params.step });
  message(`sys-${String(params.turn)}-${String(params.step)}`, 'system',
    [text('system prompt')], { kind: 'system-prompt' });
  message(`user-${String(params.turn)}-${String(params.step)}`, 'user',
    [text(`task ${String(params.turn)}`)], { kind: 'user' });
  const callSeq = session.append('tool/call', { turn: params.turn, step: params.step,
    callId: params.callId, name: params.toolName, arguments: args }).seq;
  message(`asst-${params.callId}`, 'assistant',
    [text('calling'), { type: 'tool-call', id: params.callId, name: params.toolName,
      arguments: args }], { kind: 'model', provider: ROUTE.provider, model: ROUTE.model });
  session.append('tool/result', { turn: params.turn, step: params.step,
    message: { role: 'tool', source: { kind: 'tool', callId: params.callId },
      toolCallId: params.callId, content: [text(params.body)], isError: false,
      id: `result-${params.callId}` },
    ...(params.meta === undefined ? {} : { meta: params.meta }) },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn: params.turn, step: params.step });
}

function requestPrune(session: FakeSession): void {
  session.append('user/message', { content: [{ type: 'text', text: PRUNE_COMMAND }],
    source: { kind: 'user' }, role: 'user', id: `user-prune-${String(session.seq)}` },
  { surfaceOp: 'append' });
}

function lastMessageText(options: DshLlmStreamOptions | undefined): string {
  const last = options?.messages.at(-1) as
    { readonly content?: readonly { readonly text?: string }[] } | undefined;
  return (last?.content ?? []).map(block => block.text ?? '').join('');
}

interface FakeLlm extends DshLlmService {
  readonly calls: DshLlmStreamOptions[];
}

function scriptedLlm(answerFor: (ask: string, ordinal: number) => string): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      const answer = answerFor(lastMessageText(options), calls.length);
      return (async function* emit(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'text-delta', index: 0, text: answer.slice(0, 7) };
        yield { type: 'text-delta', index: 0, text: answer.slice(7) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

interface TableRow {
  readonly index: number;
  readonly label: string;
  readonly path: string | null;
  readonly lineCount: number;
  readonly quotes: readonly string[];
}

function rowsOf(askText: string): TableRow[] {
  const rows: TableRow[] = [];
  for (const line of askText.split('\n')) {
    const head = /^(\d+)\. \[([^\]]+)\](?: (.+?))? \(call #\d+\) — (.*)$/u.exec(line);
    if (head === null) continue;
    const tail = head[4] ?? '';
    rows.push({ index: Number(head[1]), label: head[2] ?? '', path: head[3] ?? null,
      lineCount: Number(/\[(\d+) lines?\]$/u.exec(tail)?.[1] ?? '0'),
      quotes: [...tail.matchAll(/ends with "([^"]*)"/gu)].map(match => match[1] ?? '') });
  }
  return rows;
}

function keepAllAnswer(askText: string): string {
  const answer: Record<string, unknown> = {};
  for (const row of rowsOf(askText)) {
    answer[String(row.index)] = { keeplines: [[1, row.lineCount]], summary: 'None' };
  }
  return JSON.stringify(answer);
}

interface JournalLine { readonly kind: string; readonly [field: string]: unknown }

interface RegisteredTool {
  readonly name: string;
  execute(args: unknown, context?: unknown): Promise<unknown>;
}

interface FakeMount {
  readonly listeners: Map<string, (...args: never[]) => unknown>;
  readonly tools: Map<string, RegisteredTool>;
  apply(): Promise<void>;
  close(): Promise<void>;
}

function fakeMount(root: string, journal: JournalLine[], llm: DshLlmService,
  barBytes: number = BAR_BYTES): FakeMount {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const tools = new Map<string, RegisteredTool>();
  const cleanups: (() => unknown)[] = [];
  const ctx = {
    logger: { warn: () => {} },
    tools: { register(tool: unknown) {
      const named = tool as RegisteredTool;
      tools.set(named.name, named);
      return () => { tools.delete(named.name); };
    } },
    on: (event: string, listener: (...args: never[]) => unknown) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
    effect: (register: () => (() => unknown) | void) => {
      const fn = register();
      if (typeof fn === 'function') cleanups.push(fn);
    },
    llm,
  } as unknown as DshMountContext;
  const plugin = createRacoonsPlugin({
    journal: (record: RacoonsJournalRecord) => { journal.push(record); },
    judgeRoute: ROUTE,
    config: { crematorStorageRoot: root, barBytes, contextWindowTokens: WINDOW_TOKENS },
    estimateMessage,
  });
  return {
    listeners, tools,
    apply: async () => { await plugin.apply(ctx, {}); },
    close: async () => {
      for (const fn of [...cleanups].reverse()) await fn();
      cleanups.length = 0;
    },
  };
}

function attach(mount: FakeMount, session: FakeSession): void {
  session.on((current, event) => {
    const listener = mount.listeners.get('session/event');
    if (listener !== undefined) {
      (listener as (session: FakeSession, event: DshMountEvent) => void)(current, event);
    }
  });
}

async function preStep(mount: FakeMount, session: DshMountSession, turn: number,
  step: number): Promise<void> {
  const listener = mount.listeners.get('agent/pre-step') as
    ((payload: unknown, next: () => unknown) => Promise<unknown>) | undefined;
  assert.ok(listener !== undefined, 'the mount installed its pre-step hook');
  await listener({ agent: { session }, messages: [], turn, step, signal: {} },
    async () => ({ kind: 'enter', messages: [] }));
}

function liveSurfaceTexts(session: FakeSession): string[] {
  return (session.surface?.nodes ?? []).map(seq => {
    const data = session.eventAt?.(seq)?.data as
      { message?: { content?: readonly { text?: string }[] } } | undefined;
    return (data?.message?.content ?? []).map(block => block.text ?? '').join('');
  });
}

const ofKind = (journal: readonly JournalLine[], kind: string): JournalLine[] =>
  journal.filter(line => line.kind === kind);

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

function tool(mount: FakeMount, name: string): RegisteredTool {
  const found = mount.tools.get(name);
  assert.ok(found !== undefined, `${name} is registered`);
  return found;
}

async function recallAnswer(mount: FakeMount, recallId: string): Promise<string> {
  const answer = await tool(mount, 'necromancy').execute({ id: recallId }) as
    { readonly text: string | null };
  assert.equal(typeof answer.text, 'string', 'the recall answer is one UTF-8 part');
  return answer.text ?? '';
}

function receiptRecallId(session: FakeSession): string {
  const receipt = liveSurfaceTexts(session).find(text => text.startsWith('[not retained]'));
  assert.ok(receipt !== undefined, 'a receipt replaced the forgotten result');
  const recallId = /necromancy (recall:sha256:[0-9a-f]{64})/u.exec(receipt)?.[1];
  assert.ok(recallId !== undefined, `the receipt names a recall id: ${receipt}`);
  return recallId;
}

test('ADR-0118: a forgotten result is recalled and is a row of the very next table',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'racoons-recall-tabled-'));
    const journal: JournalLine[] = [];
    const llm = scriptedLlm((ask, ordinal) => {
      if (ordinal > 1) return keepAllAnswer(ask);
      return JSON.stringify(Object.fromEntries(rowsOf(ask).map(row =>
        [String(row.index), { forgetall: true, summary: 'an old read' }])));
    });
    const mount = fakeMount(join(dir, 'racoons'), journal, llm);
    try {
      await mount.apply();
      const session = fakeSession('session-recall-tabled');
      attach(mount, session);

      landStep(session, { turn: 1, step: 1, callId: 'r1', toolName: 'read',
        input: { file_path: 'big.txt' }, body: BODY, meta: readMeta('big.txt', BODY) });
      session.append('turn/end', { turn: 1 });

      requestPrune(session);
      await preStep(mount, session, 1, 1);
      assert.equal(llm.calls.length, 1, 'the first pass sent one table');
      const firstRows = rowsOf(lastMessageText(llm.calls[0]));
      assert.deepEqual(firstRows.map(row => [row.index, row.label, row.path]),
        [[1, 'read', 'big.txt']], 'the landed result is row 1 of the first table');
      assert.equal(liveSurfaceTexts(session).includes(BODY), false,
        'the forgotten body left the model surface');
      const recallId = receiptRecallId(session);
      assert.deepEqual(ofKind(journal, 'prune-verdict').map(line => line['action']),
        ['forgetall'], 'the pass applied the judged removal');

      const recalled = await recallAnswer(mount, recallId);
      assert.equal(recalled, BODY, 'recall returns the stored bytes exactly');
      landStep(session, { turn: 2, step: 1, callId: 'r2', toolName: 'necromancy',
        input: { id: recallId }, body: recalled });
      session.append('turn/end', { turn: 2 });

      requestPrune(session);
      await preStep(mount, session, 2, 1);
      assert.equal(llm.calls.length, 2, 'the second pass sent one table');
      const secondAsk = lastMessageText(llm.calls[1]);
      const secondRows = rowsOf(secondAsk);
      assert.equal(secondRows.length, 1, 'the recalled answer is the table\'s one row');
      const row = secondRows[0];
      assert.ok(row !== undefined);
      assert.equal(row.index, 1, 'and it is row 1, the only unit in memory');
      assert.equal(row.label, 'necromancy', 'the row is the recall tool\'s own result');
      assert.equal(row.path, null, 'the recall call named no path, so the row claims none');
      assert.equal(row.lineCount, BODY_LINES.length,
        `the row is the recalled ${String(BODY_LINES.length)}-line body`);
      assert.equal(row.quotes.length, 2, 'the row quotes two of the body\'s lines');
      for (const quote of row.quotes) {
        assert.ok(BODY_LINES.some(line => line.endsWith(quote)),
          `the row quotes the recalled bytes: ${quote}`);
      }
      assert.deepEqual(row.quotes.map(quote => /marker-(\d+)/u.exec(quote)?.[1]),
        ['13', '29'], 'the two quoted lines are the body\'s own 30% and 70% lines');
      const plans = ofKind(journal, 'prune-plan');
      assert.equal(plans.length, 2, 'one plan line per pass');
      assert.deepEqual([plans[1]?.['units'], plans[1]?.['askRows']], [1, 1],
        'the second pass planned exactly one unit and tabled it');
      assert.deepEqual(ofKind(journal, 'prune-table').map(line => line['tableUnits']), [1, 1],
        'each pass sent one row');
      assert.equal(ofKind(journal, 'prune-verdict').length, 1,
        'the second pass removed nothing: it kept the recalled answer');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('the 512-byte bar: a recalled answer under it is not a row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-recall-short-'));
  const root = join(dir, 'racoons');
  const session = fakeSession('session-recall-short');
  const firstJournal: JournalLine[] = [];
  const firstLlm = scriptedLlm((ask, ordinal) => {
    if (ordinal > 1) return keepAllAnswer(ask);
    const answer: Record<string, unknown> = {};
    for (const row of rowsOf(ask)) {
      answer[String(row.index)] = row.index === 1
        ? { forgetall: true, summary: 'the short copy' }
        : { keeplines: [[1, row.lineCount]], summary: 'None' };
    }
    return JSON.stringify(answer);
  });
  const first = fakeMount(root, firstJournal, firstLlm, 64);
  try {
    await first.apply();
    attach(first, session);
    landStep(session, { turn: 1, step: 1, callId: 's1', toolName: 'read',
      input: { file_path: 'short.txt' }, body: SHORT_BODY,
      meta: readMeta('short.txt', SHORT_BODY) });
    landStep(session, { turn: 1, step: 2, callId: 'b1', toolName: 'read',
      input: { file_path: 'big.txt' }, body: BODY, meta: readMeta('big.txt', BODY) });
    session.append('turn/end', { turn: 1 });
    requestPrune(session);
    await preStep(first, session, 1, 3);
    assert.deepEqual(rowsOf(lastMessageText(firstLlm.calls[0])).map(row => row.label),
      ['read', 'read'], 'the first pass tabled both results');
    const recallId = receiptRecallId(session);
    const recalled = await recallAnswer(first, recallId);
    assert.equal(recalled, SHORT_BODY, 'the short copy comes back byte-exact');
    assert.ok(new TextEncoder().encode(recalled).byteLength < BAR_BYTES,
      'the recalled answer is under the 512-byte bar');
    landStep(session, { turn: 2, step: 1, callId: 'r2', toolName: 'necromancy',
      input: { id: recallId }, body: recalled });
    session.append('turn/end', { turn: 2 });
    await first.close();

    const secondJournal: JournalLine[] = [];
    const secondLlm = scriptedLlm(ask => keepAllAnswer(ask));
    const second = fakeMount(root, secondJournal, secondLlm);
    try {
      await second.apply();
      attach(second, session);
      requestPrune(session);
      await preStep(second, session, 2, 1);
      assert.equal(secondLlm.calls.length, 1, 'the pass still sent its table');
      const ask = lastMessageText(secondLlm.calls[0]);
      assert.deepEqual(rowsOf(ask).map(entry => [entry.label, entry.path]),
        [['read', 'big.txt']], 'only the 2 KB result is a row');
      assert.equal(ask.includes('necromancy'), false,
        'the recalled answer under the bar is not tabled');
      const plans = ofKind(secondJournal, 'prune-plan');
      assert.deepEqual([plans[0]?.['units'], plans[0]?.['askRows']], [1, 1],
        'the pass minted one unit: the result over the bar');
    } finally {
      await second.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('the owner\'s hard requirement: a result landed one step before the pass is a row',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'racoons-newest-row-'));
    const journal: JournalLine[] = [];
    const llm = scriptedLlm(ask => keepAllAnswer(ask));
    const mount = fakeMount(join(dir, 'racoons'), journal, llm);
    try {
      await mount.apply();
      const session = fakeSession('session-newest-row');
      attach(mount, session);
      landStep(session, { turn: 1, step: 1, callId: 'r1', toolName: 'read',
        input: { file_path: 'just-done.txt' }, body: BODY,
        meta: readMeta('just-done.txt', BODY) });
      requestPrune(session);
      await preStep(mount, session, 1, 2);
      assert.equal(llm.calls.length, 1, 'the pass sent its table');
      const rows = rowsOf(lastMessageText(llm.calls[0]));
      assert.deepEqual(rows.map(row => [row.index, row.label, row.path]),
        [[1, 'read', 'just-done.txt']],
      'the result landed one step earlier in the same turn is row 1');
      assert.equal(rows[0]?.lineCount, BODY_LINES.length, 'and it is the whole body');
      const plans = ofKind(journal, 'prune-plan');
      assert.deepEqual([plans[0]?.['units'], plans[0]?.['askRows']], [1, 1],
        'the newest result is a planned unit, not kept off the table');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

runSuite('test/recall-tabled-next-pass.test.ts');

