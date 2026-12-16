import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { appendAsk, appendVerdict, seedFork } from '@cremator/core';
import { captureMainRequest, createMainWireCapture } from '../src/main-wire.js';
import { askWire } from '../src/llm-ask.js';
import type { DshLlmChunk, DshLlmStreamOptions } from '../src/plugin.js';

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' };
const SESSION = 'session-fork';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

function mainRequest(): Readonly<Record<string, unknown>> {
  return deepFreeze({
    provider: ROUTE.provider,
    model: ROUTE.model,
    reasoningEffort: 'low',
    sessionId: SESSION,
    tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
    toolHistory: {
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      updates: [{ messageId: 'dev-1', additions: [{ name: 'other' }], removals: [] }],
    },
    messages: [
      { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'PROMPT' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'read a.txt' }] },
      { role: 'assistant', source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model,
        replayState: { signature: 'sig-1' } },
      content: [
        { type: 'reasoning', text: 'I should read the file first.' },
        { type: 'text', text: 'reading now' },
        { type: 'tool-call', id: 'call-1', name: 'read',
          arguments: '{"file_path":"a.txt"}' },
      ] },
      { role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1',
        isError: false, content: [{ type: 'text', text: 'line one\nline two' }] },
      { role: 'developer', id: 'dev-1', source: { kind: 'tool-registry' },
        content: [{ type: 'tool-addition', toolName: 'other' }] },
    ],
  });
}

interface Seam {
  readonly calls: DshLlmStreamOptions[];
  readonly llm: { stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> };
}

function seam(...replies: readonly (readonly DshLlmChunk[])[]): Seam {
  const calls: DshLlmStreamOptions[] = [];
  let served = 0;
  return {
    calls,
    llm: {
      stream(options) {
        calls.push(options);
        const reply = replies[Math.min(served, replies.length - 1)] ?? [];
        served += 1;
        return (async function* emit(): AsyncGenerator<DshLlmChunk> {
          for (const chunk of reply) yield chunk;
        })();
      },
    },
  };
}

function answer(text: string): readonly DshLlmChunk[] {
  return [{ type: 'text-delta', index: 0, text }, { type: 'finish', reason: 'stop' }];
}

function failed(): readonly DshLlmChunk[] {
  return [{ type: 'finish',
    reason: { kind: 'error', failure: { message: 'the provider refused', code: 'INVALID_REQUEST' } } }];
}

function seeded(): { readonly store: ReturnType<typeof createMainWireCapture>;
  readonly request: Readonly<Record<string, unknown>>;
  readonly fork: ReturnType<typeof seedFork>;
} {
  const store = createMainWireCapture();
  const request = mainRequest();
  store.note(request);
  const captured = store.last(SESSION);
  assert.ok(captured !== null, 'the mount captured main\'s request');
  if (captured === null) throw new Error('unreachable');
  return { store, request, fork: seedFork(captured.wire) };
}

function wireAsk(fork: ReturnType<typeof seedFork>): {
  system: string; tools: readonly unknown[]; messages: readonly { role: string; text: string }[];
  expected: { systemHash: string; toolsHash: string };
} {
  return { system: fork.system, tools: fork.tools, messages: fork.messages,
    expected: { systemHash: fork.systemHash, toolsHash: fork.toolsHash } };
}

function sent(sent_: DshLlmStreamOptions): readonly Readonly<Record<string, unknown>>[] {
  return sent_['messages'] as readonly Readonly<Record<string, unknown>>[];
}

function rawMessages(request: Readonly<Record<string, unknown>>): readonly unknown[] {
  return request['messages'] as readonly unknown[];
}

