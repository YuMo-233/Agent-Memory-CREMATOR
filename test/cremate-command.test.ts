import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import {
  CREMATE_BUSY_TEXT, CREMATE_COMMAND_NAME,
  CREMATE_FAILED_PREFIX, CREMATE_MESSAGE_SOURCE, CREMATE_NO_SESSION,
  CREMATE_QUEUED_TEXT, cremateCardFor,
  cremateMarkerOf, createCremateCommand, CREMATE_T2_COMMAND_DESCRIPTION,
  CREMATE_T2_COMMAND_NAME, CREMATE_T2_TURN_TEXT, CREMATE_TURN_TEXT, MANUAL_T1_LABEL,
  MANUAL_T2_LABEL, manualFoldSkipText,
} from '../src/cremate-command.js';
import type {
  CremateFailureCode, CremateMarker, CrematePassResult, CremateWait, DshCommand,
} from '../src/cremate-command.js';
import {
  createRacoonsMount, createRacoonsPlugin, resolvePluginConfig, resolveStorage,
} from '../src/plugin.js';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountContext, DshMountEvent, DshMountSession,
} from '../src/plugin.js';

function fakeSession(id: string, seq?: number): DshMountSession {
  return {
    id,
    ...(seq === undefined ? {} : { seq }),
  } as unknown as DshMountSession;
}

function deferredWait(): {
  wait: CremateWait;
  settle(result: CrematePassResult): void;
  reject(error: unknown): void;
  abandons: string[];
} {
  let resolveResult!: (result: CrematePassResult) => void;
  let rejectResult!: (error: unknown) => void;
  const abandons: string[] = [];
  return {
    wait: {
      result: new Promise<CrematePassResult>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      }),
      abandon: (message: string) => { abandons.push(message); },
    },
    settle(next) { resolveResult(next); },
    reject(error) { rejectResult(error); },
    abandons,
  };
}

const REMOVABLE = `${'y'.repeat(63)}\n`.repeat(100);
const DISTINCT = `${'distinct line\n'.repeat(6)}`;

function estimateMessage(message: unknown): number {
  return Math.ceil(JSON.stringify(message).length / 4);
}

function pruneSession(id: string, refuse?: (type: string) => boolean): DshMountSession & {
  readonly log: DshMountEvent[];
  readonly surfaceNodes: number[];
} {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  return {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes }; },
    get log() { return log; },
    get surfaceNodes() { return surfaceNodes; },
    requestHeader: () => ({ config: { provider: 'a6', model: 'prune-model' } }),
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
      if (refuse?.(type) === true) throw new Error(`the host refused ${type}`);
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

function seedPassRead(session: ReturnType<typeof pruneSession>, params: {
  turn: number; callId: string; target: string; body: string;
}): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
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
    content: [text(params.body)], isError: false, id: `result-${params.callId}` } },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: params.turn, step: 1 });
  session.append('turn/end', { turn: params.turn });
}

function seedPassFixture(session: ReturnType<typeof pruneSession>): void {
  seedPassRead(session, { turn: 1, callId: 'c1', target: 'one.txt', body: REMOVABLE });
  seedPassRead(session, { turn: 2, callId: 'c2', target: 'two.txt', body: REMOVABLE });
  seedPassRead(session, { turn: 3, callId: 'c3', target: 'small.txt', body: DISTINCT });
}

