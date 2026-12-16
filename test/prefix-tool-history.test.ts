import assert from 'node:assert/strict';
import { runSuite, describe, it } from './support/cases.mjs';
import { prefixToolHistory } from '../src/prefix-tool-history.js';
import type {
  PrefixToolHistorySession, ToolDefinitionLike, ToolHistoryShape,
} from '../src/prefix-tool-history.js';
import { buildT3ForkRequest, runT3Summary } from '../src/t3-summary.js';
import type { T3SummarySession } from '../src/t3-summary.js';
import { isRacoonsAskRequest } from '../src/llm-ask.js';
import type { DshLlmChunk, DshLlmService } from '../src/plugin.js';

interface TestMessage {
  readonly role: string;
  readonly id?: string;
  readonly content: readonly Record<string, unknown>[];
}

function projectToolUpdates(
  messages: readonly TestMessage[],
  tools: readonly ToolDefinitionLike[] | undefined,
  toolUpdate: 'in-history' | 'addition-only',
  history: ToolHistoryShape | undefined,
): { messages: readonly TestMessage[]; tools: readonly ToolDefinitionLike[] | undefined } {
  const withoutDev = (msgs: readonly TestMessage[]) => msgs.filter(m => m.role !== 'developer');
  if (history === undefined) return { messages: withoutDev(messages), tools };

  const messageIds = new Set(
    messages.flatMap(m => (m.role === 'developer' && typeof m.id === 'string' ? [m.id] : [])),
  );
  if (history.updates.some(u => !messageIds.has(u.messageId))) {
    return { messages: withoutDev(messages), tools };
  }

  const declarations = new Map<string, ToolDefinitionLike>(history.tools.map(t => [t.name, t]));
  for (const update of history.updates) {
    for (const tool of update.additions) {
      if (!declarations.has(tool.name)) {
        declarations.set(tool.name, { ...tool, deferLoading: true });
      }
    }
  }
  if (toolUpdate === 'addition-only') {
    const activeNames = new Set(tools?.map(t => t.name));
    for (const name of declarations.keys()) {
      if (!activeNames.has(name)) declarations.delete(name);
    }
  }

  const updateIds = new Set(history.updates.map(u => u.messageId));
  const offered = new Set(history.tools.filter(t => !t.deferLoading).map(t => t.name));
  const projectedMessages: TestMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'developer') {
      projectedMessages.push(message);
      continue;
    }
    if (typeof message.id !== 'string' || !updateIds.has(message.id)) continue;
    const content = message.content.filter(block => {
      if (block['type'] === 'tool-addition' && typeof block['toolName'] === 'string') {
        if (!declarations.has(block['toolName']) || offered.has(block['toolName'])) return false;
        offered.add(block['toolName']);
        return true;
      }
      if (block['type'] === 'tool-removal' && typeof block['toolName'] === 'string') {
        if (toolUpdate !== 'in-history') return false;
        return offered.delete(block['toolName']);
      }
      return true;
    });
    if (content.length === 0) continue;
    projectedMessages.push(content.length === message.content.length ? message : { ...message, content });
  }

  return { messages: projectedMessages, tools: [...declarations.values()] };
}

function makeFakeSession(opts: {
  id?: string;
  events: Record<number, { type: string; data: Record<string, unknown>; message?: TestMessage }>;
  history?: ToolHistoryShape;
  header?: { config?: Record<string, unknown>; tools?: readonly ToolDefinitionLike[] };
  omitToolHistoryMethod?: boolean;
}): T3SummarySession {
  const session: T3SummarySession = {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    ...(opts.omitToolHistoryMethod ? {} : { toolHistory: () => opts.history }),
    requestHeader: () => opts.header,
    eventAt: (seq: number) => opts.events[seq],
    deriveEventMessage: (event: unknown) => {
      if (event && typeof event === 'object' && 'message' in event) {
        return (event as { message?: TestMessage }).message;
      }
      return undefined;
    },
  };
  return session;
}

