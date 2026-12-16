import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type { LedgerEvent, SessionId } from '@cremator/core';
import {
  formatByteSize, formatNetByteSize, preparedGeneratedBytes, preparedRemovedBytes, readAppliedByteCounts,
  readAppliedGeneratedBytes, readAppliedRemovedBytes, sumAppliedByteCounts,
  sumAppliedGeneratedBytes, sumAppliedRemovedBytes,
} from '../src/cremated-bytes.js';

const SESSION = 'session-1' as SessionId;

function prepared(intentId: string, removedBytes: number | undefined): LedgerEvent {
  const base = {
    kind: 'prepared', sessionId: SESSION, eventKey: 'prepared-' + intentId, atMs: 0,
    intentId, applicationSha256: 'sha',
  };
  const event = removedBytes === undefined ? base : { ...base, engine: { removedBytes } };
  return event as unknown as LedgerEvent;
}

function applied(intentId: string): LedgerEvent {
  return {
    kind: 'applied', sessionId: SESSION, eventKey: 'applied-' + intentId, atMs: 0,
    receipt: {
      intentId, sessionId: SESSION, baseRevision: 0, resultRevision: 1,
      applicationSha256: 'sha', appliedAtMs: 0,
    },
  } as unknown as LedgerEvent;
}

function abandoned(intentId: string): LedgerEvent {
  return {
    kind: 'abandoned', sessionId: SESSION, eventKey: 'abandoned-' + intentId, atMs: 0,
    intentId, reason: 'refused',
  } as unknown as LedgerEvent;
}

test('sums removedBytes for applied intents only', () => {
  const events = [prepared('a', 100), prepared('b', 250), applied('a'), applied('b')];
  assert.equal(sumAppliedRemovedBytes(events.map(event => ({ event }))), 350);
});

test('a prepared intent that was abandoned removed nothing', () => {
  const events = [prepared('a', 4096), abandoned('a'), applied('b'), prepared('b', 10)];
  assert.equal(sumAppliedRemovedBytes(events.map(event => ({ event }))), 10);
});

test('an applied intent without a prepared byte count adds nothing', () => {
  assert.equal(sumAppliedRemovedBytes([applied('missing')].map(event => ({ event }))), 0);
});

test('a malformed engine block is unknown, not zero-bytes evidence', () => {
  assert.equal(preparedRemovedBytes(prepared('a', undefined)), null);
  assert.equal(preparedRemovedBytes(prepared('b', -1)), null);
  assert.equal(sumAppliedRemovedBytes([prepared('c', 2048), applied('c')].map(event => ({ event }))), 2048);
});

test('reads the ledger asynchronously and sums only applied removals', async () => {
  const rows = [prepared('a', 512), prepared('b', 24), applied('a'), abandoned('b')];
  const ledger = {
    async *events() {
      for (const event of rows) yield { sequence: 0, event };
    },
  };
  assert.equal(await readAppliedRemovedBytes(ledger, SESSION), 512);
});

test('non-finite or negative sizes are a display failure, never a throw', () => {
  assert.equal(formatByteSize(-1), '-');
  assert.equal(formatByteSize(Number.NaN), '-');
  assert.equal(formatByteSize(Number.POSITIVE_INFINITY), '-');
});

test('ADR-0107: the net formatter keeps a known deficit signed and an unknown dash', () => {
  assert.equal(formatNetByteSize(-193), '-193 B');
  assert.equal(formatNetByteSize(-1536), '-1.5 KB');
  assert.equal(formatNetByteSize(0), '0 B');
  assert.equal(formatNetByteSize(193), '193 B');
  assert.equal(formatNetByteSize(Number.NaN), '-');
  assert.equal(formatNetByteSize(Number.NEGATIVE_INFINITY), '-');
  assert.equal(formatByteSize(-193), '-', 'formatByteSize keeps its unsigned contract');
});

