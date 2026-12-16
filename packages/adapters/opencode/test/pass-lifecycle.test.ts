
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import {
  CREMATE_RPC_DEFINITION, CREMATE_RPC_EVENT_APPLIED, CREMATE_RPC_EVENT_ENDED,
  CREMATE_RPC_EVENT_FAILED, CREMATE_RPC_EVENT_STARTED,
  CREMATE_RPC_METHOD_POLICY_GET, CREMATE_RPC_METHOD_POLICY_SET,
} from '../src/cremate-rpc.js';
import type {
  OpencodeHostEvent,
  OpencodeIdleHookInput, OpencodeMessage, OpencodePluginContext, OpencodeRpcRegistration,
  OpencodeSessionContext,
} from '../src/host.js';
import { createOpencodePlugin } from '../src/plugin.js';
import type { OpencodeJournalRecord } from '../src/plugin.js';
import {
  assistantMessage, sessionId, text, textResult, toolCall, toolMessage, toolResult, userMessage,
} from './fixtures.js';

const NOTE_RESULT = `# Note\n\n${'alpha-'.repeat(120)}\n`;
const OTHER_RESULT = `# Other\n\n${'bravo-'.repeat(120)}\n`;
const EXPECTED_BYTES = Buffer.byteLength(NOTE_RESULT, 'utf8')
  + Buffer.byteLength(OTHER_RESULT, 'utf8');
const TWO_REMOVALS = '{"1":{"forgetall":true,"summary":"alpha"}}\n'
  + '{"2":{"forgetall":true,"summary":"bravo"}}';

function twoUnitMessages(): OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('Read both notes.')]),
    assistantMessage('msg_a1', [
      text('Reading NOTES.md.'), toolCall('call_1', 'read', { filePath: 'NOTES.md' }),
    ]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult(NOTE_RESULT))]),
    assistantMessage('msg_a2', [
      text('Reading OTHER.md.'), toolCall('call_2', 'read', { filePath: 'OTHER.md' }),
    ]),
    toolMessage('msg_t2', [toolResult('call_2', 'read', textResult(OTHER_RESULT))]),
    assistantMessage('msg_a3', [text('Both notes say body.')]),
  ];
}

class EventStream {
  private readonly waiters: ((result: IteratorResult<OpencodeHostEvent>) => void)[] = [];
  private closed = false;
  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }
  [Symbol.asyncIterator](): AsyncIterator<OpencodeHostEvent> {
    return {
      next: () => this.closed
        ? Promise.resolve({ done: true as const, value: undefined })
        : new Promise(resolve => { this.waiters.push(resolve); }),
      return: async () => { this.close(); return { done: true as const, value: undefined }; },
    };
  }
}

type Emitted = { readonly name: string; readonly data: Readonly<Record<string, unknown>> };
type CremateReply = { readonly ok: boolean; readonly fired: boolean;
  readonly reason: string; readonly rows: number };
type PolicyReply = {
  readonly ok: boolean;
  readonly tiered: boolean;
  readonly autoPrune: boolean;
  readonly reason?: string;
  readonly windowTokens?: number;
  readonly t1BarTokens?: number;
  readonly storedPercent?: { readonly t1?: number; readonly t2?: number; readonly t3?: number };
  readonly effective?: { readonly t1?: number; readonly t2?: number; readonly t3?: number };
  readonly maxPercent: { readonly t1?: number; readonly t2?: number; readonly t3?: number };
};
interface FakeHost {
  readonly context: OpencodePluginContext;
  readonly emitted: Emitted[];
  readonly journal: OpencodeJournalRecord[];
  readonly stream: EventStream;
  definition: unknown;
  runContext(messages: OpencodeMessage[]): Promise<void>;
  cremate(input: unknown): Promise<CremateReply>;
  policy(method: string, input: unknown): Promise<PolicyReply>;
  rawPolicyHandler(method: string):
    ((input: unknown, context: unknown) => Promise<unknown>) | undefined;
}

