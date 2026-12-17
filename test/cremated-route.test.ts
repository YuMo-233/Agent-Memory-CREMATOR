import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSuite, test } from './support/cases.mjs';
import type { LedgerEvent, SessionId } from '@cremator/core';
import type { RacoonsJournalRecord, RacoonsMount } from '../src/plugin.js';
import { resolveSessionStorage } from '../src/plugin.js';
import { CREMATED_ROUTE_PATH, registerCrematedRoute } from '../src/cremated-route.js';
import { PRUNE_ROUND_FILE, addCrematedSums } from '../src/prune-round-store.js';
import { openLedger } from '../src/storage.js';

const SESSION = 'session-1' as SessionId;

function prepared(intentId: string, removedBytes: number): LedgerEvent {
  return {
    kind: 'prepared', sessionId: SESSION, eventKey: 'p-' + intentId, atMs: 0,
    intentId, applicationSha256: 'sha', engine: { removedBytes },
  } as unknown as LedgerEvent;
}

function applied(intentId: string): LedgerEvent {
  return {
    kind: 'applied', sessionId: SESSION, eventKey: 'a-' + intentId, atMs: 0,
    receipt: {
      intentId, sessionId: SESSION, baseRevision: 0, resultRevision: 1,
      applicationSha256: 'sha', appliedAtMs: 0,
    },
  } as unknown as LedgerEvent;
}

function preparedCounts(intentId: string, removedBytes: number, generatedBytes: number): LedgerEvent {
  return {
    kind: 'prepared', sessionId: SESSION, eventKey: 'p-' + intentId, atMs: 0,
    intentId, applicationSha256: 'sha', engine: { removedBytes, generatedBytes },
  } as unknown as LedgerEvent;
}

function mountWith(events: readonly LedgerEvent[], throwOnRead = false): RacoonsMount {
  const ledger = {
    async *events() {
      if (throwOnRead) throw new Error('ledger unavailable');
      for (const event of events) yield { event };
    },
  };
  return {
    sessions: new Map([[SESSION as string, { sessionId: SESSION, ledger }]]),
  } as unknown as RacoonsMount;
}

function mountWithRoot(events: readonly LedgerEvent[], root: string): RacoonsMount {
  const ledger = {
    async *events() {
      for (const event of events) yield { event };
    },
  };
  return {
    sessions: new Map([[SESSION as string, { sessionId: SESSION, ledger }]]),
    storageRoot: root,
  } as unknown as RacoonsMount;
}

interface Route {
  path: string;
  kind: string;
  resource: (request: Request) => Promise<Response>;
}

function install(mount: RacoonsMount): { route: Route } {
  let route: Route | undefined;
  const webServer = {
    register(candidate: Route) { route = candidate; return () => {}; },
  };
  assert.equal(typeof registerCrematedRoute(webServer, mount), 'function');
  assert.ok(route);
  return { route };
}

test('the route reports the net bytes for the named session', async () => {
  const { route } = install(mountWith([
    preparedCounts('a', 512, 0), prepared('b', 24), applied('a'),
  ]));
  assert.equal(route.kind, 'prefix');
  const response = await route.resource(new Request('http://127.0.0.1:3080/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 512,
    netBytes: 512,
    partial: false,
    display: '512 B',
    t1: { removedBytes: 512, generatedBytes: 0, netBytes: 512 },
    t2: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: 0 },
    t3: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: 0 },
  });
});

test('an unknown session, a missing session id and a failing ledger answer null', async () => {
  const unknown = install(mountWith([])).route;
  for (const url of [
    'http://x/cremator/cremated?session=other',
    'http://x/cremator/cremated',
  ]) {
    const response = await unknown.resource(new Request(url));
    assert.deepEqual(await response.json(), {
      removedBytes: null, netBytes: null, partial: false, display: '-',
    });
  }
  const failing = install(mountWith([], true)).route;
  const response = await failing.resource(new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: null, netBytes: null, partial: false, display: '-',
  });
});

