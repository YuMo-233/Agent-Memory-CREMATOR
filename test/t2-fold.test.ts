import assert from 'node:assert/strict';
import test from 'node:test';
import { foldItemsOf, foldTextOf } from '../src/t2-fold.js';
import type { TieredFoldSession } from '../src/t2-fold.js';

type Event = { type: string; data: unknown };

const ev = (type: string, data: unknown): Event => ({ type, data });

function assistantCall(callId: string, name = 'run_code', args = '{"code":"x"}'): Event {
  return ev('assistant/message', {
    message: {
      id: `m-${callId}`,
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name, arguments: args }],
    },
  });
}

function dispatchStart(
  parentCallId: string,
  subCallId: string,
  name: string,
  args: unknown,
): Event {
  return ev('tool/ptc-dispatch-start', { parentCallId, subCallId, name, arguments: args });
}

function dispatch(
  parentCallId: string,
  subCallId: string,
  name: string,
  args: unknown,
): Event {
  return ev('tool/ptc-dispatch', {
    parentCallId, subCallId, name, arguments: args, isError: false, content: [],
  });
}

function sessionOf(events: readonly Event[]): TieredFoldSession {
  return {
    id: 'sess',
    seq: events.length,
    surface: { nodes: events.map((_, i) => i) },
    eventAt: (s) => events[s],
    deriveEventMessage: (e) => {
      if (typeof e !== 'object' || e === null) return null;
      const event = e as Event;
      if (event.type === 'user/message') return event.data;
      const data = event.data as { message?: unknown } | null;
      return data?.message ?? null;
    },
  };
}

function linesOf(events: readonly Event[], seqs?: readonly number[]): string[] {
  const all = seqs ?? events.map((_, i) => i);
  return foldItemsOf(sessionOf(events), all)
    .filter((item) => item.kind === 'action')
    .map((item) => (item.kind === 'action' ? item.line : ''));
}

test('T2 fold names PTC sub-calls once per pair, in dispatch order', () => {
  const events = [
    assistantCall('C1'),
    dispatchStart('C1', 'C1:ptc:1', 'read', { file_path: 'src/a.ts' }),
    dispatch('C1', 'C1:ptc:1', 'read', { file_path: 'src/a.ts' }),
    dispatchStart('C1', 'C1:ptc:2', 'edit', { file_path: 'src/b.ts' }),
    dispatch('C1', 'C1:ptc:2', 'edit', { file_path: 'src/b.ts' }),
    dispatch('C1', 'C1:ptc:3', 'grep', { path: 'src', pattern: 'foo' }),
  ];
  assert.deepEqual(linesOf(events), [
    'called tool: run_code (read file: src/a.ts; edited file: src/b.ts; grepped path: src (foo))',
  ]);
});

test('T2 fold keeps plain lines for non-PTC calls and PTC calls without dispatch rows', () => {
  const events = [
    assistantCall('C1'),
    assistantCall('N1', 'read', '{"file_path":"x.ts"}'),
    dispatch('C1:other', 'X:ptc:1', 'write', { file_path: 'ignored.ts' }),
  ];
  assert.deepEqual(linesOf(events), ['called tool: run_code', 'read file: x.ts']);
});

test('T2 fold shows start-only sub-calls (never settled)', () => {
  const events = [
    assistantCall('C1'),
    dispatchStart('C1', 'C1:ptc:1', 'write', { file_path: 'w.ts' }),
  ];
  assert.deepEqual(linesOf(events), ['called tool: run_code (wrote file: w.ts)']);
});

test('T2 fold truncates sub-call count and long argument lines', () => {
  const many = [assistantCall('C1')];
  for (let i = 1; i <= 11; i += 1) {
    many.push(dispatch('C1', `C1:ptc:${i}`, 'read', { file_path: `f${i}.ts` }));
  }
  const manyLines = linesOf(many);
  assert.equal(manyLines.length, 1);
  assert.match(manyLines[0] ?? '', /^called tool: run_code \(read file: f1\.ts;/);
  assert.match(manyLines[0] ?? '', /; \+3 more\)$/);

  const huge = [
    assistantCall('C1'),
    dispatch('C1', 'C1:ptc:1', 'pwsh', { command: 'A'.repeat(200000) }),
  ];
  const hugeLine = linesOf(huge)[0] ?? '';
  assert.ok(hugeLine.length <= 1200, `line too long: ${hugeLine.length}`);
  assert.ok(hugeLine.includes('…'));

  const hugeMany = [assistantCall('C1')];
  for (let i = 0; i < 8; i += 1) {
    hugeMany.push(dispatch('C1', `C1:ptc:${i}`, 'pwsh', { command: 'B'.repeat(5000) }));
  }
  const hugeManyLine = linesOf(hugeMany)[0] ?? '';
  assert.ok(hugeManyLine.length <= 1200, `line too long: ${hugeManyLine.length}`);
  assert.match(hugeManyLine, /; \+[1-9]\d* more\)$/);
});