function silentLlm(): {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
} {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* silent(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

test('the /cremate command rejects extra text before opening anything', async () => {
  const begins: unknown[] = [];
  const followups: unknown[] = [];
  const cancels: unknown[] = [];
  const command = createCremateCommand({
    begin: (...args) => { begins.push(args); return deferredWait().wait; },
    cancel: (...args) => { cancels.push(args); },
  });
  const agent = {
    session: fakeSession('session-usage'),
    followup: (message: unknown) => { followups.push(message); },
  };
  assert.deepEqual(await command.handler({ rawInput: ' please ', agent }),
    { kind: 'error', text: 'Use /cremate with no extra text.' });
  assert.deepEqual(await command.handler({ rawInput: 'please' }),
    { kind: 'error', text: 'Use /cremate with no extra text.' },
    'the usage card wins over the no-session card');
  assert.equal(begins.length, 0, 'no request is recorded');
  assert.equal(followups.length, 0, 'no turn is opened');
  assert.equal(cancels.length, 0, 'nothing was recorded, so nothing is dropped');
});

test('the /cremate command opens one marker turn and returns the queued card at once', async () => {
  const hand = deferredWait();
  const begins: { sessionId: string; messageId: string; commandId: string | undefined }[] = [];
  const followups: unknown[] = [];
  const command = createCremateCommand({
    begin: (sessionId, messageId, commandId) => {
      begins.push({ sessionId, messageId, commandId });
      return hand.wait;
    },
    cancel: () => {},
  });
  assert.equal(command.name, 'cremate');
  assert.equal(typeof command.handler, 'function');

  const card = await command.handler({
    rawInput: '   ',
    commandId: 'command-1',
    agent: {
      session: fakeSession('session-command-1', 11),
      followup: (message) => { followups.push(message); },
    },
  });
  assert.deepEqual(card, { kind: 'success', text: CREMATE_QUEUED_TEXT },
    'the command reports the queued marker, never waits for its pass');
  assert.deepEqual(hand.abandons, [], 'the queued request is not abandoned');

  assert.equal(begins.length, 1);
  assert.equal(begins[0]?.sessionId, 'session-command-1');
  assert.equal(begins[0]?.commandId, 'command-1');
  assert.equal(followups.length, 1, 'one turn is opened');
  const message = followups[0] as {
    id?: string; role?: string; content?: { type?: string; text?: string }[];
    source?: { kind?: string; commandId?: string };
  };
  assert.equal(message.id, begins[0]?.messageId, 'the turn carries the request\'s marker id');
  assert.equal(message.role, 'user');
  assert.equal(message.source?.kind, CREMATE_MESSAGE_SOURCE,
    'the marker is CREMATOR-attributed, not a typed /cremate message');
  assert.equal(message.source?.commandId, 'command-1',
    'the marker names the command, as native compaction names sourceCommandId');
  assert.notEqual(message.content?.[0]?.text, '/cremate',
    'the typed /cremate trigger must never see this message');
});

test('a busy begin returns the busy card and opens no turn', async () => {
  const followups: unknown[] = [];
  const cancels: unknown[] = [];
  const command = createCremateCommand({
    begin: () => null,
    cancel: (...args) => { cancels.push(args); },
  });
  assert.deepEqual(await command.handler({
    commandId: 'command-busy',
    agent: {
      session: fakeSession('session-busy'),
      followup: (message) => { followups.push(message); },
    },
  }), { kind: 'error', text: CREMATE_BUSY_TEXT });
  assert.equal(followups.length, 0, 'the busy card opens no marker turn');
  assert.equal(cancels.length, 0, 'no request was recorded, so none is dropped');
});

  test('ISSUE-1087: a halted ask whose L1 removal landed does not card as nothing removed',
    async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-card-1087-'));
    const records: { kind: string; [field: string]: unknown }[] = [];
    const session = pruneSession('session-card-1087');
    seedPassFixture(session);
    const llm = silentLlm();
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ barBytes: 64, contextWindowTokens: 1_000_000,
        episodeNoNewPathSteps: null }),
      storage: resolveStorage({ root }, root),
      journal: (record) => { records.push({ ...record }); },
      llm, estimateMessage,
    });
    try {
      const entry = await mount.sessionFor(session.id, session);
      for (const event of session.log) mount.observe(session, event);
      mount.syncTranscript(entry, session);
      const wait = mount.beginCremate(session.id, 'marker-1087', 'command-1087');
      assert.ok(wait !== null, 'the command request is registered');
      await mount.runStep(session, { turn: 4, step: 1 },
        new AbortController().signal, 'marker-1087');
      const result = await wait.result;
      assert.equal(result.status, 'finished',
        `the card reports the landed removal: ${JSON.stringify(result)}`);
      assert.equal(result.removed, 1, 'the halted-ask pass applied its L1 removal');
      const card = cremateCardFor(result);
      assert.equal(card.kind, 'success', 'a landed removal is not a failure card');
      assert.match(card.text, /^Cremation finished; 1 result removed, \d+ bytes removed\.$/);
      assert.equal(card.text.includes('nothing was removed'), false,
        'the card never claims nothing was removed');
      const applied = records.find(record => record['kind'] === 'prune-apply');
      assert.equal(applied?.['status'], 'applied', 'the apply leg landed');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('the /cremate handler returns queued at once and the claimed marker turn still runs the pass',
  async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-command-queued-'));
  const records: { kind: string; [field: string]: unknown }[] = [];
  const session = pruneSession('session-command-queued');
  seedPassFixture(session);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64, contextWindowTokens: 1_000_000,
      episodeNoNewPathSteps: null }),
    storage: resolveStorage({ root }, root),
    journal: (record) => { records.push({ ...record }); },
    llm: silentLlm(), estimateMessage,
  });
  try {
    const entry = await mount.sessionFor(session.id, session);
    for (const event of session.log) mount.observe(session, event);
    mount.syncTranscript(entry, session);
    const began: { wait: CremateWait | null } = { wait: null };
    const command = createCremateCommand({
      begin: (sessionId, messageId, commandId) =>
        (began.wait = mount.beginCremate(sessionId, messageId, commandId)),
      cancel: (sessionId, messageId, message) => {
        mount.cancelCremate(sessionId, messageId, message);
      },
    });
    const markers: { id: string }[] = [];
    const card = await command.handler({
      agent: { session, followup: (message) => {
        markers.push(message as { id: string });
      } },
    });
    assert.deepEqual(card, { kind: 'success', text: CREMATE_QUEUED_TEXT },
      "the command returns the queued card, not the pass's card");
    assert.equal(markers.length, 1, 'one marker turn is queued');
    assert.equal(session.log.filter(event => event.type === 'turn/start').length, 3,
      'the command opened no turn of its own');
    const wait = began.wait;
    assert.ok(wait !== null, 'the request is registered');
    await mount.runStep(session, { turn: 4, step: 1 },
      new AbortController().signal, markers[0]?.id);
    const result = await wait.result;
    assert.equal(result.status, 'finished',
      `the claimed marker turn ran the pass: ${JSON.stringify(result)}`);
    assert.equal(result.removed, 1, 'the claimed turn applied the pass');
    const applied = records.find(record => record['kind'] === 'prune-apply');
    assert.equal(applied?.['status'], 'applied', 'the pass recorded its own outcome');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function seedTieredTurn(session: ReturnType<typeof pruneSession>, turn: number,
  body: string): void {
  const callId = `tier-call-${String(turn)}`;
  const args = JSON.stringify({ file_path: `src/tier-${String(turn)}.ts` });
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('user/message', { content: [{ type: 'text', text: `Read tier ${String(turn)}` }],
    source: { kind: 'user' }, role: 'user', id: `tier-user-${String(turn)}` },
  { surfaceOp: 'append' });
  session.append('assistant/message', { turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [{ type: 'reasoning', text: `Plan for tier ${String(turn)}` },
      { type: 'tool-call', id: callId, name: 'read', arguments: args }],
    id: `tier-asst-${String(turn)}` } }, { surfaceOp: 'append' });
  session.append('tool/call', { turn, step: 1, callId, name: 'read', arguments: args });
  session.append('tool/result', { turn, step: 1, message: {
    role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
    content: [{ type: 'text', text: body }], isError: false,
    id: `tier-result-${String(turn)}` } }, { surfaceOp: 'append' });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn });
}