test('a known session with no removals reports a known zero, not an unknown', async () => {
  const { route } = install(mountWith([]));
  const response = await route.resource(
    new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 0,
    netBytes: 0,
    partial: false,
    display: '0 B',
    t1: { removedBytes: 0, generatedBytes: 0, netBytes: 0 },
    t2: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: 0 },
    t3: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: 0 },
  });
});

test('a host without a webserver registrar is a silent null, not a throw', () => {
  assert.equal(registerCrematedRoute(undefined, mountWith([])), null);
  assert.equal(registerCrematedRoute({}, mountWith([])), null);
  assert.equal(registerCrematedRoute({ register() { throw new Error('duplicate route'); } }, mountWith([])), null);
});

test('ISSUE-974: a throwing register for the counter route is named once; no web server stays silent', () => {
  const mount = mountWith([]);
  const warnings: string[] = [];
  const journaled: Record<string, unknown>[] = [];
  const reporter = {
    warn: (message: string) => { warnings.push(message); },
    journal: (fields: Record<string, unknown>) => { journaled.push(fields); },
  };
  assert.equal(registerCrematedRoute(undefined, mount, reporter), null);
  assert.equal(registerCrematedRoute({}, mount, reporter), null);
  assert.equal(warnings.length, 0, 'a host with no web server is not an error');
  assert.equal(journaled.length, 0, 'a host with no web server journals nothing');

  assert.equal(registerCrematedRoute({
    register() { throw new Error('duplicate route prefix /cremator/cremated'); },
  }, mount, reporter), null);
  assert.equal(warnings.length, 1, 'one warn line for the thrown registration');
  assert.match(warnings[0] ?? '', /endpoint registration failed for \/cremator\/cremated/u);
  assert.match(warnings[0] ?? '', /duplicate route/u);
  assert.equal(journaled.length, 1, 'one journal line for the thrown registration');
  assert.equal(journaled[0]?.['route'], CREMATED_ROUTE_PATH);
  assert.match(String(journaled[0]?.['reason']), /duplicate route/u);
});