function fakeHost(options: { readonly withEvents?: boolean; readonly reply?: string;
  readonly generate?: () => Promise<{ text: string }> } = {}) {
  const stream = new EventStream();
  const emitted: Emitted[] = [];
  const journal: OpencodeJournalRecord[] = [];
  let contextHook: ((input: OpencodeSessionContext) => Promise<void> | void) | null = null;
  let handler: ((input: unknown, context: unknown) => Promise<unknown>) | null = null;
  let policyHandlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {};
  const host: FakeHost = {
    emitted, journal, stream, definition: null,
    runContext: async (messages) => {
      assert.ok(contextHook !== null, 'the context hook registered');
      await contextHook({ sessionID: sessionId, messages, tools: {} });
    },
    cremate: async (input) => {
      assert.ok(handler !== null, 'the RPC handler registered');
      return await handler(input, {}) as CremateReply;
    },
    policy: async (method, input) => {
      const policyHandler = policyHandlers[method];
      assert.ok(policyHandler !== undefined, `${method} registered`);
      return await policyHandler(input, {}) as PolicyReply;
    },
    rawPolicyHandler: (method) => policyHandlers[method],
    context: {
      options: {},
      session: {
        hook: async (name: 'context' | 'compaction' | 'generate' | 'experimental.idle',
          callback: ((input: OpencodeSessionContext) => Promise<void> | void)
            | ((input: OpencodeIdleHookInput) => Promise<void> | void)) => {
          if (name === 'context') {
            contextHook = callback as (input: OpencodeSessionContext) => Promise<void> | void;
          }
          return {};
        },
        generate: options.generate ?? (async () => ({ text: options.reply ?? '{}' })),
      },
      tool: {
        transform: async (callback) => { await callback({ add: () => {} }); return {}; },
        hook: async () => ({}),
      },
      rpc: { register: async (definition, handlers): Promise<OpencodeRpcRegistration> => {
        host.definition = definition;
        handler = handlers['cremate'] ?? null;
        policyHandlers = handlers;
        if (options.withEvents === false) return {};
        return { events: { emit: async (name: string, data: Readonly<Record<string, unknown>>) => {
          emitted.push({ name, data });
        } } };
      } },
      event: { subscribe: () => stream },
    },
  };
  return host;
}

function eventNames(host: FakeHost): string[] {
  return host.emitted.map(event => event.name);
}

test('the definition declares the four lifecycle events with object payloads', () => {
  assert.deepEqual(Object.keys(CREMATE_RPC_DEFINITION.events),
    [CREMATE_RPC_EVENT_STARTED, CREMATE_RPC_EVENT_ENDED,
      CREMATE_RPC_EVENT_FAILED, CREMATE_RPC_EVENT_APPLIED]);
  for (const definition of Object.values(CREMATE_RPC_DEFINITION.events)) {
    const schema = definition.schema as { type?: unknown; required?: readonly unknown[] };
    assert.equal(schema.type, 'object', 'every payload is an object schema');
    assert.equal(schema.required?.[0], 'sessionID', 'every payload names the session');
  }
  const output = CREMATE_RPC_DEFINITION.methods.cremate.output;
  assert.deepEqual(Object.keys(output.properties), ['ok', 'fired', 'reason', 'rows']);
  assert.deepEqual(output.required, ['ok'], 'ok stays the only required output field');
});

test('a fired manual pass publishes started then ended', async () => {
  const host = fakeHost({ reply: TWO_REMOVALS });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000, pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    await host.runContext(twoUnitMessages());
    assert.deepEqual(eventNames(host), [], 'a step transform publishes no lifecycle event');
    assert.deepEqual(await host.cremate({ sessionID: sessionId }),
      { ok: true, fired: true, reason: 'table', rows: 2 });
    assert.deepEqual(eventNames(host), [CREMATE_RPC_EVENT_STARTED, CREMATE_RPC_EVENT_ENDED],
      'started precedes ended');
    assert.deepEqual(host.emitted[0]?.data, { sessionID: sessionId, trigger: 'manual' });
    assert.deepEqual(host.emitted[1]?.data,
      { sessionID: sessionId, fired: true, reason: 'table', rows: 2 });

    await host.cremate({ sessionID: sessionId });
    assert.deepEqual(host.emitted.at(-1),
      { name: CREMATE_RPC_EVENT_FAILED, data: { sessionID: sessionId, reason: 'claimed-unit' } });
    assert.equal(eventNames(host).filter(name => name === CREMATE_RPC_EVENT_STARTED).length, 1,
      'a refusal publishes no started');
  } finally { await cleanup(); host.stream.close(); }
});