function seedTieredSession(session: ReturnType<typeof pruneSession>, turns: number): void {
  session.append('system/message', { message: { role: 'system', id: 'tier-system',
    content: [{ type: 'text', text: 'System instructions for the tiered press.' }],
    source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' });
  for (let turn = 1; turn <= turns; turn += 1) {
    seedTieredTurn(session, turn, 'tier body line'.repeat(120));
  }
}

function summaryLlm(): { stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> } {
  return {
    stream() {
      return (async function* summary(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'text-delta', index: 0, text: 'The early history in one paragraph.' };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function summaryCountBehind(session: ReturnType<typeof pruneSession>,
  replacementTokenCount: number): number {
  let total = replacementTokenCount;
  for (const seq of session.surfaceNodes.slice(2)) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    const message = session.deriveEventMessage?.(event);
    if (message === null || message === undefined) continue;
    total += estimateMessage(message);
  }
  return total;
}

test("ISSUE-1447: a summarized press prices the card on the fold card's population and meter",
  async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-card-1447-'));
  const records: { kind: string; [field: string]: unknown }[] = [];
  const session = pruneSession('session-card-1447', type => type === 'compaction/start');
  seedTieredSession(session, 4);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 1_000_000, contextWindowTokens: 1_000_000,
      episodeNoNewPathSteps: null,
      tieredCompaction: { enabled: true, keepReasoningTurns: 1 } }),
    storage: resolveStorage({ root }, root),
    journal: (record) => { records.push({ ...record }); },
    llm: summaryLlm(), estimateMessage,
  });
  try {
    const entry = await mount.sessionFor(session.id, session);
    for (const event of session.log) mount.observe(session, event);
    mount.syncTranscript(entry, session);
    entry.billedPromptTokens = 10_000;
    const wait = mount.beginCremate(session.id, 'marker-1447', 'command-1447');
    assert.ok(wait !== null, 'the press is registered');
    await mount.runStep(session, { turn: 5, step: 1 },
      new AbortController().signal, 'marker-1447', 't2');
    const result = await wait.result;
    assert.equal(result.status, 'summarized',
      `the refused fold runs tier 3: ${JSON.stringify(result)}`);
    if (result.status !== 'summarized') return;
    const row = records.find(record => record.kind === 't3-summarized');
    assert.notEqual(row, undefined, 'the summary wrote its own row');
    const price = Number(row?.['shadowedTokenCount']) - Number(row?.['replacementTokenCount']);
    const count = summaryCountBehind(session, Number(row?.['replacementTokenCount']));
    assert.ok(price > 0, 'the summary removes more than its text adds');
    assert.ok(count > Number(row?.['replacementTokenCount']), 'kept rows stand behind the summary text');
    assert.equal(result.postTokens, count,
      'the depth is the whole chat behind the summary, on the fold card counter');
    assert.equal(result.savedTokens, price, 'the saving is the summary price');
    assert.notEqual(result.savedTokens, Math.max(0, 10_000 - result.postTokens),
      'the card never subtracts the local estimate from the billed row');
    assert.equal(result.deferredHostReading, false, 'a host reading stood before the press');
    const card = cremateCardFor(result);
    assert.equal(card.kind, 'success');
    assert.match(card.text, /tier 3 replaced the early history with its summary/u);
    assert.match(card.text, /counted by CREMATOR itself when the summary was written/u);
    assert.match(card.text, /the early history it replaced, less the summary text/u);
    assert.doesNotMatch(card.text, /chat's depth before the summary/u);
    assert.doesNotMatch(card.text, /next turn/u);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ISSUE-1447: a summarized press with no host reading states the deferral",
  async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-card-1447-deferred-'));
  const records: { kind: string; [field: string]: unknown }[] = [];
  const session = pruneSession('session-card-1447-deferred',
    type => type === 'compaction/start');
  seedTieredSession(session, 4);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 1_000_000, contextWindowTokens: 1_000_000,
      episodeNoNewPathSteps: null,
      tieredCompaction: { enabled: true, keepReasoningTurns: 1 } }),
    storage: resolveStorage({ root }, root),
    journal: (record) => { records.push({ ...record }); },
    llm: summaryLlm(), estimateMessage,
  });
  try {
    const entry = await mount.sessionFor(session.id, session);
    for (const event of session.log) mount.observe(session, event);
    mount.syncTranscript(entry, session);
    assert.equal(entry.billedPromptTokens, null, 'no host reading stands before the press');
    const wait = mount.beginCremate(session.id, 'marker-1447-deferred', 'command-1447-deferred');
    assert.ok(wait !== null, 'the press is registered');
    await mount.runStep(session, { turn: 5, step: 1 },
      new AbortController().signal, 'marker-1447-deferred', 't2');
    const result = await wait.result;
    assert.equal(result.status, 'summarized',
      `the refused fold runs tier 3: ${JSON.stringify(result)}`);
    if (result.status !== 'summarized') return;
    const row = records.find(record => record.kind === 't3-summarized');
    assert.notEqual(row, undefined, 'the summary wrote its own row');
    const price = Number(row?.['shadowedTokenCount']) - Number(row?.['replacementTokenCount']);
    const count = summaryCountBehind(session, Number(row?.['replacementTokenCount']));
    assert.equal(result.deferredHostReading, true, 'the card knows no host reading stood');
    assert.equal(result.postTokens, count, 'the depth is still the counted whole chat');
    assert.equal(result.savedTokens, price, 'the saving is still the summary price');
    const card = cremateCardFor(result);
    assert.match(card.text, /with no host reading standing before the press/u);
    assert.match(card.text, /the host's own count arrives with the next turn/u);
    assert.doesNotMatch(card.text, /chat's depth before the summary/u);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the /cremate command refuses an invocation with no live session', async () => {
  let begun = false;
  const command = createCremateCommand({
    begin: () => { begun = true; return deferredWait().wait; },
    cancel: () => {},
  });
  assert.deepEqual(await command.handler({}), { kind: 'error', text: CREMATE_NO_SESSION });
  assert.equal(begun, false, 'no request is recorded without a session');
});

test('a throwing followup returns a named error card and cancels the request', async () => {
  const hand = deferredWait();
  const cancels: { sessionId: string; messageId: string; message: string }[] = [];
  let started = '';
  const command = createCremateCommand({
    begin: (_sessionId, messageId) => { started = messageId; return hand.wait; },
    cancel: (sessionId, messageId, message) => { cancels.push({ sessionId, messageId, message }); },
  });
  assert.deepEqual(await command.handler({
    agent: {
      session: fakeSession('session-command-3'),
      followup: () => { throw new Error('host followup failed'); },
    },
  }), { kind: 'error',
    text: `${CREMATE_FAILED_PREFIX}could not open the cremation turn: host followup failed` });
  assert.deepEqual(cancels, [{ sessionId: 'session-command-3', messageId: started,
    message: 'could not open the cremation turn: host followup failed' }]);
});

test('the mount records one prune request per session, however it arrives', async () => {
  const records: { kind: string; [field: string]: unknown }[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig(undefined),
    storage: resolveStorage(undefined),
    journal: (record) => { records.push(record); },
  });
  try {
    mount.requestPrune('session-command-4', 3);
    mount.requestPrune('session-command-4', 4);
    const requests = records.filter(record => record.kind === 'prune-requested');
    assert.equal(requests.length, 1, 'a second request for a waiting session is a no-op');
    assert.equal(requests[0]?.['sessionId'], 'session-command-4');
    mount.requestPrune('session-command-5', 5);
    assert.equal(records.filter(record => record.kind === 'prune-requested').length, 2,
      'a different session is its own request');
  } finally {
    await mount.close();
  }
});

test('plugin apply registers /cremate and unload removes it', async () => {
  const registered: DshCommand[] = [];
  let unregistered = 0;
  const cleanups: (() => unknown)[] = [];
  const root = mkdtempSync(join(tmpdir(), 'cremator-command-'));
  const ctx = {
    on: () => () => {},
    effect: (register: () => (() => unknown) | void) => {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    commands: {
      register(command: DshCommand) {
        registered.push(command);
        return () => { unregistered += 1; };
      },
    },
  } as unknown as DshMountContext;
  try {
    const plugin = createRacoonsPlugin({ journal: () => {} });
    await plugin.apply(ctx, { crematorStorageRoot: root });
    assert.equal(registered.length, 2, 'the host registry receives both manual commands');
    assert.deepEqual(registered.map(command => command.name).sort(),
      [CREMATE_COMMAND_NAME, CREMATE_T2_COMMAND_NAME].sort());
  } finally {
    for (const cleanup of cleanups) await cleanup();
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(unregistered, 2, 'unload disposes both command registrations');
});
test('plugin apply rolls back a partial command registration and can retry the pair', async () => {
  const registered = new Map<string, DshCommand>();
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const cleanups: (() => unknown)[] = [];
  const root = mkdtempSync(join(tmpdir(), 'cremator-command-rollback-'));
  let attempts = 0;
  let disposed = 0;
  const ctx = {
    on(event: string, listener: (...args: never[]) => unknown) {
      const entries = listeners.get(event) ?? [];
      entries.push(listener as (...args: unknown[]) => unknown);
      listeners.set(event, entries);
      return () => {};
    },
    effect: (register: () => (() => unknown) | void) => {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    commands: {
      register(command: DshCommand) {
        attempts += 1;
        if (attempts === 2) throw new Error('second command refused');
        registered.set(command.name, command);
        return () => { registered.delete(command.name); disposed += 1; };
      },
      list: () => [...registered.values()],
    },
  } as unknown as DshMountContext;
  try {
    const plugin = createRacoonsPlugin({ journal: () => {} });
    await plugin.apply(ctx, { crematorStorageRoot: root });
    assert.equal(registered.size, 0, 'the first command is rolled back after the second is refused');

    const agent = { session: fakeSession('session-command-retry') };
    await listeners.get('agent/pre-step')?.[0]?.({ agent }, () => {});
    listeners.get('commands/change')?.[0]?.();
    assert.equal(attempts, 4, 'a later refresh retries both commands');
    assert.deepEqual([...registered.keys()].sort(),
      [CREMATE_COMMAND_NAME, CREMATE_T2_COMMAND_NAME].sort());
  } finally {
    for (const cleanup of cleanups) await cleanup();
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(registered.size, 0, 'unload removes the retried command pair');
  assert.equal(disposed, 3, 'rollback and unload dispose every successful registration');
});

test('forced command refresh rolls back a partial replacement', async () => {
  const registered = new Map<string, DshCommand>();
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const cleanups: (() => unknown)[] = [];
  const root = mkdtempSync(join(tmpdir(), 'cremator-command-refresh-'));
  let attempts = 0;
  let disposed = 0;
  const ctx = {
    on(event: string, listener: (...args: never[]) => unknown) {
      const entries = listeners.get(event) ?? [];
      entries.push(listener as (...args: unknown[]) => unknown);
      listeners.set(event, entries);
      return () => {};
    },
    effect: (register: () => (() => unknown) | void) => {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    commands: {
      register(command: DshCommand) {
        attempts += 1;
        if (attempts === 4) throw new Error('second refreshed command refused');
        registered.set(command.name, command);
        return () => { registered.delete(command.name); disposed += 1; };
      },
      list: () => [...registered.values()],
    },
  } as unknown as DshMountContext;
  try {
    const plugin = createRacoonsPlugin({ journal: () => {} });
    await plugin.apply(ctx, { crematorStorageRoot: root });
    assert.equal(registered.size, 2, 'initial setup registers both commands');

    const agent = {};
    await listeners.get('agent/pre-step')?.[0]?.({ agent }, () => {});
    await listeners.get('session/event')?.[0]?.(fakeSession('s-command-refresh'),
      { type: 'permission/preset' } as DshMountEvent);
    assert.equal(registered.size, 0, 'the old set and the partial replacement are removed');
  } finally {
    for (const cleanup of cleanups) await cleanup();
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(disposed, 3, 'refresh and rollback dispose every successful registration');
});


runSuite("test/cremate-command.test.ts");


test('a tier-2 marker names its rung and every other marker stays tier 1', () => {
  const marker = (text: string): CremateMarker | undefined => cremateMarkerOf([{
    id: 'm-1', role: 'user', content: [{ type: 'text', text }],
    source: { kind: CREMATE_MESSAGE_SOURCE },
  }]);
  assert.equal(marker(CREMATE_TURN_TEXT)?.tier, 't1');
  assert.equal(marker(CREMATE_T2_TURN_TEXT)?.tier, 't2');
});

test('the tier-2 command opens a fold marker turn and returns the queued card at once', async () => {
  const wait = deferredWait();
  let text = '';
  const command = createCremateCommand({ tier: 't2',
    begin: () => wait.wait, cancel: () => {} });
  const card = await command.handler({
    agent: { session: fakeSession('s-fold'), followup: (message: unknown) => {
      const record = message as { readonly content?: { readonly text?: string }[] };
      text = record.content?.[0]?.text ?? '';
    } },
  });
  assert.equal(text, CREMATE_T2_TURN_TEXT, 'the marker names the fold rung');
  assert.deepEqual(card, { kind: 'success', text: CREMATE_QUEUED_TEXT },
    'the fold itself runs in the marker turn, not in the command handler');
});

test('ISSUE-1310: a fold card prints the depth counted when the fold was written, no wait and never 0', () => {
  const card = cremateCardFor({ status: 'folded', postTokens: 61_000, savedTokens: 202_000,
    countSource: 'host-meter' });
  assert.equal(card.kind, 'success');
  assert.match(card.text, /Cremation folded/);
  assert.match(card.text, /61000 tokens now in the whole chat/u);
  assert.match(card.text, /the fold text plus everything kept after it, the preserved tail included/);
  assert.match(card.text, /counted by CREMATOR itself when the fold was written/u);
  assert.doesNotMatch(card.text, /next turn|\b0 tokens/u, 'no wait and no zero');
  assert.match(card.text, /202000 tokens saved by the fold itself/u);
});

test('ADR-0132: a busy press is one plain note, never the did-not-run sentence', async () => {
  const command = createCremateCommand({ tier: 't2', begin: () => null, cancel: () => {} });
  let opened = 0;
  const card = await command.handler({
    agent: { session: fakeSession('s-busy-t2'), followup: () => { opened += 1; } },
  });
  assert.equal(opened, 0, 'no marker turn is opened while a pass runs');
  assert.deepEqual(card, { kind: 'error', text: CREMATE_BUSY_TEXT });
  assert.equal(CREMATE_BUSY_TEXT,
    'A cremation is already running in this chat; it reports when it finishes.');
  assert.doesNotMatch(CREMATE_BUSY_TEXT, /did not run/u);
});

test('a fold the tier-3 share escalates is one sentence, not a card prefix', () => {
  const text = manualFoldSkipText({ postFoldTokens: 120_000, softLine: 80_001,
    t3SoftLine: 100_001, reason: 't3-line', tier3: 'refused' });
  assert.match(text, /Cremation folded nothing/);
  assert.match(text, /120000 tokens, at or over the 100001 token tier-3 line/u);
  assert.match(text, /The tier-3 summary did not land either\./u);
  assert.deepEqual(cremateCardFor({ status: 'fold-skipped', text }), { kind: 'error', text });
});

test('a fold whose write was refused names the refusal in numbers', () => {
  const text = manualFoldSkipText({ postFoldTokens: 120_000, softLine: 80_001,
    reason: 'write-refused', tier3: 'refused' });
  assert.match(text, /the fold was priced at 120000 tokens and its write was refused/u);
});

