import assert from 'node:assert/strict';
import test from 'node:test';
import { foldItemsOf, foldTextOf } from '../src/t2-fold.js';
import type { TieredFoldSession } from '../src/t2-fold.js';

type Event = { type: string; data: unknown };

const ev = (type: string, data: unknown): Event => ({ type, data });

function userEvent(text: string, sourceKind: string): Event {
  return ev('user/message', {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: sourceKind },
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
      return (event.data as { message?: unknown } | null)?.message ?? null;
    },
  };
}

test('T2 fold carries the text of a non-user surface checkpoint under its source kind', () => {
  const events = [
    userEvent('original question', 'user'),
    userEvent('checkpoint: read src/a.ts (seq 10 -> 12)', 'example-checkpoint'),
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

test('T2 fold keeps CREMATOR fold cards in the folded lane, not as foreign checkpoints', () => {
  const events = [
    userEvent('own fold text', 'cremator-folded'),
    userEvent('whitespace only', 'example-checkpoint'),
  ];
  events[1] = userEvent('   ', 'example-checkpoint');
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i));
  assert.equal(fold.counts.folded, 1);
  assert.equal(fold.counts.checkpoint, 0);
  assert.ok(fold.text.includes('own fold text'));
  assert.ok(!fold.text.includes('[checkpoint example-checkpoint]'));
});

test('T2 fold drops foreign checkpoint text only when carryCheckpoints is off', () => {
  const events = [
    userEvent('checkpoint: read src/a.ts', 'example-checkpoint'),
    userEvent('own fold text', 'cremator-folded'),
  ];
  const fold = foldTextOf(sessionOf(events), events.map((_, i) => i), undefined, undefined, false);
  assert.equal(fold.counts.checkpoint, 0);
  assert.equal(fold.counts.folded, 1);
  assert.ok(!fold.text.includes('example-checkpoint'));
  assert.ok(fold.text.includes('own fold text'));
});
