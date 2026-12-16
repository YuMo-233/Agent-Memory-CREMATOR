import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession, RacoonsJournalSink,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { createMainWireCapture } from '../src/main-wire.js';
import { CREMATE_BUSY_TEXT, cremateCardFor } from '../src/cremate-command.js';
import type { CrematePassResult } from '../src/cremate-command.js';

const ROUTE = { provider: 'p', model: 'm' };
const SESSION = 'session-race';
const HOST_MAIN = {
  system: 'system prompt',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'read the files' }] }],
};

type JournalLine = { kind: string; [field: string]: unknown };
const kinds = (journal: readonly JournalLine[], kind: string): JournalLine[] =>
  journal.filter(line => line.kind === kind);

const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });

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
    requestHeader: () => ({ config: { provider: ROUTE.provider, model: ROUTE.model } }),
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      const sourceEventSeqs = options['sourceEventSeqs'];
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
        ...sourceEventSeqs === undefined ? {}
          : { sourceEventSeqs: Object.freeze([...(sourceEventSeqs as number[])]) } });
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

function seedRead(session: FakeSession, turn: number, callId: string, body: string): void {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('system/message', { turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text('read the big file')],
    source: { kind: 'user' }, role: 'user', id: `user-${String(turn)}` },
  { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn, step: 1, callId, name: 'read',
    arguments: JSON.stringify({ file_path: `${callId}.txt` }) }).seq;
  session.append('assistant/message', { turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [text('reading'), { type: 'tool-call', id: callId, name: 'read',
      arguments: JSON.stringify({ file_path: `${callId}.txt` }) }],
    id: `asst-${callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId }, toolCallId: callId,
    content: [text(body)], isError: false, id: `result-${callId}` } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn });
}

function oversizedBody(tag: string): string {
  return `${Array.from({ length: 640 }, (_, index) =>
    `${tag}-${String(index + 1)} ${'x'.repeat(63)}`).join('\n')}\n`;
}

function gatedLlm(): {
  readonly calls: DshLlmStreamOptions[];
  readonly opened: Promise<void>;
  release(): void;
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
} {
  const calls: DshLlmStreamOptions[] = [];
  let open: () => void = () => {};
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return {
    calls,
    opened,
    release: () => { release(); },
    stream(options) {
      calls.push(options);
      return (async function* emit(): AsyncGenerator<DshLlmChunk> {
        open();
        await gate;
        yield { type: 'text-delta', index: 0, text: '{"keepall":true}' };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

async function flush(): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  }
}

test('ISSUE-1263: a boundary overlapping a running pass starts none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-race-'));
  const journal: JournalLine[] = [];
  const session = fakeSession(SESSION);
  const llm = gatedLlm();
  const mainWire = createMainWireCapture();
  mainWire.note({ sessionId: SESSION, ...HOST_MAIN });
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ floorBytes: 64, barBytes: 64,
      contextWindowTokens: 200_000, pruneThresholdTokens: 1_000_000 }),
    storage: resolveStorage({ root: dir }, dir),
    journal: (record => journal.push(record as unknown as JournalLine)) as RacoonsJournalSink,
    mainWire,
    llm: llm as never,
    judgeRoute: ROUTE,
  });
  try {
    session.on((live, event) => mount.observe(live, event));
    seedRead(session, 1, 'c1', oversizedBody('RACE'));
    const command = mount.beginCremate(SESSION, 'marker-race', 'command-race');
    assert.ok(command !== null, 'the manual command registered while no pass runs');
    if (command === null) return;
    command.result.catch(() => {});
    const first = mount.runPrune(session);
    first.catch(() => {});
    await llm.opened;
    assert.equal(llm.calls.length, 1, 'the first pass sent its ask');
    const second = mount.runStep(session, { turn: 2, step: 1 }, undefined, 'marker-race');
    await flush();
    assert.equal(llm.calls.length, 1, 'the second boundary started no ask');
    assert.equal(kinds(journal, 'prune-plan').length, 1, 'one pass planned, not two');
    llm.release();
    await first;
    await second;
    assert.equal(llm.calls.length, 2, 'the second lane asked once the first one closed');
  } finally {
    llm.release();
    mount.abandonCremateWaits(SESSION, 'the race case released the command');
    await mount.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {  }
  }
});

async function settledWithin(result: Promise<CrematePassResult>,
  ms: number): Promise<CrematePassResult | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  try {
    return await Promise.race([result, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function busyRefusalJournaled(journal: JournalLine[], ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const busy = kinds(journal, 'prune-requested').some((line) => line['busy'] === true);
    if (busy) return;
    if (Date.now() > deadline) {
      throw new Error(`no busy prune-requested journal line within ${String(ms)} ms`);
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  }
}

test('ISSUE-1266: a command reaching a skipped boundary is answered busy at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-command-busy-'));
  const journal: JournalLine[] = [];
  const session = fakeSession(SESSION);
  const llm = gatedLlm();
  const mainWire = createMainWireCapture();
  mainWire.note({ sessionId: SESSION, ...HOST_MAIN });
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ floorBytes: 64, barBytes: 64,
      contextWindowTokens: 200_000, pruneThresholdTokens: 1_000_000 }),
    storage: resolveStorage({ root: dir }, dir),
    journal: (record => journal.push(record as unknown as JournalLine)) as RacoonsJournalSink,
    mainWire,
    llm: llm as never,
    judgeRoute: ROUTE,
  });
  try {
    session.on((live, event) => mount.observe(live, event));
    seedRead(session, 1, 'c1', oversizedBody('BUSY'));
    const command = mount.beginCremate(SESSION, 'marker-busy', 'command-busy');
    assert.ok(command !== null, 'the manual command registered while no pass runs');
    if (command === null) return;
    const first = mount.runPrune(session);
    first.catch(() => {});
    await llm.opened;
    assert.equal(llm.calls.length, 1, 'the first pass sent its ask');
    const second = mount.runStep(session, { turn: 2, step: 1 }, undefined, 'marker-busy');
    await busyRefusalJournaled(journal);
    const settled = await settledWithin(command.result, 10_000);
    assert.notEqual(settled, 'pending',
      'the skipped boundary settled the command instead of leaving it for a turn end');
    if (settled === 'pending') return;
    assert.deepEqual(cremateCardFor(settled), { kind: 'error', text: CREMATE_BUSY_TEXT },
      'the card is the busy answer the command already gives');
    assert.equal(kinds(journal, 'prune-requested').filter(line => line['busy'] === true).length,
      1, 'the skipped boundary journals the busy refusal');
    const whileOpen = llm.calls.length;
    assert.equal(whileOpen, 1, 'the skipped boundary started no ask');
    assert.equal(kinds(journal, 'prune-plan').length, 1, 'one pass planned, not two');
    llm.release();
    await first;
    await second;
    assert.equal(llm.calls.length, 2, 'the second lane asked once the first one closed');
  } finally {
    llm.release();
    mount.abandonCremateWaits(SESSION, 'the busy case released the command');
    await mount.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {  }
  }
});

runSuite('test/fork-race.test.ts');