test('T2 fold does not mix sub-calls across parents sharing a sub-call id', () => {
  const events = [
    assistantCall('P1'),
    assistantCall('P2'),
    dispatch('P1', 'same', 'read', { file_path: 'p1.ts' }),
    dispatch('P2', 'same', 'read', { file_path: 'p2.ts' }),
  ];
  assert.deepEqual(linesOf(events), [
    'called tool: run_code (read file: p1.ts)',
    'called tool: run_code (read file: p2.ts)',
  ]);
});

test('T2 fold keeps start arguments when the settled row has unparseable arguments', () => {
  const events = [
    assistantCall('C1'),
    dispatchStart('C1', 'C1:ptc:1', 'read', { file_path: 'ok.ts' }),
    dispatch('C1', 'C1:ptc:1', 'read', '{not-json'),
  ];
  assert.deepEqual(linesOf(events), ['called tool: run_code (read file: ok.ts)']);
});

test('T2 fold falls back when a parent repeats a sub-call id', () => {
  const events = [
    assistantCall('C1'),
    dispatchStart('C1', 'C1:ptc:1', 'read', { file_path: 'first.ts' }),
    dispatch('C1', 'C1:ptc:1', 'read', { file_path: 'first.ts' }),
    dispatchStart('C1', 'C1:ptc:1', 'write', { file_path: 'second.ts' }),
    dispatch('C1', 'C1:ptc:1', 'write', { file_path: 'second.ts' }),
  ];
  assert.deepEqual(linesOf(events), ['called tool: run_code']);
});

test('T2 fold falls back when a dispatch row has no sub-call id', () => {
  const events = [
    assistantCall('C1'),
    ev('tool/ptc-dispatch-start', {
      parentCallId: 'C1',
      name: 'read',
      arguments: { file_path: 'a.ts' },
    }),
    ev('tool/ptc-dispatch', {
      parentCallId: 'C1',
      name: 'read',
      arguments: { file_path: 'a.ts' },
    }),
  ];
  assert.deepEqual(linesOf(events), ['called tool: run_code']);
});

test('T2 fold falls back when a dispatch row has a non-string sub-call id', () => {
  const events = [
    assistantCall('C1'),
    ev('tool/ptc-dispatch-start', {
      parentCallId: 'C1',
      subCallId: 7,
      name: 'read',
      arguments: { file_path: 'a.ts' },
    }),
    ev('tool/ptc-dispatch', {
      parentCallId: 'C1',
      subCallId: null,
      name: 'read',
      arguments: { file_path: 'a.ts' },
    }),
  ];
  assert.deepEqual(linesOf(events), ['called tool: run_code']);
});

test('T2 fold still counts one action item and renders the PTC line in folded text', () => {
  const events = [
    ev('user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
    assistantCall('C1'),
    dispatch('C1', 'C1:ptc:1', 'read', { file_path: 'a.ts' }),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i));
  assert.equal(fold.counts.action, 1);
  assert.equal(fold.counts.user, 1);
  assert.ok(fold.text.includes('called tool: run_code (read file: a.ts)'));
});

test('T2 fold keeps an assistant plain-text reply when reasoning is empty', () => {
  const events = [
    ev('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '' },
          { type: 'text', text: 'The answer is 42.' },
        ],
      },
    }),
  ];
  const items = foldItemsOf(sessionOf(events), [0]);
  assert.deepEqual(items, [{ kind: 'assistant', text: 'The answer is 42.' }]);
  const fold = foldTextOf(sessionOf(events), [0]);
  assert.equal(fold.counts.assistant, 1);
  assert.ok(fold.text.includes('[assistant]\nThe answer is 42.'));
});

test('T2 fold keeps reasoning and an assistant plain-text reply together', () => {
  const events = [
    ev('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Think first.' },
          { type: 'text', text: 'I will read the file.' },
        ],
      },
    }),
  ];
  assert.deepEqual(foldItemsOf(sessionOf(events), [0]), [
    { kind: 'reasoning', text: 'Think first.' },
    { kind: 'assistant', text: 'I will read the file.' },
  ]);
  assert.equal(foldTextOf(sessionOf(events), [0]).counts.assistant, 1);
});

test('T2 fold keeps reasoning, an assistant plain-text reply, and its tool-call action line', () => {
  const events = [
    ev('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Think first.' },
          { type: 'text', text: 'I will read the file.' },
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"src/a.ts"}' },
        ],
      },
    }),
  ];
  assert.deepEqual(foldItemsOf(sessionOf(events), [0]), [
    { kind: 'reasoning', text: 'Think first.' },
    { kind: 'assistant', text: 'I will read the file.' },
    { kind: 'action', line: 'read file: src/a.ts' },
  ]);
  const fold = foldTextOf(sessionOf(events), [0]);
  assert.equal(fold.counts.reasoning, 1);
  assert.equal(fold.counts.assistant, 1);
  assert.equal(fold.counts.action, 1);
});