test('ADR-0107: the counter payload carries the net term beside every raw term', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-route-cremated-'));
  try {
    const target = resolveSessionStorage(root, SESSION);
    const journal = (_kind: RacoonsJournalRecord['kind'],
      _fields: Record<string, unknown>): void => {};
    const zero = { shadowed: 0, replacement: 0, superseded: 0, removals: 0 };
    addCrematedSums(target, SESSION, 't2',
      { shadowed: 48, replacement: 8, superseded: 0, removals: 3 }, journal, 1_000);
    addCrematedSums(target, SESSION, 't2',
      { shadowed: 12, replacement: 4, superseded: 2, removals: 1 }, journal, 1_500);
    addCrematedSums(target, SESSION, 't3',
      { shadowed: 24, replacement: 6, superseded: 8, removals: 2 }, journal, 2_000);

    const { route } = install(mountWithRoot([
      preparedCounts('a', 512, 64), preparedCounts('b', 24, 8), applied('a'), applied('b'),
    ], root));
    const response = await route.resource(
      new Request('http://x/cremator/cremated?session=session-1'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      removedBytes: 536,
      netBytes: 530,
      partial: false,
      display: '530 B',
      t1: { removedBytes: 536, generatedBytes: 72, netBytes: 464 },
      t2: { shadowed: 60, replacement: 12, superseded: 2, removals: 4, netBytes: 48 },
      t3: { shadowed: 24, replacement: 6, superseded: 8, removals: 2, netBytes: 18 },
    });
    assert.equal(464 + 48 + 18, 530, 'the T1, T2 and T3 terms make the net 530');

    const roundPath = join(dirname(target.databasePath), PRUNE_ROUND_FILE);
    const doc = JSON.parse(readFileSync(roundPath, 'utf8')) as {
      cremated: { sessionId: string };
    };
    doc.cremated.sessionId = 'session-other';
    writeFileSync(roundPath, JSON.stringify(doc));
    const foreign = await route.resource(
      new Request('http://x/cremator/cremated?session=session-1'));
    assert.equal(foreign.status, 200);
    assert.deepEqual(await foreign.json(), {
      removedBytes: 536,
      netBytes: 464,
      partial: false,
      display: '464 B',
      t1: { removedBytes: 536, generatedBytes: 72, netBytes: 464 },
      t2: { ...zero, netBytes: 0 },
      t3: { ...zero, netBytes: 0 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1170: a route with no round doc answers known zero sums and no-store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-route-no-round-'));
  try {
    const zero = { shadowed: 0, replacement: 0, superseded: 0, removals: 0 };
    const { route } = install(mountWithRoot([
      preparedCounts('a', 40, 4), applied('a'),
    ], root));
    const response = await route.resource(
      new Request('http://x/cremator/cremated?session=session-1'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      removedBytes: 40,
      netBytes: 36,
      partial: false,
      display: '36 B',
      t1: { removedBytes: 40, generatedBytes: 4, netBytes: 36 },
      t2: { ...zero, netBytes: 0 },
      t3: { ...zero, netBytes: 0 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0107: a missing generated figure makes the net partial, never gross', async () => {
  const { route } = install(mountWith([
    prepared('a', 512), preparedCounts('b', 24, 8), applied('a'), applied('b'),
  ]));
  const response = await route.resource(
    new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 536,
    netBytes: null,
    partial: true,
    display: '-',
    t1: { removedBytes: 536, generatedBytes: null, netBytes: null },
    t2: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: 0 },
    t3: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: 0 },
  });
});

test('ADR-0107: a malformed or unreadable T2/T3 carrier is partial, never zero', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-route-partial-'));
  try {
    const target = resolveSessionStorage(root, SESSION);
    const roundPath = join(dirname(target.databasePath), PRUNE_ROUND_FILE);
    mkdirSync(dirname(roundPath), { recursive: true });
    const { route } = install(mountWithRoot([
      preparedCounts('a', 512, 64), preparedCounts('b', 24, 8), applied('a'), applied('b'),
    ], root));
    const expectPartial = async (): Promise<void> => {
      const response = await route.resource(
        new Request('http://x/cremator/cremated?session=session-1'));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        removedBytes: 536,
        netBytes: null,
        partial: true,
        display: '-',
        t1: { removedBytes: 536, generatedBytes: 72, netBytes: 464 },
        t2: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: null },
        t3: { shadowed: 0, replacement: 0, superseded: 0, removals: 0, netBytes: null },
      });
    };

    writeFileSync(roundPath, JSON.stringify({
      cremated: {
        sessionId: SESSION,
        t2: { shadowed: 12 },
        t3: { shadowed: 0, replacement: 0, superseded: 0, removals: 0 },
        atMs: 1,
      },
    }));
    await expectPartial();

    writeFileSync(roundPath, '{');
    await expectPartial();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function rebuildPrepared(
  intentId: string,
  removedBytes: number,
  generatedBytes: number,
): LedgerEvent {
  return {
    kind: 'prepared', sessionId: SESSION, eventKey: 'p-' + intentId, atMs: 0,
    intentId, applicationSha256: 'sha',
    engine: {
      intent: {
        intentId, sessionId: SESSION, eventId: 'dsh:session-1:rebuild:4',
        baseRevision: 'rebuild:7', applicationSha256: 'sha',
      },
      sealedEpisodeIds: [], removedBytes, generatedBytes,
      recallIds: [], sources: [],
    },
  } as unknown as LedgerEvent;
}

const ZERO_TIERS = { shadowed: 0, replacement: 0, superseded: 0, removals: 0 };

test('ADR-0107: a stored rebuild row with a legacy generated 0 shows partial, not gross', async () => {
  const { route } = install(mountWith([
    rebuildPrepared('legacy', 900, 0), applied('legacy'),
  ]));
  const response = await route.resource(
    new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 900,
    netBytes: null,
    partial: true,
    display: '-',
    t1: { removedBytes: 900, generatedBytes: null, netBytes: null },
    t2: { ...ZERO_TIERS, netBytes: 0 },
    t3: { ...ZERO_TIERS, netBytes: 0 },
  });
});

test('ADR-0107: a stored rebuild row with exact receipt bytes still nets precisely', async () => {
  const { route } = install(mountWith([
    rebuildPrepared('fixed', 536, 72), applied('fixed'),
    preparedCounts('plain', 300, 0), applied('plain'),
  ]));
  const response = await route.resource(
    new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 836,
    netBytes: 764,
    partial: false,
    display: '764 B',
    t1: { removedBytes: 836, generatedBytes: 72, netBytes: 764 },
    t2: { ...ZERO_TIERS, netBytes: 0 },
    t3: { ...ZERO_TIERS, netBytes: 0 },
  });
});

test('ADR-0107: a known negative net is a signed result, not unknown', async () => {
  const { route } = install(mountWith([
    rebuildPrepared('deficit', 77, 270), applied('deficit'),
  ]));
  const response = await route.resource(
    new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 77,
    netBytes: -193,
    partial: false,
    display: '-193 B',
    t1: { removedBytes: 77, generatedBytes: 270, netBytes: -193 },
    t2: { ...ZERO_TIERS, netBytes: 0 },
    t3: { ...ZERO_TIERS, netBytes: 0 },
  });
});