test('a refusal publishes failed with its named reason and no started', async () => {
  const host = fakeHost();
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' }, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_u1', [text('Hello.')])]);
    assert.deepEqual(await host.cremate({ sessionID: sessionId }),
      { ok: true, fired: false, reason: 'ask-off', rows: 0 });
    assert.deepEqual(await host.cremate({ sessionID: 'ses_absent' }),
      { ok: true, fired: false, reason: 'no-session', rows: 0 });
    assert.deepEqual(host.emitted, [
      { name: CREMATE_RPC_EVENT_FAILED, data: { sessionID: sessionId, reason: 'ask-off' } },
      { name: CREMATE_RPC_EVENT_FAILED, data: { sessionID: 'ses_absent', reason: 'no-session' } },
    ], 'each refusal names its own reason');
  } finally { await cleanup(); host.stream.close(); }
});

test('an apply publishes applied once for new removals, never on a banked re-application',
  async () => {
    const host = fakeHost({ reply: TWO_REMOVALS });
    const cleanup = await createOpencodePlugin({
      storage: { databasePath: ':memory:' },
      contextWindowTokens: 400_000, pruneThresholdTokens: 100,
      askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
    }).setup(host.context);
    try {
      await host.runContext([userMessage('msg_install', [text('Session start.')])]);
      await host.runContext(twoUnitMessages());
      assert.equal((await host.cremate({ sessionID: sessionId })).fired, true);
      assert.deepEqual(eventNames(host), [CREMATE_RPC_EVENT_STARTED, CREMATE_RPC_EVENT_ENDED],
        'the fire itself applies nothing, so no applied event');

      await host.runContext(twoUnitMessages());
      const applied = host.emitted.filter(event => event.name === CREMATE_RPC_EVENT_APPLIED);
      assert.equal(applied.length, 1, 'the apply publishes exactly one applied event');
      assert.deepEqual(applied[0]?.data,
        { sessionID: sessionId, removals: 2, bytes: EXPECTED_BYTES },
        'the event counts the removed units and sums their byte lengths');

      await host.runContext(twoUnitMessages());
      assert.equal(host.journal.filter(record => record.kind === 'ask-apply'
        && record['banked'] === true).length >= 2, true,
      'the banked removal was re-applied on the rebuilt request');
      assert.equal(host.emitted.filter(event => event.name === CREMATE_RPC_EVENT_APPLIED).length,
        1, 'a banked re-application publishes no second applied event');
    } finally { await cleanup(); host.stream.close(); }
  });

test('an applied event carries the line share of a partial keep (ISSUE-1361)', async () => {
  const PARTIAL_RESULT = `${'alpha-'.repeat(120)}\nline two\nline three\nline four\nline five`;
  const PARTIAL_REMOVALS = '{"1":{"keeplines":[[1,2]],"summary":"keep the head"}}\n'
    + '{"2":{"forgetall":true,"summary":"bravo"}}';
  const messages = () => [
    userMessage('msg_u1', [text('Read both notes.')]),
    assistantMessage('msg_a1', [
      text('Reading NOTES.md.'), toolCall('call_1', 'read', { filePath: 'NOTES.md' }),
    ]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult(PARTIAL_RESULT))]),
    assistantMessage('msg_a2', [
      text('Reading OTHER.md.'), toolCall('call_2', 'read', { filePath: 'OTHER.md' }),
    ]),
    toolMessage('msg_t2', [toolResult('call_2', 'read', textResult(OTHER_RESULT))]),
    assistantMessage('msg_a3', [text('Both notes say body.')]),
  ];
  const host = fakeHost({ reply: PARTIAL_REMOVALS });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000, pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    await host.runContext(messages());
    assert.equal((await host.cremate({ sessionID: sessionId })).fired, true);

    await host.runContext(messages());
    const applied = host.emitted.filter(event => event.name === CREMATE_RPC_EVENT_APPLIED);
    assert.equal(applied.length, 1, 'the apply publishes exactly one applied event');
    assert.deepEqual(applied[0]?.data, {
      sessionID: sessionId,
      removals: 2,
      bytes: Buffer.byteLength(OTHER_RESULT, 'utf8'),
      keptLines: 2,
      droppedLines: 3,
    }, 'the partial keep reports its kept and dropped lines');
  } finally { await cleanup(); host.stream.close(); }
});