function preparedSizes(
  intentId: string,
  removedBytes: number | undefined,
  generatedBytes: number | undefined,
): LedgerEvent {
  const engine: Record<string, unknown> = {};
  if (removedBytes !== undefined) engine.removedBytes = removedBytes;
  if (generatedBytes !== undefined) engine.generatedBytes = generatedBytes;
  const base = {
    kind: 'prepared', sessionId: SESSION, eventKey: 'prepared-' + intentId, atMs: 0,
    intentId, applicationSha256: 'sha',
  };
  return (Object.keys(engine).length === 0 ? base : { ...base, engine }) as unknown as LedgerEvent;
}

test('sums generatedBytes for applied intents only', () => {
  const events = [
    preparedSizes('a', 100, 40), preparedSizes('b', 250, 60), applied('a'), applied('b'),
  ];
  assert.equal(sumAppliedGeneratedBytes(events.map(event => ({ event }))), 100);
});

test('the three T1 terms keep the gross sums and subtract the generated side', () => {
  const events = [
    preparedSizes('a', 512, 64), preparedSizes('b', 24, 8), applied('a'), applied('b'),
  ].map(event => ({ event }));
  assert.deepEqual(sumAppliedByteCounts(events), {
    removedBytes: 536, generatedBytes: 72, netBytes: 464,
  });
  assert.equal(sumAppliedRemovedBytes(events), 536);
  assert.equal(sumAppliedGeneratedBytes(events), 72);
});

test('a prepared intent that was abandoned generated nothing', () => {
  const events = [
    preparedSizes('a', 4096, 700), abandoned('a'), preparedSizes('b', 10, 30), applied('b'),
  ];
  assert.equal(sumAppliedGeneratedBytes(events.map(event => ({ event }))), 30);
});

test('an applied intent without a prepared generated count is unknown, not zero', () => {
  const events = [applied('missing')].map(event => ({ event }));
  assert.equal(sumAppliedGeneratedBytes(events), null);
  assert.deepEqual(sumAppliedByteCounts(events), {
    removedBytes: 0, generatedBytes: null, netBytes: null,
  });
});

test('a malformed generated byte count is unknown, not zero-bytes evidence', () => {
  assert.equal(preparedGeneratedBytes(preparedSizes('a', undefined, undefined)), null);
  assert.equal(preparedGeneratedBytes(preparedSizes('b', undefined, -1)), null);
  assert.equal(preparedGeneratedBytes(prepared('c', 2048)), null);
  assert.equal(sumAppliedGeneratedBytes(
    [preparedSizes('d', undefined, 2048), applied('d')].map(event => ({ event })),
  ), 2048);
  assert.deepEqual(sumAppliedByteCounts(
    [preparedSizes('e', 512, undefined), applied('e')].map(event => ({ event })),
  ), { removedBytes: 512, generatedBytes: null, netBytes: null });
});

test('a mixed applied row still reads its removed bytes as before', () => {
  const events = [preparedSizes('m', 300, 90), applied('m')].map(event => ({ event }));
  assert.equal(sumAppliedRemovedBytes(events), 300);
  assert.equal(sumAppliedGeneratedBytes(events), 90);
});

test('reads the three T1 terms from the ledger asynchronously', async () => {
  const rows = [
    preparedSizes('a', 512, 64), preparedSizes('b', 24, 8), applied('a'), abandoned('b'),
  ];
  const ledger = {
    async *events() {
      for (const event of rows) yield { sequence: 0, event };
    },
  };
  assert.deepEqual(await readAppliedByteCounts(ledger, SESSION), {
    removedBytes: 512, generatedBytes: 64, netBytes: 448,
  });
  assert.equal(await readAppliedGeneratedBytes(ledger, SESSION), 64);
});

interface EngineRowFacts {
  readonly eventId?: string;
  readonly sealedEpisodeIds?: readonly string[];
}

function enginePrepared(
  intentId: string,
  removedBytes: number,
  generatedBytes: number,
  facts: EngineRowFacts = {},
): LedgerEvent {
  return {
    kind: 'prepared', sessionId: SESSION, eventKey: 'rebuild-prepared-' + intentId, atMs: 0,
    intentId, applicationSha256: 'sha',
    engine: {
      intent: {
        intentId, sessionId: SESSION,
        eventId: facts.eventId ?? 'dsh:session-1:rebuild:4',
        baseRevision: 'rebuild:7', applicationSha256: 'sha',
      },
      sealedEpisodeIds: [...(facts.sealedEpisodeIds ?? [])],
      removedBytes, generatedBytes,
      recallIds: [], sources: [],
    },
  } as unknown as LedgerEvent;
}

