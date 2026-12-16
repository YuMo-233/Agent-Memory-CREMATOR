import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { askWire } from '../src/llm-ask.js';
import type { StreamAskOptions } from '../src/llm-ask.js';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from '../src/plugin.js';

const route = { provider: 'a6', model: 'm' };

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

function ask(options: StreamAskOptions): ReturnType<typeof askWire> {
  return askWire(stalledService(), { system: '', tools: [], messages: [] }, options);
}

for (const bad of [-1]) {
  test(`timeoutMs ${String(bad)} is refused by name, never a silent deadline-off`,
    { timeout: 2_000 }, async () => {
      const outer = new AbortController();
      const outcome = await ask({ ...route, timeoutMs: bad, signal: outer.signal });
      assert.equal(outcome.status, 'refused');
      if (outcome.status !== 'refused') return;
      assert.equal(outcome.reason, 'invalid-timeout',
        'a negative/non-finite timeout names itself instead of hanging');
      assert.equal(outcome.code, 'invalid-timeout');
    });
}

test('timeoutMs 0 keeps the documented deadline-off switch (ISSUE-088): the outer abort still fires',
  { timeout: 2_000 }, async () => {
    const outer = new AbortController();
    const pending = ask({ ...route, timeoutMs: 0, signal: outer.signal });
    setTimeout(() => { outer.abort(); }, 20);
    const outcome = await pending;
    assert.equal(outcome.status, 'refused');
    if (outcome.status !== 'refused') return;
    assert.equal(outcome.reason, 'aborted', '0 means off; the outer signal is the only deadline');
  });

test('a positive finite timeout still fires the deadline as timeout', { timeout: 2_000 }, async () => {
  const outcome = await ask({ ...route, timeoutMs: 25 });
  assert.equal(outcome.status, 'refused');
  if (outcome.status !== 'refused') return;
  assert.equal(outcome.reason, 'timeout');
});

function recordingService(finish: unknown): {
  readonly calls: DshLlmStreamOptions[];
  readonly llm: DshLlmService;
} {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    llm: {
      stream(options) {
        calls.push(options);
        return (async function* emit(): AsyncGenerator<DshLlmChunk> {
          yield { type: 'text-delta', index: 0, text: 'ok' };
          yield { type: 'finish', reason: finish } as unknown as DshLlmChunk;
        })();
      },
    },
  };
}

function deadlineAnsweringService(finish: string): DshLlmService {
  return {
    stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      let deliver: ((result: IteratorResult<DshLlmChunk>) => void) | null = null;
      let step = 0;
      options.signal?.addEventListener('abort', () => {
        if (deliver !== null) deliver({ done: false, value: { type: 'finish', reason: finish } });
      }, { once: true });
      const thenable = {
        then(onFulfilled: (result: IteratorResult<DshLlmChunk>) => void): void {
          deliver = onFulfilled;
        },
      };
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              step += 1;
              return step === 1
                ? Promise.resolve({ done: false,
                  value: { type: 'text-delta', index: 0, text: 'partial' } })
                : thenable;
            },
          } as unknown as AsyncIterator<DshLlmChunk>;
        },
      } as AsyncIterable<DshLlmChunk>;
    },
  };
}

test('ISSUE-1083: the deadline wins over a landed aborted finish', { timeout: 2_000 }, async () => {
  const outcome = await askWire(deadlineAnsweringService('aborted'),
    { system: '', tools: [], messages: [] }, { ...route, timeoutMs: 10 });
  assert.equal(outcome.status, 'refused', 'a fired deadline is a refusal');
  if (outcome.status !== 'refused') return;
  assert.equal(outcome.reason, 'timeout', 'the fired deadline names itself, not the stream abort');
  assert.match(outcome.message, /10 ms/u, 'the refusal states the deadline it waited');
});

test('ISSUE-1083: the deadline wins over a landed stop finish', { timeout: 2_000 }, async () => {
  const outcome = await askWire(deadlineAnsweringService('stop'),
    { system: '', tools: [], messages: [] }, { ...route, timeoutMs: 10 });
  assert.equal(outcome.status, 'refused', 'a stop after the deadline is not a full answer');
  if (outcome.status !== 'refused') return;
  assert.equal(outcome.reason, 'timeout', 'the fired deadline names itself over the stop finish');
  assert.match(outcome.message, /10 ms/u, 'the refusal states the deadline it waited');
});