test('a host whose registration has no event channel still runs the pass', async () => {
  const host = fakeHost({ withEvents: false, reply: TWO_REMOVALS });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000, pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    await host.runContext(twoUnitMessages());
    assert.deepEqual(await host.cremate({ sessionID: sessionId }),
      { ok: true, fired: true, reason: 'table', rows: 2 },
      'a registration without events changes nothing');
    assert.deepEqual(host.emitted, [], 'nothing could be emitted, and nothing threw');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-926: a readable reply that keeps every row is no-fire, not fired', async () => {
  const host = fakeHost({ reply: '{"1":{"keepall":true}}\n{"2":{"keepall":true}}' });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000, pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    await host.runContext(twoUnitMessages());
    assert.deepEqual(await host.cremate({ sessionID: sessionId }),
      { ok: true, fired: false, reason: 'no-fire', rows: 2 },
      'a readable reply stored no removal, so the pass did not fire');
    assert.deepEqual(eventNames(host), [CREMATE_RPC_EVENT_STARTED, CREMATE_RPC_EVENT_ENDED],
      'the table ran, so the pass is still observable');
    assert.deepEqual(host.emitted.at(-1)?.data,
      { sessionID: sessionId, fired: false, reason: 'no-fire', rows: 2 });
    assert.equal(host.journal.filter(record => record.kind === 'cremate').at(-1)?.['fired'],
      false, 'the journal names a non-fire');
    assert.equal(host.emitted.filter(event => event.name === CREMATE_RPC_EVENT_APPLIED).length,
      0, 'nothing applies at the next step');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-926: a thrown ask is a named failure, not no-fire', async () => {
  const host = fakeHost({
    generate: async () => { throw new Error('host refused the ask'); },
  });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000, pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    await host.runContext(twoUnitMessages());
    assert.deepEqual(await host.cremate({ sessionID: sessionId }),
      { ok: true, fired: false, reason: 'ask-failed', rows: 2 },
      'a throw from the ask is a named failure');
    assert.deepEqual(host.emitted.at(-1), { name: CREMATE_RPC_EVENT_ENDED,
      data: { sessionID: sessionId, fired: false, reason: 'ask-failed', rows: 2 } });
    const failures = host.journal.filter(record => record.kind === 'ask-error'
      && record['origin'] === 'command');
    assert.equal(failures.at(-1)?.['stage'], 'generate', 'the journal names the failing stage');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-926: a timed-out ask is a named failure, not no-fire', async () => {
  const host = fakeHost({ generate: () => new Promise(() => {}) });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000, pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option', askTimeoutMs: 5,
    journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    await host.runContext(twoUnitMessages());
    assert.deepEqual(await host.cremate({ sessionID: sessionId }),
      { ok: true, fired: false, reason: 'ask-failed', rows: 2 },
      'a timeout is a named failure');
    const failures = host.journal.filter(record => record.kind === 'ask-error'
      && record['origin'] === 'command');
    assert.equal(failures.at(-1)?.['stage'], 'timeout', 'the journal names the timeout');
    assert.equal(host.journal.filter(record => record.kind === 'cremate').at(-1)?.['reason'],
      'ask-failed');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-927: a second /cremate while the first runs answers busy and emits no event',
  async () => {
    let release: (answer: { text: string }) => void = () => {};
    const host = fakeHost({
      generate: () => new Promise<{ text: string }>(resolve => { release = resolve; }),
    });
    const cleanup = await createOpencodePlugin({
      storage: { databasePath: ':memory:' },
      contextWindowTokens: 400_000, pruneThresholdTokens: 100,
      askGrammar: 'prune-two-option', journal: record => host.journal.push(record),
    }).setup(host.context);
    try {
      await host.runContext([userMessage('msg_install', [text('Session start.')])]);
      await host.runContext(twoUnitMessages());
      const first = host.cremate({ sessionID: sessionId });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(eventNames(host), [CREMATE_RPC_EVENT_STARTED],
        'the first pass started');

      assert.deepEqual(await host.cremate({ sessionID: sessionId }),
        { ok: true, fired: false, reason: 'busy', rows: 0 },
        'the second caller is refused as busy');
      assert.deepEqual(eventNames(host), [CREMATE_RPC_EVENT_STARTED],
        'the busy caller emits no event that would mark the first pass not running');
      assert.equal(host.journal.filter(record => record.kind === 'cremate').at(-1)?.['reason'],
        'busy', 'the busy refusal is named on the journal');

      release({ text: TWO_REMOVALS });
      assert.deepEqual(await first, { ok: true, fired: true, reason: 'table', rows: 2 },
        'the first pass runs to its own result');
      assert.deepEqual(eventNames(host), [CREMATE_RPC_EVENT_STARTED, CREMATE_RPC_EVENT_ENDED],
        'the first pass ends normally');

      const later = await host.cremate({ sessionID: sessionId });
      assert.equal(later.reason, 'claimed-unit', 'a later caller is admitted again');
    } finally { await cleanup(); host.stream.close(); }
  });

const TIERED_MOUNT = {
  storage: { databasePath: ':memory:' },
  contextWindowTokens: 400_000,
  tieredCompaction: true,
  askGrammar: 'prune-two-option',
} as const;

test('ISSUE-1192: policy.set writes one session and policy.get reads it back', async () => {
  const host = fakeHost();
  const cleanup = await createOpencodePlugin({
    ...TIERED_MOUNT, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    const before = await host.policy(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: sessionId });
    assert.equal(before.ok, true);
    assert.equal(before.tiered, true, 'the mount has a ladder');
    assert.equal(before.autoPrune, true);
    assert.equal(before.windowTokens, 400_000);
    assert.equal(before.t1BarTokens, 100_000, 'the answer carries the unclamped bar');
    assert.equal(before.storedPercent, undefined, 'no record means the mount decides');
    assert.equal(before.maxPercent.t3, 99,
      'ADR-0112: the T3 slider ceiling is the whole-percent ceiling, not the host point');

    const wrote = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t1Percent: 10 });
    assert.equal(wrote.ok, true);
    assert.deepEqual(wrote.storedPercent, { t1: 10 }, 'the record holds the share');
    assert.equal(wrote.effective?.t1, 40_000,
      'T1 fires at 10% of the window, independent of the tier line');

    const after = await host.policy(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: sessionId });
    assert.deepEqual(after.storedPercent, { t1: 10 });
    assert.equal(after.effective?.t1, wrote.effective?.t1);
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-1192: a refusal names its reason, keeps the record, and changes nothing', async () => {
  const host = fakeHost();
  const cleanup = await createOpencodePlugin({
    ...TIERED_MOUNT, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    const pristine = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t3Percent: 99 });
    assert.equal(pristine.ok, true, 'ADR-0112: a T3 above the host point is stored');
    assert.deepEqual(pristine.storedPercent, { t3: 99 });
    const aboveRange = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t3Percent: 100 });
    assert.equal(aboveRange.ok, false, '100 is outside the 10-99 range');
    assert.match(String(aboveRange.reason), /^t3Percent-invalid:/u);

    const zero = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t1Percent: 0 });
    assert.equal(zero.ok, false);
    assert.match(String(zero.reason), /^t1Percent-invalid:/u);

    const cleared = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t3Percent: null });
    assert.equal(cleared.ok, true, 'clearing the accepted T3 leaves an empty record');
    const still = await host.policy(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: sessionId });
    assert.equal(still.storedPercent, undefined, 'no refused draft was stored');

    const nameless = await host.policy(CREMATE_RPC_METHOD_POLICY_GET, {});
    assert.equal(nameless.ok, false);
    assert.equal(nameless.reason, 'no-session');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-1197: a named T2 50 above T3 40 is stored and reads back unchanged', async () => {
  const host = fakeHost();
  const cleanup = await createOpencodePlugin({
    ...TIERED_MOUNT, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    const crossed = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t2Percent: 50, t3Percent: 40 });
    assert.equal(crossed.ok, true, 'ADR-0112: T2 50 above T3 40 is a valid pair');
    assert.deepEqual(crossed.storedPercent, { t2: 50, t3: 40 },
      'the named pair is stored exactly as written');
    assert.equal(crossed.effective?.t2, 200_001, 'T2 is floor(0.50 × 400,000) + 1');
    assert.equal(crossed.effective?.t3, 160_000, 'T3 is ceil(0.40 × 400,000)');
    const readBack = await host.policy(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: sessionId });
    assert.deepEqual(readBack.storedPercent, { t2: 50, t3: 40 },
      'the inverted-looking pair reads back unchanged');
    assert.equal(readBack.effective?.t2, crossed.effective?.t2,
      'the effective T2 is not clamped to T3');
    const abovePoint = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, t3Percent: 90 });
    assert.equal(abovePoint.ok, true, 'ADR-0112: a T3 above the host point is stored');
    assert.deepEqual(abovePoint.storedPercent, { t2: 50, t3: 90 });
    assert.equal(abovePoint.effective?.t3, 360_000,
      'the effective T3 is ceil(0.90 × 400,000), not the host point');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-1192: Reset removes the record and the mount decides again', async () => {
  const host = fakeHost();
  const cleanup = await createOpencodePlugin({
    ...TIERED_MOUNT, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    const mountView = await host.policy(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: sessionId });
    await host.policy(CREMATE_RPC_METHOD_POLICY_SET, { sessionID: sessionId, t1Percent: 20 });
    const cleared = await host.policy(CREMATE_RPC_METHOD_POLICY_SET,
      { sessionID: sessionId, clear: true });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.storedPercent, undefined, 'Reset leaves no record');
    assert.equal(cleared.effective?.t1, mountView.effective?.t1,
      'the ladder is back to the mount config');
  } finally { await cleanup(); host.stream.close(); }
});