test('ADR-0107: a mixed session with one legacy rebuild stays partial and null', async () => {
  const { route } = install(mountWith([
    rebuildPrepared('legacy', 900, 0), preparedCounts('plain', 300, 40),
    applied('legacy'), applied('plain'),
  ]));
  const response = await route.resource(
    new Request('http://x/cremator/cremated?session=session-1'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    removedBytes: 1200,
    netBytes: null,
    partial: true,
    display: '-',
    t1: { removedBytes: 1200, generatedBytes: null, netBytes: null },
    t2: { ...ZERO_TIERS, netBytes: 0 },
    t3: { ...ZERO_TIERS, netBytes: 0 },
  });
});

function storedCounterRows(target: ReturnType<typeof resolveSessionStorage>): void {
  const sha = 'a'.repeat(64);
  const db = new DatabaseSync(target.databasePath);
  try {
    db.prepare('INSERT INTO applications VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'cold-intent', SESSION, 'event-cold', 'rev-0', 'entry', sha, '{}', 1);
    const preparedEvent = { kind: 'prepared', sessionId: SESSION, eventKey: 'p-cold',
      atMs: 1, intentId: 'cold-intent', applicationSha256: sha,
      engine: { removedBytes: 512, generatedBytes: 64 } };
    const appliedEvent = { kind: 'applied', sessionId: SESSION, eventKey: 'a-cold',
      atMs: 2, receipt: { intentId: 'cold-intent', sessionId: SESSION, baseRevision: 'rev-0',
        resultRevision: 'rev-1', applicationSha256: sha, appliedAtMs: 2 } };
    db.prepare('INSERT INTO ledger_events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      1, 'p-cold', SESSION, 'cold-intent', 'prepared', 1, JSON.stringify(preparedEvent));
    db.prepare('INSERT INTO ledger_events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      2, 'a-cold', SESSION, 'cold-intent', 'applied', 2, JSON.stringify(appliedEvent));
  } finally { db.close(); }
}

test('ISSUE-1472: a cold session counter reads its stored ledger after eviction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-route-cold-'));
  try {
    const target = resolveSessionStorage(root, SESSION);
    const seed = await openLedger(target, { nowMs: () => 1 });
    await seed.close();
    storedCounterRows(target);
    const cold = { sessions: new Map(), storageRoot: root } as unknown as RacoonsMount;
    const { route } = install(cold);
    assert.equal(cold.sessions.size, 0, 'the session has no live mount entry');
    const response = await route.resource(
      new Request('http://x/cremator/cremated?session=session-1'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      removedBytes: 512,
      netBytes: 448,
      partial: false,
      display: '448 B',
      t1: { removedBytes: 512, generatedBytes: 64, netBytes: 448 },
      t2: { ...ZERO_TIERS, netBytes: 0 },
      t3: { ...ZERO_TIERS, netBytes: 0 },
    });
    const unknown = await route.resource(
      new Request('http://x/cremator/cremated?session=session-other'));
    assert.deepEqual(await unknown.json(), {
      removedBytes: null, netBytes: null, partial: false, display: '-',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

runSuite("test/cremated-route.test.ts");