test('the ask sends the host session id verbatim, and sends none when absent or empty (ISSUE-891)',
  async () => {
    const seam = recordingService('stop');
    const wireAsk = (options: StreamAskOptions) => askWire(seam.llm,
      { system: '', tools: [], messages: [{ role: 'user', text: 'q' }] }, options);
    const withId = await wireAsk({ ...route, sessionId: ' sess-1 ' });
    assert.equal(withId.status, 'answered');
    assert.equal(seam.calls[0]?.['sessionId'], ' sess-1 ',
      'the id rides the request verbatim, never trimmed');
    await wireAsk({ ...route });
    assert.equal('sessionId' in (seam.calls[1] ?? {}), false,
      'an absent id leaves the field off');
    await wireAsk({ ...route, sessionId: '' });
    assert.equal('sessionId' in (seam.calls[2] ?? {}), false,
      'an empty id is no claim and sends none');
  });

test('a finish failure names itself, and a bare error keeps the generic line (ISSUE-891)',
  async () => {
    const askOn = (finish: unknown) => askWire(recordingService(finish).llm,
      { system: '', tools: [], messages: [] }, route);
    const errored = await askOn({ kind: 'error', failure: {
      message: '400 MissingSessionID: Request is missing x-opencode-session',
      code: 'INVALID_REQUEST' } });
    assert.equal(errored.status, 'refused');
    if (errored.status === 'refused') {
      assert.equal(errored.reason, 'stream-error', 'an errored finish is a stream error');
      assert.equal(errored.message,
        '400 MissingSessionID: Request is missing x-opencode-session',
        'the provider\'s own sentence replaces the generic one');
      assert.equal(errored.code, 'INVALID_REQUEST', 'the provider code rides the refusal');
    }
    const aborted = await askOn({ kind: 'aborted', failure: {
      message: 'the gateway cancelled the ask', code: 'CANCELLED' } });
    assert.equal(aborted.status, 'refused');
    if (aborted.status === 'refused') {
      assert.equal(aborted.message, 'the gateway cancelled the ask');
      assert.equal(aborted.code, 'CANCELLED');
    }
    const bare = await askOn('error');
    assert.equal(bare.status, 'refused');
    if (bare.status === 'refused') {
      assert.equal(bare.message, 'the ask stream finished with error',
        'a bare error string keeps today\'s message');
      assert.equal(bare.code, null, 'and claims no provider code');
    }
  });

test('an early finish closes the upstream stream, so its finally runs (ISSUE-1329)',
  { timeout: 2_000 }, async () => {
    let closed = 0;
    const seam: DshLlmService = {
      stream() {
        return (async function* emit(): AsyncGenerator<DshLlmChunk> {
          try {
            yield { type: 'text-delta', index: 0, text: 'partial' };
            yield { type: 'finish', reason: 'stop' };
          } finally {
            closed += 1;
          }
        })();
      },
    };
    const outcome = await askWire(seam, { system: '', tools: [], messages: [] }, route);
    assert.equal(outcome.status, 'answered', 'the finish is still the answer');
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(closed, 1, 'the stream was closed once after its finish');
  });

test('the ask lane attempts a close that never settles without waiting for it (ISSUE-1329)',
  { timeout: 2_000 }, async () => {
    let returnCalls = 0;
    const seam: DshLlmService = {
      stream() {
        const gen = (async function* emit(): AsyncGenerator<DshLlmChunk> {
          yield { type: 'text-delta', index: 0, text: 'partial' };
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
    const outcome = await Promise.race([
      askWire(seam, { system: '', tools: [], messages: [] }, { ...route, timeoutMs: 50 }),
      new Promise<'waiting for the close'>((resolve) => {
        setTimeout(() => resolve('waiting for the close'), 1_000);
      }),
    ]);
    assert.equal(returnCalls, 1, 'the close was attempted once');
    if (outcome === 'waiting for the close') {
      assert.fail('the ask waited for the close instead of answering on its deadline');
    }
    assert.equal(outcome.status, 'answered', 'the finish is still the answer');
  });

test('the ask lane attempts the close once on abort, and a parked stream does not run its finally (ISSUE-1329)',
  { timeout: 2_000 }, async () => {
    let returnCalls = 0;
    let closed = 0;
    let markParked = (): void => {};
    const parked = new Promise<void>((resolve) => { markParked = resolve; });
    const seam: DshLlmService = {
      stream() {
        const gen = (async function* emit(): AsyncGenerator<DshLlmChunk> {
          try {
            yield { type: 'text-delta', index: 0, text: 'partial' };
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
    const pending = askWire(seam, { system: '', tools: [], messages: [] },
      { ...route, timeoutMs: 0, signal: outer.signal });
    await parked;
    outer.abort();
    const outcome = await pending;
    assert.equal(outcome.status, 'refused');
    if (outcome.status === 'refused') assert.equal(outcome.reason, 'aborted');
    assert.equal(returnCalls, 1, 'the abort attempted the close exactly once');
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(closed, 0, 'a stream parked in next() does not run its finally');
  });

runSuite("test/llm-ask.test.ts");