test('ISSUE-1192: a durable record survives a remount; a non-tiered mount refuses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-oc-policy-life-'));
  try {
    const first = fakeHost();
    const firstCleanup = await createOpencodePlugin({
      storage: { crematorStorageRoot: root },
      contextWindowTokens: 400_000, tieredCompaction: true,
      journal: record => first.journal.push(record),
    }).setup(first.context);
    try {
      const wrote = await first.policy(CREMATE_RPC_METHOD_POLICY_SET,
        { sessionID: sessionId, t1Percent: 20, autoPrune: false });
      assert.equal(wrote.ok, true);
      assert.equal(wrote.autoPrune, false, 'the switch is part of the record');
    } finally { await firstCleanup(); first.stream.close(); }

    const second = fakeHost();
    const secondCleanup = await createOpencodePlugin({
      storage: { crematorStorageRoot: root },
      contextWindowTokens: 400_000, tieredCompaction: true,
      journal: record => second.journal.push(record),
    }).setup(second.context);
    try {
      const remembered = await second.policy(CREMATE_RPC_METHOD_POLICY_GET,
        { sessionID: sessionId });
      assert.deepEqual(remembered.storedPercent, { t1: 20 },
        'a restart reads the session record back');
      assert.equal(remembered.autoPrune, false);
    } finally { await secondCleanup(); second.stream.close(); }

    const plain = fakeHost();
    const plainCleanup = await createOpencodePlugin({
      storage: { databasePath: ':memory:' },
      journal: record => plain.journal.push(record),
    }).setup(plain.context);
    try {
      const off = await plain.policy(CREMATE_RPC_METHOD_POLICY_SET,
        { sessionID: sessionId, t1Percent: 20 });
      assert.equal(off.tiered, false, 'no ladder is mounted');
      assert.equal(off.ok, false);
      assert.match(String(off.reason), /^tiered-off:/u);
    } finally { await plainCleanup(); plain.stream.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ISSUE-1199: the registered policy handlers return a Promise the host can .then', async () => {
  const host = fakeHost();
  const cleanup = await createOpencodePlugin({
    ...TIERED_MOUNT, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    await host.runContext([userMessage('msg_install', [text('Session start.')])]);
    const get = host.rawPolicyHandler(CREMATE_RPC_METHOD_POLICY_GET);
    const set = host.rawPolicyHandler(CREMATE_RPC_METHOD_POLICY_SET);
    assert.ok(get !== undefined && set !== undefined, 'both policy handlers are registered');
    const read = get({ sessionID: sessionId }, {});
    assert.equal(typeof (read as Promise<unknown>).then, 'function',
      'policy.get returns a Promise, not a plain object');
    const readValue = await read as PolicyReply;
    assert.equal(readValue.ok, true);
    const wrote = set({ sessionID: sessionId, t2Percent: 50, t3Percent: 40 }, {});
    assert.equal(typeof (wrote as Promise<unknown>).then, 'function',
      'policy.set returns a Promise, not a plain object');
    const wroteValue = await wrote as PolicyReply;
    assert.equal(wroteValue.ok, true);
    assert.deepEqual(wroteValue.storedPercent, { t2: 50, t3: 40 });
  } finally { await cleanup(); host.stream.close(); }
});

runSuite("packages/adapters/opencode/test/pass-lifecycle.test.ts");