describe('prefixToolHistory', () => {
  it('returns undefined when session.toolHistory() is undefined', () => {
    const session: PrefixToolHistorySession = {
      toolHistory: () => undefined,
      eventAt: () => undefined,
      deriveEventMessage: () => undefined,
    };
    assert.equal(prefixToolHistory(session, [1, 2]), undefined);
  });

  it('filters tail developer updates and keeps the canonical header tool list at the cut', () => {
    const toolA: ToolDefinitionLike = { name: 'read' };
    const toolB: ToolDefinitionLike = { name: 'edit' };
    const toolC: ToolDefinitionLike = { name: 'grep' };
    const toolD: ToolDefinitionLike = { name: 'bash' };

    const dev1: TestMessage = {
      role: 'developer',
      id: 'dev-1',
      content: [{ type: 'tool-addition', toolName: 'grep' }],
    };
    const dev2: TestMessage = {
      role: 'developer',
      id: 'dev-2',
      content: [{ type: 'tool-addition', toolName: 'bash' }],
    };
    const u1: TestMessage = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
    const a1: TestMessage = { role: 'assistant', content: [{ type: 'text', text: 'hello' }] };

    const session = makeFakeSession({
      header: { tools: [toolA, toolB, toolC, toolD] },
      events: {
        0: { type: 'request/header', data: { header: { tools: [toolA, toolB] } } },
        1: { type: 'user/message', data: {}, message: u1 },
        2: { type: 'request/header', data: { header: { tools: [toolA, toolB, toolC] } } },
        3: { type: 'developer/message', data: {}, message: dev1 },
        4: { type: 'assistant/message', data: {}, message: a1 },
        5: { type: 'request/header', data: { header: { tools: [toolA, toolB, toolC, toolD] } } },
        6: { type: 'developer/message', data: {}, message: dev2 },
      },
      history: {
        tools: [toolA, toolB],
        updates: [
          { messageId: 'dev-1', additions: [toolC] },
          { messageId: 'dev-2', additions: [toolD] },
        ],
      },
    });

    const result = prefixToolHistory(session, [1, 3, 4]);
    assert.ok(result !== undefined);
    assert.deepEqual(result.updates, [
      { messageId: 'dev-1', additions: [toolC] },
    ]);
    assert.deepEqual(result.tools,
      [toolA, toolB, { ...toolC, deferLoading: true }, { ...toolD, deferLoading: true }]);

    const mainMessages = [u1, dev1, a1, dev2];
    const prefixMessages = [u1, dev1, a1];
    const mainHistory: ToolHistoryShape = {
      tools: [toolA, toolB],
      updates: [
        { messageId: 'dev-1', additions: [toolC] },
        { messageId: 'dev-2', additions: [toolD] },
      ],
    };

    const mainInHistory = projectToolUpdates(mainMessages, [toolA, toolB, toolC, toolD], 'in-history', mainHistory);
    const prefixInHistory = projectToolUpdates(prefixMessages, [toolA, toolB, toolC, toolD], 'in-history', result);
    assert.deepEqual(prefixInHistory.tools, mainInHistory.tools);
    assert.deepEqual(prefixInHistory.messages, mainInHistory.messages.slice(0, prefixMessages.length));

    const prefixAdditionOnly = projectToolUpdates(prefixMessages, [toolA, toolB, toolC, toolD], 'addition-only', result);
    assert.deepEqual(prefixAdditionOnly.tools,
      [toolA, toolB, { ...toolC, deferLoading: true }, { ...toolD, deferLoading: true }]);
    assert.deepEqual(prefixAdditionOnly.messages, [u1, dev1, a1]);
  });

  it('handles empty updates cleanly when no prefix developer message carries tool-addition', () => {
    const toolA: ToolDefinitionLike = { name: 'read' };
    const session = makeFakeSession({
      events: {
        0: { type: 'request/header', data: { header: { tools: [toolA] } } },
        1: { type: 'user/message', data: {}, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      },
      history: { tools: [toolA], updates: [] },
    });

    const result = prefixToolHistory(session, [1]);
    assert.ok(result !== undefined);
    assert.deepEqual(result, { tools: [toolA], updates: [] });
  });

  it('returns a usable projection when updates is empty and a prefix developer message has tool-addition', () => {
    const toolA: ToolDefinitionLike = { name: 'read' };
    const devMsg: TestMessage = {
      role: 'developer',
      id: 'legacy-dev',
      content: [{ type: 'tool-addition', toolName: 'grep' }],
    };
    const session = makeFakeSession({
      id: 'sess-series',
      header: { tools: [toolA] },
      events: {
        0: { type: 'request/header', data: { header: { tools: [toolA] } } },
        1: { type: 'developer/message', data: {}, message: devMsg },
        2: { type: 'request/header', data: { reason: 'series' } },
      },
      history: { tools: [toolA], updates: [] },
    });

    const result = prefixToolHistory(session, [1]);
    assert.ok(result !== undefined);
    assert.deepEqual(result, { tools: [toolA], updates: [] });

    const built = buildT3ForkRequest(session, [1], 1);
    assert.ok(built.ok);
    const req = built.request;
    assert.deepEqual(req.tools, [toolA]);
    assert.deepEqual(req.toolHistory, { tools: [toolA], updates: [] });
    assert.equal(req.messages.length, 2);
    assert.deepEqual(req.messages[0], devMsg);
    assert.equal(req.messages[1]!['role'], 'user');
  });

  it('sends the current canonical header tools even when the cut predates the last registration', () => {
    const toolA: ToolDefinitionLike = { name: 'read' };
    const toolB: ToolDefinitionLike = { name: 'grep' };
    const devMsg: TestMessage = {
      role: 'developer',
      id: 'dev-late',
      content: [{ type: 'tool-addition', toolName: 'grep' }],
    };
    const session = makeFakeSession({
      id: 'sess-late-tool',
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' }, tools: [toolA, toolB] },
      events: {
        0: { type: 'request/header', data: { header: { tools: [toolA] } } },
        1: { type: 'user/message', data: {}, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
        2: { type: 'developer/message', data: {}, message: devMsg },
      },
      history: {
        tools: [toolA],
        updates: [{ messageId: 'dev-late', additions: [toolB] }],
      },
    });

    const built = buildT3ForkRequest(session, [1], 1);
    assert.ok(built.ok);
    const req = built.request;
    assert.deepEqual(req.tools, [toolA, toolB]);
    assert.deepEqual(req.toolHistory?.updates, []);
  });
});

describe('buildT3ForkRequest', () => {
  it('reports no-header when requestHeader() is missing', () => {
    const session = makeFakeSession({ events: {} });
    assert.deepEqual(buildT3ForkRequest(session, [1], 1), { ok: false, reason: 'no-header' });
  });

  it('builds a request when toolHistory has empty updates and the prefix predates the additions', () => {
    const session = makeFakeSession({
      id: 'sess-1',
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' }, tools: [{ name: 'read' }] },
      events: {
        1: {
          type: 'developer/message',
          data: {},
          message: {
            role: 'developer',
            id: 'legacy-dev',
            content: [{ type: 'tool-addition', toolName: 'grep' }],
          },
        },
      },
      history: { tools: [{ name: 'read' }], updates: [] },
    });
    const built = buildT3ForkRequest(session, [1], 1);
    assert.ok(built.ok);
    const req = built.request;
    assert.equal(req.sessionId, 'sess-1');
    assert.deepEqual(req.tools, [{ name: 'read' }]);
    assert.deepEqual(req.toolHistory, { tools: [{ name: 'read' }], updates: [] });
  });

  it('omits toolHistory when the session has no toolHistory() seam', () => {
    const session = makeFakeSession({
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' }, tools: [{ name: 'read' }] },
      events: { 1: { type: 'user/message', data: {}, message: { role: 'user', content: [] } } },
      omitToolHistoryMethod: true,
    });
    const built = buildT3ForkRequest(session, [1], 1);
    assert.ok(built.ok);
    const req = built.request;
    assert.equal('toolHistory' in req, false);
    assert.deepEqual(req.tools, [{ name: 'read' }]);
  });

  it('preserves header.config, sessionId, purpose, ask mark, raw messages, and summary prompt', () => {
    const toolA: ToolDefinitionLike = { name: 'read' };
    const devMsg: TestMessage = {
      role: 'developer',
      id: 'dev-1',
      content: [{ type: 'text', text: 'note' }],
    };
    const userMsg: TestMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'fix the bug' }],
    };
    const controller = new AbortController();

    const session = makeFakeSession({
      id: 'sess-42',
      header: {
        config: { provider: 'deepseek', model: 'deepseek-chat', temperature: 0 },
        tools: [toolA],
      },
      events: {
        0: { type: 'request/header', data: { header: { tools: [toolA] } } },
        1: { type: 'developer/message', data: {}, message: devMsg },
        2: { type: 'user/message', data: {}, message: userMsg },
      },
      history: { tools: [toolA], updates: [] },
    });

    const built = buildT3ForkRequest(session, [1, 2], 1, controller.signal);
    assert.ok(built.ok);
    const req = built.request;
    assert.equal(req['provider'], 'deepseek');
    assert.equal(req['model'], 'deepseek-chat');
    assert.equal(req['temperature'], 0);
    assert.equal(req.sessionId, 'sess-42');
    assert.equal(req.purpose, 'compaction');
    assert.equal(req.signal, controller.signal);
    assert.equal(isRacoonsAskRequest(req), true);
    assert.deepEqual(req.tools, [toolA]);
    assert.equal(req.messages.length, 3);
    assert.deepEqual(req.messages[0], devMsg);
    assert.deepEqual(req.messages[1], userMsg);
    assert.equal(req.messages[2]!['role'], 'user');
    const promptBlocks = req.messages[2]!['content'] as { type: string; text: string }[];
    assert.match(promptBlocks[0]!.text, /checkpoint part 1/i);
  });

  it('names the prefix rows the host cannot project instead of dropping them (ISSUE-1327)', () => {
    const session = makeFakeSession({
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
      events: {
        1: { type: 'user/message', data: {}, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      },
    });
    const built = buildT3ForkRequest(session, [1, 2], 1);
    assert.deepEqual(built, { ok: false, reason: 'incomplete-projection', missingSeqs: [2] },
      'the row with no projection is named, not silently omitted');
  });

  it('refuses when the session has no event-to-message projection at all (ISSUE-1327)', () => {
    const session: T3SummarySession = {
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }),
      eventAt: () => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }),
    };
    assert.deepEqual(buildT3ForkRequest(session, [1, 2], 1),
      { ok: false, reason: 'incomplete-projection', missingSeqs: [1, 2] },
      'a summary request is never built without the host projection');
  });

  it('skips a raw-empty host delete row, which the host itself does not send (ISSUE-891)', () => {
    const userMsg: TestMessage = { role: 'user', content: [{ type: 'text', text: 'go' }] };
    const session = makeFakeSession({
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
      events: {
        1: { type: 'system/message', data: { message: { role: 'system', content: [] } } },
        2: { type: 'user/message', data: {}, message: userMsg },
      },
    });
    const built = buildT3ForkRequest(session, [1, 2], 1);
    assert.ok(built.ok, 'a delete-idiom row is not an incomplete projection');
    assert.equal(built.request.messages.length, 2);
    assert.deepEqual(built.request.messages[0], userMsg);
    assert.equal(built.request.messages[1]!['role'], 'user');
    assert.match(String((built.request.messages[1]!['content'] as { text: string }[])[0]!.text),
      /checkpoint part 1/i);
  });

  it('carries a planned user row that projects only through its raw payload (ISSUE-1327)', () => {
    const rawUser: TestMessage = { role: 'user', content: [{ type: 'text', text: 'raw row' }] };
    const session = makeFakeSession({
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
      events: {
        1: { type: 'assistant/message', data: {}, message: { role: 'assistant',
          content: [{ type: 'text', text: 'ok' }] } },
        2: { type: 'user/message', data: { ...rawUser } },
      },
    });
    const built = buildT3ForkRequest(session, [1, 2], 1);
    assert.ok(built.ok, 'a raw user payload projects as the host surface reads it');
    assert.equal(built.request.messages.length, 3);
    assert.deepEqual(built.request.messages[1], rawUser,
      'the planned row is carried, not skipped');
  });
});

