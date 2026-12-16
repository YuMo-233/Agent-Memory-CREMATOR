
import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { askWire } from '../src/llm-ask.js';
import { MAX_ASK_DEADLINE_MS } from '../src/llm-ask.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountEvent, DshMountSession,
} from '../src/plugin.js';

function stalledService(): DshLlmService {
  return {
    stream() {
      return (async function* stall(): AsyncGenerator<DshLlmChunk> {
        await new Promise(() => {});
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

test('ISSUE-425: an ask deadline beyond the platform timer range is refused by name at mount',
  () => {
    assert.equal(MAX_ASK_DEADLINE_MS, 2_147_483_647, 'the platform range is 2^31-1 ms');
    for (const value of [3_000_000_000, MAX_ASK_DEADLINE_MS + 1]) {
      assert.throws(() => resolvePluginConfig({ judgeTimeoutMs: value }),
        (error: unknown) => error instanceof Error
          && /judgeTimeoutMs/u.test(error.message)
          && /platform timer range/u.test(error.message),
        `judgeTimeoutMs ${String(value)} names the option and the range`);
    }
    assert.equal(resolvePluginConfig({ judgeTimeoutMs: MAX_ASK_DEADLINE_MS }).judgeTimeoutMs,
      MAX_ASK_DEADLINE_MS, 'the boundary value mounts unchanged');
    assert.equal(resolvePluginConfig({ judgeTimeoutMs: 0 }).judgeTimeoutMs, 0,
      '0 stays the deadline-off switch');
  });

test('ISSUE-425: the ask boundary refuses an out-of-range deadline instead of building a timer',
  { timeout: 2_000 }, async () => {
    const outcome = await askWire(stalledService(),
      { system: '', tools: [], messages: [] },
      { provider: 'a6', model: 'm', timeoutMs: 3_000_000_000 });
    assert.equal(outcome.status, 'refused', 'the ask refuses before streaming');
    if (outcome.status !== 'refused') return;
    assert.equal(outcome.reason, 'invalid-timeout',
      'the refusal is typed as an invalid timeout');
    assert.match(outcome.message, /platform timer range/u, 'the refusal names the range');
  });

const ROUTE = { provider: 'p', model: 'm' };

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  return {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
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
}

function stalledLlm(): { readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> } {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* stall(): AsyncGenerator<DshLlmChunk> {
        await new Promise(() => {});
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

const BODY = `${Array.from({ length: 40 }, (_, index) =>
  `BODY-${String(index + 1)} ${'x'.repeat(24)}`).join('\n')}\n`;

function landResult(session: FakeSession): void {
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('system/message', { turn: 1, step: 1,
    message: { role: 'system', content: [{ type: 'text', text: 'sys' }],
      source: { kind: 'system-prompt' }, id: 'sys-1' } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [{ type: 'text', text: 'read big.txt' }],
    source: { kind: 'user' }, role: 'user', id: 'user-1' }, { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn: 1, step: 1, callId: 'c1',
    name: 'read', arguments: JSON.stringify({ file_path: 'big.txt' }) }).seq;
  session.append('assistant/message', { turn: 1, step: 1,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'read',
        arguments: JSON.stringify({ file_path: 'big.txt' }) }], id: 'asst-c1' } },
  { surfaceOp: 'append' });
  session.append('tool/result', { turn: 1, step: 1,
    message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
      content: [{ type: 'text', text: BODY }], isError: false, id: 'result-c1' } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn: 1, step: 1 });
}

const MAIN_WIRE = {
  system: 'MAIN SYSTEM PROMPT',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read big.txt' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading it.' }] },
  ],
};

interface JournalLine { readonly kind: string; readonly [field: string]: unknown }

function mountWith(config: Parameters<typeof resolvePluginConfig>[0],
  llm: ReturnType<typeof stalledLlm>, journal: JournalLine[]) {
  return createRacoonsMount({
    config: resolvePluginConfig(config),
    storage: resolveStorage(undefined),
    journal: (record: JournalLine) => journal.push(record),
    llm: llm as never,
    judgeRoute: ROUTE,
  });
}

function cardKind(session: FakeSession): unknown {
  const done = session.log.filter(event => event.type === 'command/done');
  return done.length === 1 ? (done[0]?.data as { kind?: unknown }).kind : null;
}

test('ISSUE-405: the host pre-step signal aborts the prune ask promptly', { timeout: 5_000 },
  async () => {
    const session = fakeSession('s-prune-abort');
    const journal: JournalLine[] = [];
    const llm = stalledLlm();
    const mount = mountWith({ barBytes: 64, capBytes: 1 << 20,
      episodeNoNewPathSteps: null,
      contextWindowTokens: 1_000_000, judgeTimeoutMs: 0 }, llm, journal);
    const controller = new AbortController();
    try {
      mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
        model: ROUTE.model, ...MAIN_WIRE,
        messages: [...MAIN_WIRE.messages,
          { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
      landResult(session);
      for (const event of session.log) mount.observe(session, event);
      session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
        source: { kind: 'user' }, role: 'user', id: 'user-cremate' });
      for (const event of session.log) mount.observe(session, event);
      const started = Date.now();
      const running = mount.runStep(session, { turn: 1, step: 2 }, controller.signal);
      setTimeout(() => { controller.abort(); }, 20);
      await running;
      assert.ok(Date.now() - started < 2_000, 'the ask did not wait out a deadline');
      const skip = journal.filter(line => line.kind === 'prune-skip');
      assert.equal(skip.length, 1, 'the aborted prune send is journaled');
      assert.equal(skip[0]?.['reason'], 'aborted', 'the line names the abort');
      assert.equal(cardKind(session), 'error', 'the card settled');
    } finally {
      await mount.close();
    }
  });

runSuite("test/ask-deadline.test.ts");