test('the ask sends main\'s own messages block for block, plus one appended turn', async () => {
  const { request, fork } = seeded();
  const model = seam(answer('{"keepall":true}'));
  const outcome = await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK TURN')),
    { ...ROUTE, sessionId: SESSION });
  assert.equal(outcome.status, 'answered', 'the ask was answered');
  const call = model.calls[0];
  assert.ok(call !== undefined, 'the ask reached the model seam');
  if (call === undefined) return;
  const messages = sent(call);
  const raw = rawMessages(request);
  assert.equal(messages.length, raw.length + 1, 'main\'s list plus exactly one turn');
  for (let index = 0; index < raw.length; index += 1) {
    assert.equal(messages[index], raw[index], `message ${String(index)} is main's own object`);
  }
  assert.equal(JSON.stringify(messages.slice(0, raw.length)), JSON.stringify(raw),
    'the prefix serializes to main\'s own bytes');
  assert.deepEqual(messages[raw.length], { role: 'user', content: [{ type: 'text', text: 'ASK TURN' }] },
    'the appended turn is the fork\'s ask');
  assert.equal(call['provider'], request['provider'], 'the ask rides main\'s provider route');
  assert.equal(call['model'], request['model'], 'the ask rides main\'s model route');
  assert.deepEqual(call['tools'], request['tools'], 'the tool list is main\'s tool list');
  assert.equal(call['toolHistory'], request['toolHistory'],
    'main\'s tool history rides too, so the developer turns project the same way');
  assert.equal('system' in call, false, 'main set no system slot, so the ask sends none');
});

test('the ask rides main\'s reasoning level and adds no request field of its own', async () => {
  const { request, fork } = seeded();
  const model = seam(answer('{"keepall":true}'));
  await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK TURN')), { ...ROUTE, sessionId: SESSION });
  const call = model.calls[0];
  assert.ok(call !== undefined, 'the ask reached the model seam');
  if (call === undefined) return;
  for (const field of Object.keys(request)) {
    if (field === 'messages') continue;
    assert.deepEqual(call[field], request[field], `the ask carries main's \`${field}\``);
  }
  const added = Object.keys(call).filter((field) => !(field in request) && field !== 'signal');
  assert.deepEqual(added, [], 'the ask adds no request field main did not send');
});

test('a reasoning block in the agent\'s request is present in the ask', async () => {
  const { request, fork } = seeded();
  const model = seam(answer('{"keepall":true}'));
  await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK')), { ...ROUTE, sessionId: SESSION });
  const call = model.calls[0];
  assert.ok(call !== undefined, 'the ask reached the model seam');
  if (call === undefined) return;
  const assistant = sent(call)[2];
  const content = assistant?.['content'] as readonly { type: string; text?: string }[];
  const reasoning = content.find(block => block.type === 'reasoning');
  assert.ok(reasoning !== undefined, 'the reasoning block is still there');
  assert.equal(reasoning?.text, 'I should read the file first.', 'it is the agent\'s own text');
  assert.deepEqual(content, (rawMessages(request)[2] as { content: unknown }).content,
    'the assistant turn is block for block what main sent');
  assert.equal(JSON.stringify(sent(call)).includes('[tool call'), false,
    'no block was rendered into a bracketed line');
});

test('a tool-call block passes through unchanged and is not flattened', async () => {
  const { request, fork } = seeded();
  const model = seam(answer('{"keepall":true}'));
  await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK')), { ...ROUTE, sessionId: SESSION });
  const call = model.calls[0];
  assert.ok(call !== undefined, 'the ask reached the model seam');
  if (call === undefined) return;
  const assistant = sent(call)[2];
  const content = assistant?.['content'] as readonly Record<string, unknown>[];
  const block = content.find(item => item['type'] === 'tool-call');
  assert.ok(block !== undefined, 'the tool-call block is still a block');
  assert.equal(block?.['id'], 'call-1', 'it keeps its call id');
  assert.equal(block?.['name'], 'read', 'it keeps its name');
  assert.equal(block?.['arguments'], '{"file_path":"a.txt"}', 'it keeps its arguments verbatim');
  const result = sent(call)[3];
  assert.equal(result?.['role'], 'tool', 'a tool result stays a tool result');
  assert.equal(result?.['toolCallId'], 'call-1', 'it still names the call it answers');
  assert.equal(JSON.stringify(sent(call)).includes('[tool call read'), false,
    'the call was not rendered into one line');
});