describe('runT3Summary', () => {
  function fakeLlm(chunks: readonly DshLlmChunk[] | Error): DshLlmService {
    return {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            if (chunks instanceof Error) throw chunks;
            for (const chunk of chunks) yield chunk;
          },
        };
      },
    };
  }

  const baseReq = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
    purpose: 'compaction' as const,
  };

  it('streams text, wraps in <cremator-summary part="k">, and captures usage', async () => {
    const llm = fakeLlm([
      { type: 'text-delta', text: 'Task: fix auth. ' },
      { type: 'text-delta', text: 'File: src/auth.ts.' },
      { type: 'usage', usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 200 } },
      { type: 'finish', reason: 'stop' },
    ]);

    const res = await runT3Summary(llm, baseReq, 2);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(
        res.text,
        '<cremator-summary part="2">\nTask: fix auth. File: src/auth.ts.\n</cremator-summary>',
      );
      assert.ok(res.usage !== undefined);
      assert.equal(res.usage.outputTokens, 50);
    }
  });

  it('rejects empty reply fail-closed while preserving usage', async () => {
    const llm = fakeLlm([
      { type: 'text-delta', text: '   \n  ' },
      { type: 'usage', usage: { inputTokens: 500, outputTokens: 2, cacheReadTokens: 400, cacheWriteTokens: 100 } },
      { type: 'finish', reason: 'stop' },
    ]);

    const res = await runT3Summary(llm, baseReq, 1);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'empty-summary');
      assert.ok(res.usage !== undefined);
    }
  });

  it('handles stream error fail-open without throwing', async () => {
    const llm = fakeLlm(new Error('socket hang up'));
    const res = await runT3Summary(llm, baseReq, 1);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'stream-error');
      assert.match(res.message, /socket hang up/);
    }
  });

  it('handles max-tokens truncation fail-closed', async () => {
    const llm = fakeLlm([
      { type: 'text-delta', text: 'partial summary' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]);
    const res = await runT3Summary(llm, baseReq, 1);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'stream-truncated');
    }
  });

  it('closes the stream after a finish, so the generator finally runs (ISSUE-1329)', async () => {
    let closed = 0;
    const llm: DshLlmService = {
      stream() {
        return (async function* emit(): AsyncGenerator<DshLlmChunk> {
          try {
            yield { type: 'text-delta', text: 'Task: fix auth.' };
            yield { type: 'finish', reason: 'stop' };
          } finally {
            closed += 1;
          }
        })();
      },
    };
    const res = await runT3Summary(llm, baseReq, 1);
    assert.equal(res.ok, true);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(closed, 1, 'the T3 stream was closed once after its finish');
  });

  it('the T3 lane attempts a close that never settles without waiting for it (ISSUE-1329)',
    { timeout: 2_000 }, async () => {
      let returnCalls = 0;
      const llm: DshLlmService = {
        stream() {
          const gen = (async function* emit(): AsyncGenerator<DshLlmChunk> {
            yield { type: 'text-delta', text: 'Task: fix auth.' };
            yield { type: 'finish', reason: 'stop' };
          })();
          return {
            [Symbol.asyncIterator](): AsyncIterator<DshLlmChunk> {
              return {
                next: () => gen.next(),
                return: () => {
                  returnCalls += 1;
                  return new Promise<never>(() => {});
                },
              };
            },
          };
        },
      };
      const raced = await Promise.race([
        runT3Summary(llm, baseReq, 1, 50),
        new Promise<'waiting for the close'>((resolve) => {
          setTimeout(() => resolve('waiting for the close'), 1_000);
        }),
      ]);
      assert.equal(returnCalls, 1, 'the close was attempted once');
      if (raced === 'waiting for the close') {
        assert.fail('the T3 summary waited for the close instead of finishing on its deadline');
      }
      assert.equal(raced.ok, true, 'the summary still finishes');
    });

  it('the T3 lane attempts the close once on abort, and a parked stream does not run its finally (ISSUE-1329)',
    { timeout: 2_000 }, async () => {
      let returnCalls = 0;
      let closed = 0;
      let markParked = (): void => {};
      const parked = new Promise<void>((resolve) => { markParked = resolve; });
      const llm: DshLlmService = {
        stream() {
          const gen = (async function* emit(): AsyncGenerator<DshLlmChunk> {
            try {
              yield { type: 'text-delta', text: 'Task: fix auth.' };
              markParked();
              await new Promise(() => {});
              yield { type: 'finish', reason: 'stop' };
            } finally {
              closed += 1;
            }
          })();
          return {
            [Symbol.asyncIterator](): AsyncIterator<DshLlmChunk> {
              return {
                next: () => gen.next(),
                return: () => { returnCalls += 1; return gen.return(undefined); },
              };
            },
          };
        },
      };
      const outer = new AbortController();
      const pending = runT3Summary(llm, { ...baseReq, signal: outer.signal }, 1, 0);
      await parked;
      outer.abort();
      const res = await pending;
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'aborted');
      assert.equal(returnCalls, 1, 'the abort attempted the close exactly once');
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(closed, 0, 'a stream parked in next() does not run its finally');
    });

  it('refuses a summary the stream never finished (ISSUE-1338)', async () => {
    const llm = fakeLlm([{ type: 'text-delta', text: 'Task: fix auth. ' }]);
    const unfinished = await runT3Summary(llm, baseReq, 1);
    assert.equal(unfinished.ok, false);
    if (!unfinished.ok) {
      assert.equal(unfinished.reason, 'unfinished-summary');
      assert.match(unfinished.message, /no finish/i);
    }

    const finished = await runT3Summary(
      fakeLlm([
        { type: 'text-delta', text: 'Task: fix auth. ' },
        { type: 'finish', reason: 'stop' },
      ]),
      baseReq,
      1,
    );
    assert.equal(finished.ok, true);
  });

  it('refuses a summary the host finished for another reason (ISSUE-1338)', async () => {
    const llm = fakeLlm([
      { type: 'text-delta', text: 'Task: fix auth.' },
      { type: 'finish', reason: 'content-filter' },
    ]);
    const res = await runT3Summary(llm, baseReq, 1);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'unfinished-summary');
      assert.match(res.message, /content-filter/);
    }
  });
});

runSuite("test/prefix-tool-history.test.ts");

