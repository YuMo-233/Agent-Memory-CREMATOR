import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type {
  Ledger, LedgerEntry, LedgerEvent, PreparableApplication, PreparedIntent, RecallRecord,
} from '@cremator/core';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { createRefusingLedger } from '../src/refusing-ledger.js';

const ROUTE = { provider: 'p', model: 'm' };
const BODY = `${Array.from({ length: 40 }, (_, index) =>
  `BODY-${String(index + 1)} ${'x'.repeat(24)}`).join('\n')}\n`;

interface FakeLlm {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
}

function fakeLlm(answer: string): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'text-delta', index: 0, text: answer.slice(0, 5) };
        yield { type: 'text-delta', index: 0, text: answer.slice(5) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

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

type Mount = ReturnType<typeof createRacoonsMount>;

function mountWith(ledger: Ledger, journal: JournalLine[], llm: FakeLlm): Mount {
  return createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
      episodeNoNewPathSteps: null, contextWindowTokens: 400_000 }),
    storage: resolveStorage(undefined),
    journal: record => journal.push(record),
    llm: llm as never,
    judgeRoute: ROUTE,
    openLedger: async () => ledger,
  });
}

function prepare(mount: Mount, session: FakeSession): void {
  landResult(session);
  for (const event of session.log) mount.observe(session, event);
  mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
    model: ROUTE.model, ...MAIN_WIRE,
    messages: [...MAIN_WIRE.messages,
      { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
}

class PendingLedger implements Ledger {
  private readonly sessionId: string;
  constructor(sessionId: string) { this.sessionId = sessionId; }
  async prepare(_application: PreparableApplication): Promise<PreparedIntent> {
    throw new Error('the precheck must not prepare');
  }
  async append(_event: LedgerEvent): Promise<LedgerEntry> {
    throw new Error('the precheck must not append');
  }
  async *events(sessionId: string): AsyncIterable<LedgerEntry> {
    if (sessionId !== this.sessionId) return;
    yield { sequence: 1, event: { kind: 'prepared', sessionId,
      eventKey: 'engine-prepared:ip', atMs: 1, intentId: 'ip',
      applicationSha256: 'a'.repeat(64) } as LedgerEvent };
  }
  async recall(_id: string): Promise<RecallRecord> {
    throw new Error('nothing is banked');
  }
  async close(): Promise<void> {}
}

class RefusedValidationLedger implements Ledger {
  private readonly sessionId: string;
  constructor(sessionId: string) { this.sessionId = sessionId; }
  async prepare(_application: PreparableApplication): Promise<PreparedIntent> {
    throw new Error('the precheck must not prepare');
  }
  async append(_event: LedgerEvent): Promise<LedgerEntry> {
    throw new Error('the precheck must not append');
  }
  async *events(sessionId: string): AsyncIterable<LedgerEntry> {
    if (sessionId !== this.sessionId) return;
    yield { sequence: 1, event: { kind: 'validation', sessionId,
      eventKey: 'prime:validation', atMs: 1, eventId: 'prime', ok: false, issues: [] } as LedgerEvent };
  }
  async recall(_id: string): Promise<RecallRecord> {
    throw new Error('nothing is banked');
  }
  async close(): Promise<void> {}
}

async function assertStandsDown(params: {
  readonly id: string;
  readonly ledger: Ledger;
  readonly reason: string;
}): Promise<void> {
  const journal: JournalLine[] = [];
  const llm = fakeLlm('{"1":{"forgetall":"an old read"}}');
  const mount = mountWith(params.ledger, journal, llm);
  try {
    const session = fakeSession(params.id);
    prepare(mount, session);
    const outcome = await mount.runPrune(session);
    assert.equal(outcome, null, 'the standdown pass claims nothing');
    assert.equal(llm.calls.length, 0, `${params.reason}: no host request left the seam`);
    assert.equal(journal.some(line => line.kind === 'prune-plan'), false,
      `${params.reason}: the guard ran before the pass planned`);
    const off = journal.filter(line => line.kind === 'prune-off');
    assert.equal(off.length, 1, `${params.reason}: one named standdown line`);
    assert.equal(off[0]?.['reason'], params.reason, `${params.reason}: the reason is named`);
    const again = await mount.runPrune(session);
    assert.equal(again, null, `${params.reason}: the later pass also does nothing`);
    assert.equal(journal.filter(line => line.kind === 'prune-off').length, 2,
      `${params.reason}: the later pass still runs and says why`);
    assert.equal(llm.calls.length, 0, `${params.reason}: still no request`);
  } finally {
    await mount.close();
  }
}

test('a refusing ledger stands the paid prune ask down before it is sent', async () => {
  const ledger = createRefusingLedger({ code: 'open-failed', path: null,
    message: 'the ledger could not open' });
  await assertStandsDown({ id: 's-prune-refusing', ledger, reason: 'ledger-unavailable' });
});

test('a recovery-pending ledger stands the paid prune ask down before it is sent', async () => {
  const ledger = new PendingLedger('s-prune-recovery');
  await assertStandsDown({ id: 's-prune-recovery', ledger, reason: 'recovery-pending' });
});

test('a refused validation row does not stand the paid prune ask down', async () => {
  const journal: JournalLine[] = [];
  const llm = fakeLlm('{"1":{"forgetall":"an old read"}}');
  const mount = mountWith(new RefusedValidationLedger('s-prune-refused'), journal, llm);
  try {
    const session = fakeSession('s-prune-refused');
    prepare(mount, session);
    await mount.runPrune(session);
    assert.ok(llm.calls.length > 0, 'the ask runs as usual');
    const standdownReasons = journal.filter(line => line.kind === 'prune-off')
      .map(line => line['reason']);
    assert.equal(standdownReasons.includes('ledger-unavailable'), false,
      'a refused answer is not a ledger standdown');
    assert.equal(standdownReasons.includes('recovery-pending'), false,
      'a refused answer is not a recovery standdown');
  } finally {
    await mount.close();
  }
});

runSuite("test/prune-health.test.ts");