test('an ask leaves the agent\'s own request, session record and history unchanged', async () => {
  const store = createMainWireCapture();
  const request = mainRequest();
  const before = JSON.stringify(request);
  store.note(request);
  const captured = store.last(SESSION);
  assert.ok(captured !== null, 'the mount captured main\'s request');
  if (captured === null) return;
  const seed = captured.wire;
  const fork = seedFork(seed);
  const model = seam(answer('{"keepall":true}'), answer('{"keepall":true}'));
  await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK')), { ...ROUTE, sessionId: SESSION });
  await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK AGAIN')), { ...ROUTE, sessionId: SESSION });
  assert.equal(Object.isFrozen(request), true, 'main\'s request is the host\'s frozen object');
  assert.equal(Object.isFrozen(rawMessages(request)), true, 'its message list is frozen too');
  assert.equal(JSON.stringify(request), before, 'main\'s own request is byte for byte unchanged');
  assert.equal(store.last(SESSION), captured, 'the catalogue still holds the same capture');
  assert.equal(store.last(SESSION)?.seedHash, captured.seedHash, 'its seed hash did not move');
  assert.equal(JSON.stringify(store.last(SESSION)?.wire), JSON.stringify(seed),
    'the seed the mount seeds from is unchanged');
  assert.equal(seed.messages.length, 4, 'the captured seed still holds its own four turns');
  assert.deepEqual(store.sessionIds(), [SESSION], 'the store tracks the one session');
});

test('the refusal path and its one retry still work on the new shape', async () => {
  const { request, fork } = seeded();
  const model = seam(answer('not a JSON object'), answer('{"keepall":true}'));
  const first = appendAsk(fork, 'ASK');
  const refusal = await askWire(model.llm, wireAsk(first), { ...ROUTE, sessionId: SESSION });
  assert.equal(refusal.status, 'answered', 'a readable reply is an answer, not a stream refusal');
  const grown = appendAsk(appendVerdict(first, 'not a JSON object'), 'CORRECTED ASK');
  const retry = await askWire(model.llm, wireAsk(grown), { ...ROUTE, sessionId: SESSION });
  assert.equal(retry.status, 'answered', 'the one retry is answered');
  assert.equal(model.calls.length, 2, 'exactly two sends, never a third');
  const raw = rawMessages(request);
  const firstCall = sent(model.calls[0] as DshLlmStreamOptions);
  const retryCall = sent(model.calls[1] as DshLlmStreamOptions);
  assert.equal(firstCall.length, raw.length + 1, 'the first ask is the prefix plus its turn');
  assert.equal(retryCall.length, raw.length + 3, 'the retry adds the verdict and the corrected ask');
  for (let index = 0; index < raw.length; index += 1) {
    assert.equal(retryCall[index], raw[index], `the retry keeps main's message ${String(index)}`);
  }
  assert.deepEqual(retryCall[raw.length + 1], {
    role: 'assistant',
    source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [{ type: 'text', text: 'not a JSON object' }],
  }, 'the refused answer rides as an assistant turn with the host\'s source');
  assert.deepEqual(retryCall[raw.length + 2], {
    role: 'user', content: [{ type: 'text', text: 'CORRECTED ASK' }],
  }, 'the corrected ask is the last turn');
  const failedModel = seam(failed(), answer('{"keepall":true}'));
  const failedOutcome = await askWire(failedModel.llm, wireAsk(appendAsk(fork, 'ASK')),
    { ...ROUTE, sessionId: SESSION });
  assert.equal(failedOutcome.status, 'refused', 'an errored finish is a refusal');
  if (failedOutcome.status === 'refused') {
    assert.equal(failedOutcome.reason, 'stream-error', 'named by the seam');
    assert.equal(failedOutcome.code, 'INVALID_REQUEST', 'with the provider\'s own code');
  }
  const again = await askWire(failedModel.llm,
    wireAsk(appendAsk(appendVerdict(appendAsk(fork, 'ASK'), 'x'), 'RETRY')),
    { ...ROUTE, sessionId: SESSION });
  assert.equal(again.status, 'answered', 'the retry after a failed send is answered');
  assert.equal(JSON.stringify(sent(failedModel.calls[1] as DshLlmStreamOptions).slice(0, raw.length)),
    JSON.stringify(raw), 'and it still carries main\'s own prefix');
});

