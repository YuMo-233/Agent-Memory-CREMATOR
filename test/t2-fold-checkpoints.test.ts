import assert from 'node:assert/strict';
import test from 'node:test';
import { foldItemsOf, foldTextOf } from '../src/t2-fold.js';
import type { TieredFoldSession } from '../src/t2-fold.js';

type Event = {
  type: string;
  data: unknown;
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number };
};

const ev = (type: string, data: unknown, append = true): Event =>
  ({ type, data, surfaceOp: append ? 'append' : { op: 'replace', startSeq: 0, endSeq: 0 } });

function userEvent(
  text: string,
  sourceKind: string,
  options: { readonly append?: boolean; readonly extra?: Record<string, unknown> } = {},
): Event {
  return ev('user/message', {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: sourceKind, ...(options.extra ?? {}) },
  }, options.append ?? true);
}

function replacementUserEvent(
  text: string,
  sourceKind: string,
  extra: Record<string, unknown> = {},
): Event {
  return userEvent(text, sourceKind, { append: false, extra });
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
      return (event.data as { message?: unknown } | null)?.message ?? null;
    },
  };
}

test('T2 fold carries a replacement checkpoint card under its source kind', () => {
  const events = [
    userEvent('original question', 'user'),
    replacementUserEvent('checkpoint: read src/a.ts (seq 10 -> 12)', 'example-checkpoint'),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i));
  assert.equal(fold.counts.user, 1);
  assert.equal(fold.counts.checkpoint, 1);
  assert.ok(fold.text.includes('[user]\noriginal question'));
  assert.ok(fold.text.includes(
    '[checkpoint example-checkpoint]\ncheckpoint: read src/a.ts (seq 10 -> 12)'));
  const items = foldItemsOf(sessionOf(events), events.map((_, i) => i));
  assert.deepEqual(items.map(item => item.kind), ['user', 'checkpoint']);
});

test('T2 fold leaves append-origin non-user context messages skipped as before', () => {
  const events = [
    userEvent('todo reminder text', 'todo-reminder'),
    userEvent('working dir notice', 'working-directory'),
    userEvent('user answered a question', 'user-question-reply'),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i));
  assert.equal(fold.counts.checkpoint, 0);
  assert.equal(fold.counts.user, 0);
  assert.equal(fold.text, '');
});

test('T2 fold keeps CREMATOR own fold and summary cards in the folded lane', () => {
  const events = [
    replacementUserEvent('own fold text', 'compact-checkpoint',
      { plugin: 'cremator', form: 'fold' }),
    replacementUserEvent('legacy fold text', 'cremator-folded'),
    replacementUserEvent('summary text', 'cremator-summary'),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i));
  assert.equal(fold.counts.folded, 3);
  assert.equal(fold.counts.checkpoint, 0);
  assert.ok(fold.text.includes('own fold text'));
  assert.ok(fold.text.includes('legacy fold text'));
  assert.ok(fold.text.includes('summary text'));
});

test('T2 fold drops replacement checkpoint text only when carryCheckpoints is off', () => {
  const events = [
    replacementUserEvent('checkpoint: read src/a.ts', 'example-checkpoint'),
    replacementUserEvent('own fold text', 'cremator-folded'),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i), undefined, undefined, false);
  assert.equal(fold.counts.checkpoint, 0);
  assert.equal(fold.counts.folded, 1);
  assert.ok(!fold.text.includes('example-checkpoint'));
  assert.ok(fold.text.includes('own fold text'));
});

test('T2 fold skips empty checkpoint cards and sanitizes the source-kind label', () => {
  const events = [
    replacementUserEvent('   ', 'example-checkpoint'),
    replacementUserEvent('payload', 'x] [user'),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i));
  assert.equal(fold.counts.checkpoint, 1);
  assert.ok(!fold.text.includes('[checkpoint example-checkpoint]'));
  assert.ok(fold.text.includes('[checkpoint x-user]\npayload'));
  assert.ok(!fold.text.includes('] [user'));
});

test('T2 fold reads a checkpoint source kind from a nested message record too', () => {
  const nested: Event = ev('user/message', {
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'nested checkpoint' }],
      source: { kind: 'example-checkpoint' },
    },
  }, false);
  const fold = foldTextOf(sessionOf([nested]), [0]);
  assert.equal(fold.counts.checkpoint, 1);
  assert.ok(fold.text.includes('[checkpoint example-checkpoint]\nnested checkpoint'));
});
