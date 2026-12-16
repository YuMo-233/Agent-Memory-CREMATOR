import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession, RacoonsJournalSink,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import type { MountJournal } from '../src/journal-kinds.js';

const ROUTE = { provider: 'a6', model: 'prune-model' };
const DISTINCT = `${'distinct line\n'.repeat(6)}`;


type Record_ = { kind: string; [field: string]: unknown };

function collector(): { records: Record_[]; sink: RacoonsJournalSink; journal: MountJournal } {
  const records: Record_[] = [];
  return {
    records,
    sink: record => { records.push({ ...record }); },
    journal: (kind, fields) => { records.push({ kind, ...fields }); },
  };
}

function fakeSession(id: string, seam: boolean): DshMountSession & {
  readonly log: DshMountEvent[];
} {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const session = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes }; },
    get log() { return log; },
    requestHeader: () => ({ config: ROUTE,
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }] }),
    eventAt: (seq: number) => log[seq],
    ...seam
      ? { deriveEventMessage: (event: DshMountEvent) => {
        const data = event.data as { message?: unknown; role?: string };
        return data.message ?? data;
      } }
      : {},
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      return event;
    },
  };
  return session as unknown as DshMountSession & { readonly log: DshMountEvent[] };
}

function seedRead(session: ReturnType<typeof fakeSession>): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('user/message', { content: [text('read small.txt')],
    source: { kind: 'user' }, role: 'user', id: 'user-1' }, { surfaceOp: 'append' });
  session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read',
    arguments: JSON.stringify({ file_path: 'small.txt' }) });
  session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant',
    source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [text('reading'), { type: 'tool-call', id: 'c1', name: 'read',
      arguments: JSON.stringify({ file_path: 'small.txt' }) }], id: 'asst-c1' } },
  { surfaceOp: 'append' });
  session.append('tool/result', { turn: 1, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
    content: [text(DISTINCT)], isError: false, id: 'result-c1' } },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1 });
}

function keepAll(askText: string): string {
  const answer: Record<string, unknown> = {};
  for (const line of askText.split('\n')) {
    const head = /^(\d+)\. \[/u.exec(line);
    if (head === null) continue;
    answer[head[1] as string] = { keeplines: [[1, 6]], summary: 'None' };
  }
  return JSON.stringify(answer);
}

function askTextOf(call: DshLlmStreamOptions | undefined): string {
  const last = call?.messages.at(-1) as
    { content?: readonly { text?: string }[] } | undefined;
  return (last?.content ?? []).map(block => block.text ?? '').join('');
}

function scriptedLlm(): { calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> } {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      const answer = keepAll(askTextOf(options));
      return (async function* emit(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'text-delta', index: 0, text: answer };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

async function passOver(seam: boolean): Promise<{
  readonly seedRecord: Record_ | undefined;
  readonly calls: DshLlmStreamOptions[];
  readonly mainObjects: readonly unknown[];
}> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-seed-prefix-'));
  const records = collector();
  const llm = scriptedLlm();
  const session = fakeSession(`s-seed-prefix-${seam ? 'seam' : 'rebuilt'}`, seam);
  seedRead(session);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
      episodeNoNewPathSteps: null, contextWindowTokens: 1_000_000 }),
    storage: resolveStorage(undefined), journal: records.sink, llm,
  });
  try {
    const entry = await mount.sessionFor(session.id, session);
    for (const event of session.log) mount.observe(session, event);
    mount.syncTranscript(entry, session);
    const mainObjects = (session.surface?.nodes ?? [])
      .map(seq => session.eventAt?.(seq))
      .map(event => (event === undefined ? null
        : seam ? (session.deriveEventMessage?.(event) ?? null) : null))
      .filter(message => message !== null);
    await mount.runPrune(session);
    return { seedRecord: records.records.find(record => record.kind === 'prune-seed'),
      calls: llm.calls, mainObjects };
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('a seed that rides the host\'s own records says so, and the first ask repeats them',
  async () => {
    const { seedRecord, calls, mainObjects } = await passOver(true);
    assert.ok(seedRecord !== undefined, 'the pass journaled its seed');
    const seedMessages = Number(seedRecord['messages']);
    assert.equal(seedRecord['rawPrefix'], seedMessages,
      'every seed message rides as a host record, so the ask can claim the prefix');
    assert.ok(mainObjects.length > 0, 'the surface projects at least one message');
    assert.equal(calls.length, 1, 'a clean answer needs no correction turn');
    const sent = (calls[0]?.messages ?? []) as readonly unknown[];
    for (let index = 0; index < mainObjects.length; index += 1) {
      assert.deepEqual(sent[index], mainObjects[index],
        `the first ask repeats main's own message ${String(index)} byte for byte`);
    }
  });

test('a seed with no host records records zero, and the ask re-renders', async () => {
  const { seedRecord, calls } = await passOver(false);
  assert.ok(seedRecord !== undefined, 'the pass journaled its seed');
  assert.equal(seedRecord['rawPrefix'], 0,
    'rebuilt wrappers are not host records, so the fork claims nothing');
  assert.equal(calls.length, 1, 'the pass still asks');
  const sent = (calls[0]?.messages ?? []) as readonly { role?: string }[];
  assert.ok(sent.length > 0, 'the ask reached the seam');
  assert.equal(sent.some(message => message.role === 'tool'), false,
    'a re-rendered seed sends its tool turn as a user turn, never as a host tool record');
});

runSuite('test/prune-seed-prefix.test.ts');