test('a seed that does not project to the captured request claims no prefix', async () => {
  const { fork } = seeded();
  const model = seam(answer('{"keepall":true}'));
  const drifted = seedFork({ system: fork.system, tools: fork.tools,
    messages: fork.messages.map((message, index) => index === 1
      ? { role: message.role, text: 'something else' } : message) });
  await askWire(model.llm, wireAsk(appendAsk(drifted, 'ASK')), { ...ROUTE, sessionId: SESSION });
  const call = model.calls[0];
  assert.ok(call !== undefined, 'the ask reached the model seam');
  if (call === undefined) return;
  const messages = sent(call);
  assert.deepEqual(messages[1], { role: 'user', content: [{ type: 'text', text: 'something else' }] },
    'the unmatched seed is re-rendered from its own turns');
  assert.equal(messages.length, 5, 'one message per projected turn plus the ask');
  const stranger = seam(answer('{"keepall":true}'));
  await askWire(stranger.llm, wireAsk(appendAsk(fork, 'ASK')), { ...ROUTE, sessionId: 'other' });
  const strangerCall = sent(stranger.calls[0] as DshLlmStreamOptions);
  assert.deepEqual(strangerCall[3], { role: 'user', content: [{ type: 'text', text: 'line one\nline two' }] },
    'another session\'s seed is re-rendered, its tool turn riding as a user turn');
  const anon = seam(answer('{"keepall":true}'));
  await askWire(anon.llm, wireAsk(appendAsk(fork, 'ASK')), { ...ROUTE });
  assert.equal(sent(anon.calls[0] as DshLlmStreamOptions).length, 5,
    'an ask naming no session claims nothing and re-renders');
});

test('a rebuilt seed whose records the host would refuse claims no prefix', async () => {
  const store = createMainWireCapture();
  const rebuilt = { provider: ROUTE.provider, model: ROUTE.model, sessionId: 'session-rebuilt',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'PROMPT' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'no source here' }] },
    ] };
  store.note(rebuilt);
  const captured = store.last('session-rebuilt');
  assert.ok(captured !== null, 'the rebuilt list is still a usable seed');
  if (captured === null) return;
  assert.equal(captured.rawMessages, null, 'it holds no raw prefix the ask may send');
  const model = seam(answer('{"keepall":true}'));
  await askWire(model.llm, wireAsk(appendAsk(seedFork(captured.wire), 'ASK')),
    { ...ROUTE, sessionId: 'session-rebuilt' });
  const messages = sent(model.calls[0] as DshLlmStreamOptions);
  assert.deepEqual(messages[1], { role: 'assistant',
    source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [{ type: 'text', text: 'no source here' }] },
  'the turn is re-rendered with the source the host requires');
});

test('evicting a session forgets its request as well as its capture', async () => {
  const { store, fork } = seeded();
  assert.equal(store.last(SESSION) === null, false, 'the capture is held');
  store.evict(SESSION);
  const model = seam(answer('{"keepall":true}'));
  await askWire(model.llm, wireAsk(appendAsk(fork, 'ASK')), { ...ROUTE, sessionId: SESSION });
  const call = model.calls[0];
  assert.ok(call !== undefined, 'the ask still went out');
  if (call === undefined) return;
  assert.equal(sent(call).length, 5, 'with no capture the fork re-renders its own turns');
  assert.deepEqual(sent(call)[0], { role: 'system', content: [{ type: 'text', text: 'PROMPT' }] },
    'the seed\'s own turns are all that is left to send');
});

test('the capture still shapes the seed, its hashes and its drop counters', async () => {
  const request = mainRequest();
  const captured = captureMainRequest(request);
  assert.ok(captured !== null, 'a shaped request is a seed');
  if (captured === null) return;
  assert.deepEqual(captured.wire.messages.map(message => message.role),
    ['system', 'user', 'assistant', 'tool'], 'the developer turn is the one the seed cannot carry');
  assert.equal(captured.droppedMessages, 1, 'and it is counted, never silently invented');
  assert.equal(captured.droppedBlocks, 1, 'the reasoning block is the one the seed cannot carry');
  assert.equal(captured.wire.messages[2]?.text, 'reading now[tool call read {"file_path":"a.txt"}]',
    'the seed\'s own text is still the flattened rendering');
  assert.equal(captured.seedHash, seedFork(captured.wire).seedHash, 'the seed hash is the fork\'s root');
});

runSuite('test/true-fork.test.ts');