function rebuildPrepared(
  intentId: string,
  removedBytes: number,
  generatedBytes: number,
): LedgerEvent {
  return enginePrepared(intentId, removedBytes, generatedBytes);
}

test('ADR-0107: a stored rebuild row with a legacy generated 0 reads unknown', () => {
  const rows = [rebuildPrepared('legacy', 900, 0), applied('legacy')].map(event => ({ event }));
  assert.equal(preparedGeneratedBytes(rebuildPrepared('legacy', 900, 0)), 0,
    'the field alone still reads the recorded 0');
  assert.deepEqual(sumAppliedByteCounts(rows), {
    removedBytes: 900, generatedBytes: null, netBytes: null,
  });
  assert.equal(sumAppliedRemovedBytes(rows), 900, 'the removed side is unchanged');
});

test('ADR-0107: a rebuild row with an empty receipt matches the legacy shape and reads partial', () => {
  const rows = [rebuildPrepared('empty', 0, 0), applied('empty')].map(event => ({ event }));
  assert.deepEqual(sumAppliedByteCounts(rows), {
    removedBytes: 0, generatedBytes: null, netBytes: null,
  });
});

test('ADR-0107: a non-rebuild intent with generated 0 keeps the known zero', () => {
  const rows = [preparedSizes('plain', 300, 0), applied('plain')].map(event => ({ event }));
  assert.deepEqual(sumAppliedByteCounts(rows), {
    removedBytes: 300, generatedBytes: 0, netBytes: 300,
  });
});

test('ADR-0107: a 0 outside the rebuild row shape keeps the known zero', () => {
  const rows: readonly (readonly [LedgerEvent, string])[] = [
    [enginePrepared('a', 120, 0, { eventId: 'dsh:session-1:message:9' }), 'a'],
    [enginePrepared('c', 120, 0, { sealedEpisodeIds: ['episode-1'] }), 'c'],
  ];
  for (const [event, intentId] of rows) {
    assert.deepEqual(sumAppliedByteCounts([{ event }, { event: applied(intentId) }]), {
      removedBytes: 120, generatedBytes: 0, netBytes: 120,
    });
  }
});

test('ADR-0107: a stored rebuild row with its exact receipt bytes nets precisely', () => {
  const rows = [rebuildPrepared('fixed', 536, 72), applied('fixed')].map(event => ({ event }));
  assert.deepEqual(sumAppliedByteCounts(rows), {
    removedBytes: 536, generatedBytes: 72, netBytes: 464,
  });
});

test('ADR-0107: a receipt larger than the removal is a known negative net', () => {
  const rows = [rebuildPrepared('deficit', 77, 270), applied('deficit')].map(event => ({ event }));
  assert.deepEqual(sumAppliedByteCounts(rows), {
    removedBytes: 77, generatedBytes: 270, netBytes: -193,
  });
});

test('ADR-0107: no applied removal keeps every term a known zero', () => {
  assert.deepEqual(sumAppliedByteCounts([]), {
    removedBytes: 0, generatedBytes: 0, netBytes: 0,
  });
});

test('ADR-0107: a mixed session with a legacy rebuild is partial, never a summed lie', () => {
  const rows = [
    rebuildPrepared('legacy', 900, 0),
    preparedSizes('plain', 300, 40),
    applied('legacy'),
    applied('plain'),
  ].map(event => ({ event }));
  const counts = sumAppliedByteCounts(rows);
  assert.deepEqual(counts, {
    removedBytes: 1200, generatedBytes: null, netBytes: null,
  });
  assert.notEqual(counts.netBytes, counts.removedBytes,
    'the gross removed sum never stands in for the net');
});

runSuite("test/cremated-bytes.test.ts");

