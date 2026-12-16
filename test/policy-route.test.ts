import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, t1StoodDownOf } from '@cremator/core';
import {
  POLICY_ROUTE_PATH, handlePolicyRequest, registerPolicyRoute, windowSourceOf,
} from '../src/policy-route.js';
import type { PolicyRouteHost, PolicyRouteSession } from '../src/policy-route.js';
import type { PolicyTriggerView } from '../src/policy-route.js';
import {
  SessionPolicyStore, SessionPolicyUnavailable, repairSessionPolicyForWindow, sessionPolicyPath,
} from '../src/session-policy.js';
import type { SessionDefaults, StoredSessionDefaults } from '../src/session-policy.js';
import { readModelSettings } from '../src/session-policy.js';
import { openLedger, resolveSessionStorage } from '../src/storage.js';

interface HostOptions {
  readonly sessions?: Map<string, PolicyRouteSession>;
  readonly configWindowTokens?: number | null;
  readonly pruneThresholdTokens?: number | null;
  readonly tieredCompaction?: typeof DEFAULT_TIERED_COMPACTION | null;
  readonly tiered?: boolean;
  readonly store?: SessionPolicyStore;
  readonly resolveWindowTokens?: (sessionId: string) => Promise<number | null>;
  readonly applyPolicyNow?: (sessionId: string) => void;
  readonly modelSettings?: () => unknown;
  readonly modelKeys?: () => Promise<readonly string[]>;
  readonly readModelKeys?: () => readonly string[];
  readonly saveModelSettings?: (settings: unknown) => Promise<void>;
  readonly parentSessionOf?: (sessionId: string) => string | null;
  readonly saveDefaults?: (defaults: StoredSessionDefaults) => Promise<void>;
  readonly readDefaults?: () => SessionDefaults;
  readonly readPolicyForWindow?: (sessionId: string, windowTokens: number | null) =>
    ReturnType<SessionPolicyStore['read']>;
  readonly settingsResets?: (sessionId: string, consume: boolean) => readonly string[];
  readonly repairDefaults?: () => Promise<readonly string[]>;
}

function makeRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'cremator-policy-route-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function makeHost(root: string | null, options: HostOptions = {}): PolicyRouteHost {
  const store = options.store ?? new SessionPolicyStore();
  return {
    sessions: options.sessions ?? new Map(),
    storageRoot: root,
    configWindowTokens: options.configWindowTokens === undefined ? 400_000 : options.configWindowTokens,
    tiered: options.tiered ?? true,
    config: {
      pruneThresholdTokens: options.pruneThresholdTokens === undefined
        ? 100_000 : options.pruneThresholdTokens,
      tieredCompaction: options.tieredCompaction === undefined
        ? DEFAULT_TIERED_COMPACTION : options.tieredCompaction,
    },
    ...(options.resolveWindowTokens === undefined
      ? {} : { resolveWindowTokens: options.resolveWindowTokens }),
    ...(options.applyPolicyNow === undefined
      ? {} : { applyPolicyNow: options.applyPolicyNow }),
    ...(options.modelSettings === undefined
      ? {} : { readModelSettings: () => readModelSettings(options.modelSettings!()) }),
    ...(options.modelKeys === undefined ? {} : { modelKeys: options.modelKeys }),
    ...(options.readModelKeys === undefined ? {} : { readModelKeys: options.readModelKeys }),
    ...(options.saveModelSettings === undefined
      ? {} : { saveModelSettings: options.saveModelSettings }),
    ...(options.parentSessionOf === undefined
      ? {} : { parentSessionOf: options.parentSessionOf }),
    ...(options.saveDefaults === undefined ? {} : { saveDefaults: options.saveDefaults }),
    ...(options.readDefaults === undefined ? {} : { readDefaults: options.readDefaults }),
    ...(options.readPolicyForWindow === undefined
      ? {} : { readPolicyForWindow: options.readPolicyForWindow }),
    ...(options.settingsResets === undefined
      ? {} : { settingsResets: options.settingsResets }),
    ...(options.repairDefaults === undefined
      ? {} : { repairDefaults: options.repairDefaults }),
    readPolicy: sessionId => {
      if (root === null) throw new SessionPolicyUnavailable();
      return store.read(root, sessionId);
    },
    savePolicy: (sessionId, policy) => {
      if (root === null) throw new SessionPolicyUnavailable();
      if (policy === null) store.clear(root, sessionId);
      else store.write(root, sessionId, policy);
    },
  };
}

const SITE = '127.0.0.1:3080';

function request(url: string, method = 'GET', body?: unknown,
  headers: Readonly<Record<string, string | null>> = {}): Request {
  const assembled: Record<string, string> = { host: SITE };
  if (method !== 'GET' && method !== 'HEAD') assembled['origin'] = `http://${SITE}`;
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) delete assembled[name];
    else assembled[name] = value;
  }
  const init: RequestInit = { method, headers: assembled };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json', ...assembled };
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request(`http://${SITE}${url}`, init);
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

interface StubRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler?: (request: IncomingMessage, response: ServerResponse,
    peer?: unknown) => void | Promise<void>;
  resource?: (request: Request) => Promise<Response> | Response;
}

interface StubWebServer {
  readonly routes: Map<string, StubRoute>;
  register(route: StubRoute): () => void;
}

function stubWebServer(): StubWebServer {
  const routes = new Map<string, StubRoute>();
  return {
    routes,
    register(route) {
      const key = `${route.kind} ${route.path}`;
      if (routes.has(key)) throw new Error(`duplicate route ${key}`);
      routes.set(key, route);
      return () => { routes.delete(key); };
    },
  };
}

function nodeRequest(method: string, url: string, headers: Record<string, string>,
  body?: string): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(body, 'utf8')];
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() { yield* chunks; },
  } as unknown as IncomingMessage;
}

interface NodeAnswer {
  status: number;
  readonly headers: Record<string, string>;
  body: string;
  ended: boolean;
}

function nodeResponse(): { response: ServerResponse; answer: NodeAnswer } {
  const answer: NodeAnswer = { status: 0, headers: {}, body: '', ended: false };
  const response = {
    setHeader(name: string, value: unknown) { answer.headers[name.toLowerCase()] = String(value); },
    writeHead(status: number, headers?: Record<string, unknown>) {
      answer.status = status;
      if (headers !== undefined) {
        for (const [name, value] of Object.entries(headers)) {
          answer.headers[name.toLowerCase()] = String(value);
        }
      }
      return response;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') answer.body += chunk;
      else if (chunk instanceof Uint8Array) answer.body += Buffer.from(chunk).toString('utf8');
      answer.ended = true;
    },
  } as unknown as ServerResponse;
  return { response, answer };
}

async function throughRoute(server: StubWebServer, method: string, url: string,
  headers: Record<string, string>, body?: string): Promise<NodeAnswer> {
  const route = server.routes.get(`prefix ${POLICY_ROUTE_PATH}`);
  assert.ok(route !== undefined, 'the policy route is registered');
  const handler = route.handler;
  assert.ok(handler !== undefined, 'the policy route is handler-shaped, not a GET/HEAD resource');
  const { response, answer } = nodeResponse();
  await handler(nodeRequest(method, url, headers, body), response);
  assert.equal(answer.ended, true, 'the handler closed the response');
  return answer;
}

test('GET reports the defaults and the effective numbers in one payload', async (t) => {
  const root = makeRoot(t);
  const response = await handlePolicyRequest(makeHost(root),
    request('/cremator/policy?session=session-1'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await payload(response), {
    sessionId: 'session-1',
    windowTokens: 400_000,
    t1BarTokens: 100_000,
    tiered: true,
    policy: {},
    trigger: {
      rebuildBaseline: false,
      baselineTokens: null,
      thresholdTokens: 100_000,
      hostPointTokens: null,
      hostPointSource: 'documented-defaults',
      rearmAt: 100_000,
      rearmCapped: false,
    },
    rearmAt: 100_000,
    effective: {
      enabled: true,
      t1TriggerRatio: 0.25,
      t1Tokens: 100_000,
      t2PostPassRatio: 0.4,
      t2Tokens: 160_001,
      tierLineRatio: 0.4,
      t3Tokens: 160_000,
      t3MaxPercent: 99,
      stopAutoTriggerNearCompaction: true,
    },
    defaults: {
      enabled: true,
      t1TriggerRatio: 0.25,
      t2PostPassRatio: 0.4,
      tierLineRatio: 0.4,
      stopAutoTriggerNearCompaction: true,
    },
    allSessions: {},
    modelSettings: { differentiateModels: false, subagentsInheritParent: false, models: {} },
    modelKeys: [],
    modelKey: null,
    settingsSource: 'session',
    settingsLayer: 'defaults',
    settingsStatus: 'In force: the all-sessions defaults',
    resets: [],
  });
});

test('ISSUE-1438: a cold target on the tier line moves one token over', async (t) => {
  const root = makeRoot(t);
  const response = await handlePolicyRequest(makeHost(root, {
    configWindowTokens: 200_000,
    pruneThresholdTokens: 100_000,
    tieredCompaction: { ...DEFAULT_TIERED_COMPACTION, tierLineRatio: 0.5 },
  }), request('/cremator/policy?session=session-line'));
  assert.equal(response.status, 200);
  const body = await payload(response);
  const trigger = body['trigger'] as Record<string, unknown>;
  assert.equal(trigger['rearmAt'], 100_001,
    'the cold target clears an exact growth point on the tier line');
});

test('ISSUE-1379: the open read applies the window repair and spends its words once',
  async (t) => {
  const root = makeRoot(t);
  const sessions = new Map<string, PolicyRouteSession>([
    ['session-1', { windowTokens: 200_000 }],
  ]);
  const queued = ['Reset the T1 bar to the default: 300000 tokens is above the context window 200000.'];
  let askedWindow: number | null | undefined;
  const host = makeHost(root, {
    sessions,
    readPolicyForWindow: (_sessionId, windowTokens) => {
      askedWindow = windowTokens;
      return { t1TriggerRatio: 0.35 };
    },
    settingsResets: (_sessionId, consume) => {
      const words = [...queued];
      if (consume) queued.length = 0;
      return words;
    },
  });
  const opened = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1&open=1')));
  assert.equal(askedWindow, 200_000, 'the session window is the one the repair sees');
  assert.deepEqual(opened['policy'], { t1TriggerRatio: 0.35 });
  assert.deepEqual(opened['resets'], [
    'Reset the T1 bar to the default: 300000 tokens is above the context window 200000.',
  ]);
  const later = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1')));
  assert.deepEqual(later['resets'], [], 'a later poll does not repeat the words');
});

test('the live session window wins over the configured one', async (t) => {
  const root = makeRoot(t);
  const sessions = new Map<string, PolicyRouteSession>([
    ['session-1', { windowTokens: 200_000 }],
  ]);
  const body = await payload(await handlePolicyRequest(
    makeHost(root, { sessions }), request('/cremator/policy?session=session-1')));
  assert.equal(body['windowTokens'], 200_000);
  assert.deepEqual(body['effective'], {
    enabled: true,
    t1TriggerRatio: 0.5,
    t1Tokens: 100_000,
    t2PostPassRatio: 0.4,
    t2Tokens: 80_001,
    tierLineRatio: 0.4,
    t3Tokens: 80_000,
    t3MaxPercent: 99,
    stopAutoTriggerNearCompaction: true,
  });
});

test('ADR-0112: a live host point is reported but caps neither the line nor the tier-1 number',
  async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 'session-1', { t1TriggerRatio: 0.9 });
    const trigger: PolicyTriggerView = {
      rebuildBaseline: true,
      baselineTokens: 40_000,
      thresholdTokens: 100_000,
      hostPointTokens: 60_000,
      hostPointSource: 'documented-defaults',
      rearmAt: 60_000,
      rearmCapped: true,
    };
    const sessions = new Map<string, PolicyRouteSession>([
      ['session-1', { windowTokens: 200_000, triggerView: () => trigger }],
    ]);
    const body = await payload(await handlePolicyRequest(
      makeHost(root, { store, sessions }), request('/cremator/policy?session=session-1')));
    assert.deepEqual(body['trigger'], trigger);
    assert.equal(body['rearmAt'], 60_000);
    assert.deepEqual(body['effective'], {
      enabled: true,
      t1TriggerRatio: 0.9,
      t1Tokens: 180_000,
      t2PostPassRatio: 0.4,
      t2Tokens: 80_001,
      tierLineRatio: 0.4,
      t3Tokens: 80_000,
      t3MaxPercent: 99,
      stopAutoTriggerNearCompaction: true,
    });
  });

test('an unknown window leaves token counts null and keeps the ratio defaults', async (t) => {
  const root = makeRoot(t);
  const body = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: null }), request('/cremator/policy?session=x')));
  assert.equal(body['windowTokens'], null);
  assert.deepEqual(body['effective'], {
    enabled: true,
    t1TriggerRatio: null,
    t1Tokens: null,
    t2PostPassRatio: 0.4,
    t2Tokens: null,
    tierLineRatio: 0.4,
    t3Tokens: null,
    t3MaxPercent: null,
    stopAutoTriggerNearCompaction: true,
  });
  assert.equal((body['defaults'] as Record<string, unknown>)['t1TriggerRatio'], 0.25);
});

test('the tier-1 number stands on a small window; the line does not clamp it (ADR-0112)', async (t) => {
  const root = makeRoot(t);
  const small = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 128_000 }), request('/cremator/policy?session=small')));
  const smallEffective = small['effective'] as Record<string, unknown>;
  assert.equal(smallEffective['t1Tokens'], 100_000,
    'the displayed tier-1 number is the configured 100,000, not the line');
  assert.equal(smallEffective['t1TriggerRatio'], 0.78125);

  const large = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 400_000 }), request('/cremator/policy?session=large')));
  const largeEffective = large['effective'] as Record<string, unknown>;
  assert.equal(largeEffective['t1Tokens'], 100_000,
    'a large window keeps the configured tier-1 number');
  assert.equal(largeEffective['t1TriggerRatio'], 0.25);
});

test('ADR-0097: the payload carries the unclamped tier-1 bar for the dock', async (t) => {
  const root = makeRoot(t);
  const small = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 128_000 }), request('/cremator/policy?session=small')));
  assert.equal(small['t1BarTokens'], 100_000, 'the bar is not clamped to the line');
  assert.equal((small['effective'] as Record<string, unknown>)['t1Tokens'], 100_000,
    'the firing number is the configured bar');
  assert.equal((small['effective'] as Record<string, unknown>)['t1TriggerRatio'], 0.78125);

  const large = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 400_000 }), request('/cremator/policy?session=large')));
  assert.equal(large['t1BarTokens'], 100_000);
  assert.equal((large['effective'] as Record<string, unknown>)['t1Tokens'], 100_000);

  const half = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 400_000, pruneThresholdTokens: null }),
    request('/cremator/policy?session=half')));
  assert.equal(half['t1BarTokens'], 200_000, 'the half-window default is the bar');
  assert.equal((half['effective'] as Record<string, unknown>)['t1Tokens'], 200_000,
    'ADR-0112: the half-window bar stands; the 40% line does not clamp it');

  const unknown = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: null }), request('/cremator/policy?session=unknown')));
  assert.equal(unknown['t1BarTokens'], null);
});

test('ADR-0097: a stored tier-1 value names no unclamped bar of its own', async (t) => {
  const root = makeRoot(t);
  const sessions = new Map<string, PolicyRouteSession>([['s1', { windowTokens: 200_000 }]]);
  const host = makeHost(root, { sessions });
  const tokenSave = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { pruneThresholdTokens: 90_000 })));
  assert.deepEqual(tokenSave['policy'], { pruneThresholdTokens: 90_000 });
  assert.equal(tokenSave['t1BarTokens'], 90_000, 'the stored absolute bar is the dock bar');
  assert.equal((tokenSave['effective'] as Record<string, unknown>)['t1Tokens'], 90_000,
    'ADR-0112: the firing number is the stored bar, unclamped');

  const ratioSave = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { t1TriggerRatio: 0.2 })));
  assert.deepEqual(ratioSave['policy'], { t1TriggerRatio: 0.2 });
  assert.equal(ratioSave['t1BarTokens'], null);
  assert.equal((ratioSave['effective'] as Record<string, unknown>)['t1Tokens'], 40_000);
});

test('ISSUE-1168: lowering the tier line does not move the reported tier-1 bar', async (t) => {
  const root = makeRoot(t);
  const sessions = new Map<string, PolicyRouteSession>([['s1', { windowTokens: 200_000 }]]);
  const host = makeHost(root, { sessions });
  const before = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1')));
  assert.deepEqual(before['policy'], {}, 'no tier-1 override is stored');
  assert.equal(before['t1BarTokens'], 100_000);
  assert.equal((before['effective'] as Record<string, unknown>)['t1Tokens'], 100_000,
    'ADR-0112: the default 40% line does not clamp the configured 100,000 bar');

  const after = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT',
      { t2PostPassRatio: 0.25, tierLineRatio: 0.3 })));
  assert.deepEqual(after['policy'], { t2PostPassRatio: 0.25, tierLineRatio: 0.3 },
    'the pair is stored exactly as written');
  assert.equal(after['t1BarTokens'], 100_000,
    'the bar the dock draws is the configured 100,000, not the lowered line');
  const beforeEffective = before['effective'] as Record<string, unknown>;
  const effective = after['effective'] as Record<string, unknown>;
  assert.equal(effective['t1Tokens'], 100_000, 'the firing number is not moved by the lowered line');
  assert.equal(effective['t1TriggerRatio'], 0.5);
  assert.equal(effective['enabled'], beforeEffective['enabled']);
  assert.equal(effective['t2PostPassRatio'], 0.25);
  assert.equal(effective['t2Tokens'], 50_001, 'T2 follows its own 25% share');
  assert.equal(effective['t3MaxPercent'], beforeEffective['t3MaxPercent']);
  assert.equal(after['rearmAt'], 100_000, 'the cold view names the same bar');
  assert.equal((after['trigger'] as Record<string, unknown>)['baselineTokens'], null);
});

test('PUT merges partial overrides and the next GET sees them', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  const first = await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'PUT', {
    enabled: false, t1TriggerRatio: 0.3,
  }));
  assert.equal(first.status, 200);
  const firstBody = await payload(first);
  assert.deepEqual(firstBody['policy'], { enabled: false, t1TriggerRatio: 0.3 });
  assert.equal((firstBody['effective'] as Record<string, unknown>)['t1Tokens'], 120_000);
  assert.equal((firstBody['effective'] as Record<string, unknown>)['enabled'], false);

  const second = await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { t2PostPassRatio: 0.3 }));
  assert.deepEqual((await payload(second))['policy'], {
    enabled: false, t1TriggerRatio: 0.3, t2PostPassRatio: 0.3,
  });

  const read = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1')));
  assert.deepEqual(read['policy'], {
    enabled: false, t1TriggerRatio: 0.3, t2PostPassRatio: 0.3,
  });
  assert.ok(existsSync(sessionPolicyPath(root, 's1')));
});

test('ISSUE-1118: a policy PUT merges under the session ledger lock and loses no fact',
  async (t) => {
    const root = makeRoot(t);
    const id = 's-lock';
    const storeA = new SessionPolicyStore();
    const storeB = new SessionPolicyStore();
    const hostA = makeHost(root, { store: storeA });
    const hostB = makeHost(root, { store: storeB });
    const target = resolveSessionStorage(root, id);
    const ledger = await openLedger(target, { nowMs: () => 1 });
    await ledger.close();
    assert.deepEqual(storeA.read(root, id), {});
    assert.deepEqual(storeB.read(root, id), {});
    const first = await handlePolicyRequest(hostA,
      request(`/cremator/policy?session=${id}`, 'PUT', { t1TriggerRatio: 0.4 }));
    assert.equal(first.status, 200);
    const realExec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (String(sql) === 'BEGIN IMMEDIATE') {
        const error = new Error('SQLITE_BUSY: database is locked') as NodeJS.ErrnoException;
        error.code = 'SQLITE_BUSY';
        throw error;
      }
      return realExec.call(this, sql);
    });
    try {
      const refused = await handlePolicyRequest(hostB,
        request(`/cremator/policy?session=${id}`, 'PUT', { t2PostPassRatio: 0.5 }));
      assert.equal(refused.status, 500, 'a write that cannot take the lock is refused');
      assert.match(String((await payload(refused))['error']), /cross-process lock/u);
      const refusedReset = await handlePolicyRequest(hostB,
        request(`/cremator/policy?session=${id}`, 'PUT', { reset: true }));
      assert.equal(refusedReset.status, 500, 'a reset takes the same lock');
      assert.match(String((await payload(refusedReset))['error']), /cross-process lock/u);
      assert.deepEqual(JSON.parse(readFileSync(sessionPolicyPath(root, id), 'utf8')), {
        t1TriggerRatio: 0.4,
      }, 'the refused write and reset published and removed nothing');
    } finally {
      t.mock.restoreAll();
    }
    const second = await handlePolicyRequest(hostB,
      request(`/cremator/policy?session=${id}`, 'PUT', { t2PostPassRatio: 0.3 }));
    assert.equal(second.status, 200);
    assert.deepEqual((await payload(second))['policy'], {
      t1TriggerRatio: 0.4, t2PostPassRatio: 0.3,
    });
  });

test('ISSUE-1126: a pre-mount policy PUT creates the ledger it locks and loses no fact',
  async (t) => {
    const root = makeRoot(t);
    const id = 's-no-ledger';
    const target = resolveSessionStorage(root, id);
    assert.equal(existsSync(target.databasePath), false, 'no mount has opened this session');
    const storeA = new SessionPolicyStore();
    const storeB = new SessionPolicyStore();
    const hostA = makeHost(root, { store: storeA });
    const hostB = makeHost(root, { store: storeB });
    assert.deepEqual(storeA.read(root, id), {});
    assert.deepEqual(storeB.read(root, id), {});
    const first = await handlePolicyRequest(hostA,
      request(`/cremator/policy?session=${id}`, 'PUT', { t1TriggerRatio: 0.4 }));
    assert.equal(first.status, 200);
    assert.ok(existsSync(target.databasePath),
      'the PUT created the session ledger the cross-process lock serializes on');
    const realExec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (String(sql) === 'BEGIN IMMEDIATE') {
        const error = new Error('SQLITE_BUSY: database is locked') as NodeJS.ErrnoException;
        error.code = 'SQLITE_BUSY';
        throw error;
      }
      return realExec.call(this, sql);
    });
    try {
      const refused = await handlePolicyRequest(hostB,
        request(`/cremator/policy?session=${id}`, 'PUT', { t2PostPassRatio: 0.5 }));
      assert.equal(refused.status, 500, 'a pre-mount write that cannot take the lock is refused');
      assert.match(String((await payload(refused))['error']), /cross-process lock/u);
      assert.deepEqual(JSON.parse(readFileSync(sessionPolicyPath(root, id), 'utf8')), {
        t1TriggerRatio: 0.4,
      }, 'the refused write published nothing');
    } finally {
      t.mock.restoreAll();
    }
    const second = await handlePolicyRequest(hostB,
      request(`/cremator/policy?session=${id}`, 'PUT', { t2PostPassRatio: 0.3 }));
    assert.equal(second.status, 200);
    assert.deepEqual((await payload(second))['policy'], {
      t1TriggerRatio: 0.4, t2PostPassRatio: 0.3,
    }, 'the retry merges under the lock and neither fact is lost');
  });

test('ISSUE-1032: the last tier-1 setting saved wins', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { t1TriggerRatio: 0.3 }));
  const tokenSave = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { pruneThresholdTokens: 90_000 })));
  assert.deepEqual(tokenSave['policy'], { pruneThresholdTokens: 90_000 },
    'the token count replaces the ratio');
  assert.equal((tokenSave['effective'] as Record<string, unknown>)['t1Tokens'], 90_000,
    'and the effective bar is the count that was saved');

  const ratioSave = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { t1TriggerRatio: 0.2 })));
  assert.deepEqual(ratioSave['policy'], { t1TriggerRatio: 0.2 },
    'a later ratio replaces the token count');
  assert.equal((ratioSave['effective'] as Record<string, unknown>)['t1Tokens'], 80_000,
    'and the effective bar follows the ratio');
});

test('reset through PUT or POST removes the file and restores defaults', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'PUT', {
    enabled: false, tierLineRatio: 0.5,
  }));
  assert.ok(existsSync(sessionPolicyPath(root, 's1')));

  const reset = await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { reset: true }));
  assert.equal(reset.status, 200);
  const body = await payload(reset);
  assert.deepEqual(body['policy'], {});
  assert.equal((body['effective'] as Record<string, unknown>)['enabled'], true);
  assert.equal(existsSync(sessionPolicyPath(root, 's1')), false);

  await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'POST', {
    enabled: false,
  }));
  const posted = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s1')));
  assert.deepEqual(posted['policy'], { enabled: false });
});

test('bad input answers a 400 JSON error and changes nothing', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  const cases: { request: Request; message: RegExp }[] = [
    { request: request('/cremator/policy'), message: /session is required/u },
    { request: request('/cremator/policy?session=s1', 'PUT', { t1TriggerRatio: 1 }), message: /\[0\.1, 1\)/u },
    { request: request('/cremator/policy?session=s1', 'PUT', { t2PostPassRatio: 0.05 }), message: /\[0\.1, 1\)/u },
    { request: request('/cremator/policy?session=s1', 'PUT', { bogus: 1 }), message: /unknown policy field/u },
    { request: request('/cremator/policy?session=s1', 'PUT', '{ nope'), message: /not valid JSON/u },
    { request: request('/cremator/policy?session=s1', 'PUT', { reset: true, enabled: false }), message: /reset cannot be combined/u },
    { request: request('/cremator/policy?session=..%2Fescape'), message: /not a safe directory name/u },
  ];
  for (const candidate of cases) {
    const response = await handlePolicyRequest(host, candidate.request);
    assert.equal(response.status, 400, candidate.request.url);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await payload(response);
    assert.match(String(body['error']), candidate.message);
  }
  const unsupported = await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'DELETE'));
  assert.equal(unsupported.status, 405);
  assert.match(String((await payload(unsupported))['error']), /method not allowed/u);
  assert.equal(existsSync(sessionPolicyPath(root, 's1')), false);
});

test('a memory-only mount reads an empty policy and refuses a write', async () => {
  const host = makeHost(null);
  const read = await handlePolicyRequest(host, request('/cremator/policy?session=s1'));
  assert.equal(read.status, 200);
  assert.deepEqual((await payload(read))['policy'], {});
  const write = await handlePolicyRequest(host,
    request('/cremator/policy?session=s1', 'PUT', { enabled: false }));
  assert.equal(write.status, 400);
  assert.match(String((await payload(write))['error']), /durable storage root/u);
});

test('registration reuses the webserver registrar seam', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  assert.equal(POLICY_ROUTE_PATH, '/cremator/policy');
  assert.equal(registerPolicyRoute(undefined, host), null);
  assert.equal(registerPolicyRoute({}, host), null);

  const server = stubWebServer();
  const dispose = registerPolicyRoute(server, host);
  assert.equal(typeof dispose, 'function');
  const route = server.routes.get(`prefix ${POLICY_ROUTE_PATH}`);
  assert.ok(route !== undefined);
  assert.equal(route.kind, 'prefix');
  assert.equal(typeof route.handler, 'function');
  assert.equal(route.resource, undefined);
  if (dispose !== null) dispose();
  assert.equal(server.routes.size, 0, 'the disposer removes the route by kind and path');
});

test('ISSUE-936: the route is handler-shaped and serves GET and PUT through the host plane', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  const server = stubWebServer();
  const dispose = registerPolicyRoute(server, host);
  assert.ok(dispose !== null);
  try {
    const read = await throughRoute(server, 'GET', '/cremator/policy?session=s1',
      { host: SITE });
    assert.equal(read.status, 200);
    assert.equal(read.headers['cache-control'], 'no-store');
    assert.equal(JSON.parse(read.body)['sessionId'], 's1');

    const write = await throughRoute(server, 'PUT', '/cremator/policy?session=s1',
      { host: SITE, origin: `http://${SITE}`, 'content-type': 'application/json' },
      JSON.stringify({ enabled: false, t1TriggerRatio: 0.3 }));
    assert.equal(write.status, 200, write.body);
    const written = JSON.parse(write.body) as Record<string, unknown>;
    assert.deepEqual(written['policy'], { enabled: false, t1TriggerRatio: 0.3 });
    assert.ok(existsSync(sessionPolicyPath(root, 's1')), 'the write reached the store');

    const again = await throughRoute(server, 'GET', '/cremator/policy?session=s1', { host: SITE });
    assert.deepEqual((JSON.parse(again.body) as Record<string, unknown>)['policy'], {
      enabled: false, t1TriggerRatio: 0.3,
    });
  } finally {
    if (dispose !== null) dispose();
  }
});

test('ISSUE-936: a write with a foreign or opaque origin is refused and changes nothing', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  const server = stubWebServer();
  const dispose = registerPolicyRoute(server, host);
  assert.ok(dispose !== null);
  try {
    const body = JSON.stringify({ enabled: false });
    const json = { 'content-type': 'application/json' };
    const refused = [
      { title: 'another origin',
        headers: { host: SITE, origin: 'http://evil.example', ...json } },
      { title: 'an opaque origin', headers: { host: SITE, origin: 'null', ...json } },
      { title: 'a cross-site marker',
        headers: { host: SITE, origin: `http://${SITE}`, 'sec-fetch-site': 'cross-site', ...json } },
    ];
    for (const candidate of refused) {
      const answer = await throughRoute(server, 'PUT', '/cremator/policy?session=s1',
        candidate.headers, body);
      assert.equal(answer.status, 403, candidate.title);
      assert.match(String((JSON.parse(answer.body) as Record<string, unknown>)['error']),
        /same-origin/u, candidate.title);
    }
    assert.equal(existsSync(sessionPolicyPath(root, 's1')), false,
      'every refused write left the store untouched');
    const read = await throughRoute(server, 'GET', '/cremator/policy?session=s1', { host: SITE });
    assert.equal(read.status, 200, 'reads keep working without an Origin');
    assert.deepEqual((JSON.parse(read.body) as Record<string, unknown>)['policy'], {});
  } finally {
    if (dispose !== null) dispose();
  }
});

test('a write with no Origin (the DSH desktop shell strips it) is accepted', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root);
  const server = stubWebServer();
  const dispose = registerPolicyRoute(server, host);
  assert.ok(dispose !== null);
  try {
    const body = JSON.stringify({ enabled: false, t1TriggerRatio: 0.3 });
    const write = await throughRoute(server, 'PUT', '/cremator/policy?session=s1',
      { host: SITE, 'content-type': 'application/json' }, body);
    assert.equal(write.status, 200, write.body);
    assert.deepEqual((JSON.parse(write.body) as Record<string, unknown>)['policy'],
      { enabled: false, t1TriggerRatio: 0.3 });
    assert.ok(existsSync(sessionPolicyPath(root, 's1')), 'the write reached the store');
  } finally {
    if (dispose !== null) dispose();
  }
});

test('ISSUE-958: a throwing register is named once; no web server stays silent', () => {
  const host = makeHost(null);
  const warnings: string[] = [];
  const journaled: Record<string, unknown>[] = [];
  const reporter = {
    warn: (message: string) => { warnings.push(message); },
    journal: (fields: Record<string, unknown>) => { journaled.push(fields); },
  };
  assert.equal(registerPolicyRoute(undefined, host, reporter), null);
  assert.equal(registerPolicyRoute({}, host, reporter), null);
  assert.equal(warnings.length, 0, 'a host with no web server is not an error');
  assert.equal(journaled.length, 0, 'a host with no web server journals nothing');

  assert.equal(registerPolicyRoute({
    register() { throw new Error('duplicate route prefix /cremator/policy'); },
  }, host, reporter), null);
  assert.equal(warnings.length, 1, 'one warn line for the thrown registration');
  assert.match(warnings[0] ?? '', /endpoint registration failed for \/cremator\/policy/u);
  assert.match(warnings[0] ?? '', /duplicate route/u);
  assert.equal(journaled.length, 1, 'one journal line for the thrown registration');
  assert.equal(journaled[0]?.['route'], POLICY_ROUTE_PATH);
  assert.match(String(journaled[0]?.['reason']), /duplicate route/u);
});

test('ISSUE-1034: tiered mode with no bar reports the half the latch fires at', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root, { pruneThresholdTokens: null });
  const effective = (await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1'))))['effective'] as Record<string, unknown>;
  assert.equal(effective['t1TriggerRatio'], 0.5);
  assert.equal(effective['t1Tokens'], 200_000,
    'ADR-0112: the half-window bar stands; the 40% tier line does not clamp it');
});

test('ISSUE-1197: the T2 and T3 token readouts use the latch formulas, and a T2 above T3 is stored',
  async (t) => {
  const root = makeRoot(t);
  const sessions = new Map<string, PolicyRouteSession>([
    ['session-1', { windowTokens: 100_001 }],
  ]);
  const host = makeHost(root, { sessions });
  const inverted = await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1', 'PUT',
      { t2PostPassRatio: 0.45, tierLineRatio: 0.33 }));
  assert.equal(inverted.status, 200, 'ADR-0112 accepts a T2 above the T3 line');
  const invertedBody = await payload(inverted);
  assert.deepEqual(invertedBody['policy'], { t2PostPassRatio: 0.45, tierLineRatio: 0.33 },
    'the named pair is stored exactly as written');
  const invertedEffective = invertedBody['effective'] as Record<string, unknown>;
  assert.equal(invertedEffective['t2PostPassRatio'], 0.45, 'the T2 share reads back unchanged');
  assert.equal(invertedEffective['t2Tokens'], 45_001, 'T2 is floor(0.45 × 100,001) + 1');
  assert.equal(invertedEffective['tierLineRatio'], 0.33);
  assert.equal(invertedEffective['t3Tokens'], 33_001, 'T3 is the tier line: ceil');
  const written = await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1', 'PUT',
      { t2PostPassRatio: 0.33, tierLineRatio: 0.45 }));
  assert.equal(written.status, 200);
  const effective = (await payload(written))['effective'] as Record<string, unknown>;
  assert.equal(effective['t2Tokens'], 33_001, 'T2 is the first reading over 33%: floor + 1');
  assert.equal(effective['t3Tokens'], 45_001, 'T3 is the tier line: ceil');
});

test('ISSUE-1197: an unrelated patch preserves a stale inherited T2 instead of clamping it',
  async (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  store.write(root, 'session-1', { t2PostPassRatio: 0.45 });
  const sessions = new Map<string, PolicyRouteSession>([
    ['session-1', { windowTokens: 200_000 }],
  ]);
  const host = makeHost(root, { sessions, store });
  const written = await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1', 'PUT', { enabled: false }));
  assert.equal(written.status, 200);
  const body = await payload(written);
  assert.equal((body['policy'] as Record<string, unknown>)['t2PostPassRatio'], 0.45,
    'the stale share is saved exactly as it was stored');
  const effective = body['effective'] as Record<string, unknown>;
  assert.equal(effective['t2PostPassRatio'], 0.45);
  assert.equal(effective['t2Tokens'], 90_001, 'T2 is floor(0.45 × 200,000) + 1');
});

test('ISSUE-1197: whole percents 50/40 are stored, T1 stays independent and the T3 cap holds',
  async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    const windowTokens = 200_000;
    const hostPointTokens = 70_000;
    const target = Math.min(windowTokens / 2 + 100_000, hostPointTokens,
      Math.ceil(windowTokens * 0.7));
    const trigger: PolicyTriggerView = {
      rebuildBaseline: true,
      baselineTokens: windowTokens / 2,
      thresholdTokens: 100_000,
      hostPointTokens,
      hostPointSource: 'documented-defaults',
      rearmAt: target,
      rearmCapped: target < windowTokens / 2 + 100_000,
    };
    const sessions = new Map<string, PolicyRouteSession>([
      ['s-50-40', { windowTokens, triggerView: () => trigger }],
    ]);
    const written = await handlePolicyRequest(makeHost(root, { store, sessions }),
      request('/cremator/policy?session=s-50-40', 'PUT',
        { t1TriggerRatio: 0.25, t2PostPassRatio: 0.5, tierLineRatio: 0.4 }));
    assert.equal(written.status, 200, 'T2 50 above T3 40 is not a refusal');
    const body = await payload(written);
    assert.deepEqual(body['policy'],
      { t1TriggerRatio: 0.25, t2PostPassRatio: 0.5, tierLineRatio: 0.4 },
      'all three shares are stored as written');
    const effective = body['effective'] as Record<string, unknown>;
    assert.equal(effective['t2PostPassRatio'], 0.5, 'T2 50 reads back unchanged');
    assert.equal(effective['t1TriggerRatio'], 0.25, 'T1 is not ordered against the pair');
    assert.equal(effective['t1Tokens'], 50_000);
    assert.equal(effective['tierLineRatio'], 0.4, 'the host point no longer caps the active T3');
    assert.equal(effective['t3Tokens'], 80_000);
    assert.equal(effective['t3MaxPercent'], 99, 'the reported ceiling is the range ceiling');
  });

test('ISSUE-1197: a stored tier-1 ratio above the line reports its own effective value',
  async (t) => {
    const root = makeRoot(t);
    const sessions = new Map<string, PolicyRouteSession>([
      ['session-1', { windowTokens: 200_000 }],
    ]);
    const host = makeHost(root, { sessions });
    const written = await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { t1TriggerRatio: 0.8 }));
    const body = await payload(written);
    assert.deepEqual(body['policy'], { t1TriggerRatio: 0.8 },
      'the file keeps the value the drag wrote');
    const effective = body['effective'] as Record<string, unknown>;
    assert.equal(effective['t1TriggerRatio'], 0.8, 'ADR-0112: the panel is shown the stored 80%');
    assert.equal(effective['t1Tokens'], 160_000, 'and the count that will fire');
  });

test('ISSUE-998: the retired tier-schedule keys stay ignored', async (t) => {
  const root = makeRoot(t);
  const written = await handlePolicyRequest(makeHost(root),
    request('/cremator/policy?session=s1', 'PUT',
      { t2MinT1Count: 3, t3MinT2Count: 1, tierLineRatio: 0.6 }));
  assert.equal(written.status, 200);
  const body = await payload(written);
  assert.deepEqual(body['policy'], { tierLineRatio: 0.6 },
    'the retired names never become overrides');
  assert.equal((body['effective'] as Record<string, unknown>)['tierLineRatio'], 0.6);
});

test('ADR-0106: a stored 0.9 tier line is shown at the effective cap, not rewritten',
  async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    const sessionsAt = (windowTokens: number, hostPointTokens: number) => {
      const uncapped = windowTokens / 2 + 100_000;
      const target = Math.min(uncapped, hostPointTokens, Math.ceil(windowTokens * 0.7));
      const trigger: PolicyTriggerView = {
        rebuildBaseline: true,
        baselineTokens: windowTokens / 2,
        thresholdTokens: 100_000,
        hostPointTokens,
        hostPointSource: 'documented-defaults',
        rearmAt: target,
        rearmCapped: target < uncapped,
      };
      return new Map<string, PolicyRouteSession>([
        ['s-line', { windowTokens, triggerView: () => trigger }],
      ]);
    };
    const small = sessionsAt(200_000, 134_464);
    const written = await handlePolicyRequest(makeHost(root, { store, sessions: small }),
      request('/cremator/policy?session=s-line', 'PUT', { tierLineRatio: 0.9 }));
    const writtenBody = await payload(written);
    assert.deepEqual(writtenBody['policy'], { tierLineRatio: 0.9 },
      'the stored slider value is kept verbatim');
    const writtenEffective = writtenBody['effective'] as Record<string, unknown>;
    assert.equal(writtenEffective['tierLineRatio'], 0.9,
      'ADR-0112: the host point no longer caps the effective T3');
    assert.equal(writtenEffective['t3Tokens'], 180_000);
    assert.equal(writtenEffective['t3MaxPercent'], 99);

    const read = await payload(await handlePolicyRequest(
      makeHost(root, { store, sessions: small }), request('/cremator/policy?session=s-line')));
    assert.deepEqual(read['policy'], { tierLineRatio: 0.9 });
    const smallEffective = read['effective'] as Record<string, unknown>;
    assert.equal(smallEffective['tierLineRatio'], 0.9,
      'the next read is the stored 90%, uncapped');
    assert.equal(smallEffective['t3MaxPercent'], 99);

    const large = await payload(await handlePolicyRequest(
      makeHost(root, { store, sessions: sessionsAt(400_000, 320_000) }),
      request('/cremator/policy?session=s-line')));
    assert.deepEqual(large['policy'], { tierLineRatio: 0.9 },
      'the same stored value on the same session id');
    const largeEffective = large['effective'] as Record<string, unknown>;
    assert.equal(largeEffective['tierLineRatio'], 0.9);
    assert.equal(largeEffective['t3Tokens'], 360_000);
    assert.equal(largeEffective['t3MaxPercent'], 99);
    assert.equal(large['rearmAt'], 280_000,
      'the top-level target carries the 70% stop-line cap');
    const largeTrigger = large['trigger'] as Record<string, unknown>;
    assert.equal(largeTrigger['rearmAt'], 280_000);
    assert.equal(largeTrigger['rearmCapped'], true,
      'the 300,000 target is capped by the stop line, not the 320,000 host point');
  });

test('ISSUE-1196: an existing session reports the window its model header names', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root, {
    configWindowTokens: null,
    resolveWindowTokens: async sessionId =>
      sessionId === 'existing' ? 128_000 : null,
  });
  const body = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=existing')));
  assert.equal(body['windowTokens'], 128_000,
    'the lazily resolved window is shown before the first request');
  const effective = body['effective'] as Record<string, unknown>;
  assert.equal(effective['t1Tokens'], 100_000,
    'ADR-0112: the token counts are real: the 100,000 bar stands, unclamped');
  assert.equal(effective['t2Tokens'], 51_201);
  assert.equal(effective['t3Tokens'], 51_200);
});

test('ISSUE-1196: a live entry wins over the lazy existing-session window', async (t) => {
  const root = makeRoot(t);
  let asked = 0;
  const sessions = new Map<string, PolicyRouteSession>([
    ['live', { windowTokens: 200_000 }],
  ]);
  const host = makeHost(root, {
    configWindowTokens: null,
    sessions,
    resolveWindowTokens: async () => { asked += 1; return 999_999; },
  });
  const body = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=live')));
  assert.equal(body['windowTokens'], 200_000);
  assert.equal(asked, 0, 'a live window never asks the host session list');
});

test('ISSUE-1196: an unknown model stays null rather than inventing a window', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root, {
    configWindowTokens: null,
    resolveWindowTokens: async () => null,
  });
  const body = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=unknown-model')));
  assert.equal(body['windowTokens'], null);
  const effective = body['effective'] as Record<string, unknown>;
  assert.equal(effective['t1Tokens'], null);
  assert.equal(effective['t2Tokens'], null);
  assert.equal(effective['t3Tokens'], null);
  assert.equal((body['policy'] as Record<string, unknown>)['tierLineRatio'], undefined,
    'no stored line is invented either');
});

test('ISSUE-1196: two reads of the same provider/model use one resolution', async (t) => {
  const root = makeRoot(t);
  const cache = new Map<string, number>();
  let calls = 0;
  const providerModel = () => 'deepseek-official/deepseek-chat';
  const host = makeHost(root, {
    configWindowTokens: null,
    resolveWindowTokens: async () => {
      const key = providerModel();
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      calls += 1;
      cache.set(key, 128_000);
      return 128_000;
    },
  });
  const first = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=first')));
  const second = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=second')));
  assert.equal(first['windowTokens'], 128_000);
  assert.equal(second['windowTokens'], 128_000);
  assert.equal(calls, 1, 'the second read came from the cache');
});



test('ISSUE-1377: a bar above the context window is refused at save, naming both numbers', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root, { configWindowTokens: 400_000 });
  const response = await handlePolicyRequest(host, request(
    '/cremator/policy?session=session-1', 'PUT', { pruneThresholdTokens: 520_000 }));
  assert.equal(response.status, 400, 'the save is refused, not clamped');
  const body = await payload(response);
  assert.match(String(body['error']), /520000/, 'the refused value is named');
  assert.match(String(body['error']), /400000/, 'the window it is above is named');
  assert.equal(host.readPolicy('session-1')['pruneThresholdTokens'], undefined,
    'nothing was stored');
});

test('ISSUE-1377: a stored bar a shrunken window has overtaken is reported, never clamped', async (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  store.write(root, 'session-1', { pruneThresholdTokens: 420_000 });
  const body = await payload(await handlePolicyRequest(
    makeHost(root, { store, configWindowTokens: 300_000 }),
    request('/cremator/policy?session=session-1')));
  assert.equal(body['windowTokens'], 300_000);
  assert.equal(body['t1BarTokens'], 420_000,
    'the saved bar is drawn as it was saved, not cut to the window');
  assert.ok((body['t1BarTokens'] as number) > (body['windowTokens'] as number),
    'the popover can see that the bar is above the window');
});

test('ISSUE-1377: a session with no latch still answers a next-fire line', async (t) => {
  const root = makeRoot(t);
  const body = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 400_000 }),
    request('/cremator/policy?session=session-fork')));
  const trigger = body['trigger'] as Record<string, unknown>;
  assert.notEqual(trigger, null, 'a cold view is answered, not null');
  assert.equal(trigger['baselineTokens'], null, 'no baseline yet');
  assert.equal(trigger['rearmAt'], 100_000,
    'one bar above zero, capped by nothing on this window: the configured 100,000');
  assert.equal(body['rearmAt'], 100_000);
});

test("ISSUE-1421: a cold session's next-fire bar is the model entry's bar, not a second chain",
  async (t) => {
  const root = makeRoot(t);
  const sessions = new Map([['s-cold-entry', {
    windowTokens: 200_000, windowProvider: 'deepseek', windowModel: 'chat',
  } as PolicyRouteSession]]);
  const host = makeHost(root, {
    sessions,
    modelSettings: () => ({
      differentiateModels: true, subagentsInheritParent: false,
      models: { 'deepseek/chat': { t1Percent: 30 } },
    }),
  });
  const body = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-cold-entry')));
  assert.equal(body['t1BarTokens'], 60_000,
    "the slider reports the entry's 30% of 200,000");
  const trigger = body['trigger'] as Record<string, unknown>;
  assert.equal(trigger['thresholdTokens'], 60_000,
    'the cold next-fire line uses the same entry-aware bar, not the configured 100,000');
  assert.equal(trigger['rearmAt'], 60_000,
    'the next fire is one bar above zero');
});

test('ISSUE-1377: a saved bar reaches the live latch at the save, not at the next boundary', async (t) => {
  const root = makeRoot(t);
  const applied: string[] = [];
  const host = makeHost(root, { applyPolicyNow: sessionId => { applied.push(sessionId); } });
  const response = await handlePolicyRequest(host,
    request('/cremator/policy?session=session-1', 'PUT', { t1TriggerRatio: 0.2 }));
  assert.equal(response.status, 200);
  assert.deepEqual(applied, ['session-1'], 'the mount applied the saved file once');
});

function parsedDefaults(stored: StoredSessionDefaults): SessionDefaults {
  return {
    ...(stored.enabled === undefined ? {} : { enabled: stored.enabled }),
    ...(stored.t1Percent === undefined ? {} : { t1TriggerRatio: stored.t1Percent / 100 }),
    ...(stored.t2Percent === undefined ? {} : { t2PostPassRatio: stored.t2Percent / 100 }),
    ...(stored.t3Percent === undefined ? {} : { tierLineRatio: stored.t3Percent / 100 }),
    ...(stored.stopAutoTriggerNearCompaction === undefined ? {} : {
      stopAutoTriggerNearCompaction: stored.stopAutoTriggerNearCompaction }),
  };
}

test('ISSUE-1395: reset, save-as-default and the model record reach every live latch at the save',
  async (t) => {
    const root = makeRoot(t);
    const applied: string[] = [];
    let defaults: SessionDefaults = {};
    let modelRecord: unknown = {
      differentiateModels: false, subagentsInheritParent: false, models: {},
    };
    const sessions = new Map<string, PolicyRouteSession>([
      ['session-1', { windowTokens: 400_000, windowProvider: 'p', windowModel: 'm' }],
      ['session-2', { windowTokens: 400_000 }],
    ]);
    const host = makeHost(root, {
      sessions,
      applyPolicyNow: sessionId => { applied.push(sessionId); },
      readDefaults: () => defaults,
      saveDefaults: async stored => { defaults = parsedDefaults(stored); },
      modelSettings: () => modelRecord,
      saveModelSettings: async settings => { modelRecord = settings; },
    });

    await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { t1TriggerRatio: 0.2 }));
    assert.deepEqual(applied, ['session-1']);
    applied.length = 0;

    const reset = await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { reset: true }));
    assert.equal(reset.status, 200);
    assert.deepEqual(applied, ['session-1'], 'the cleared record reaches the live latch');

    applied.length = 0;
    await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { reset: true }));
    assert.deepEqual(applied, []);

    const saved = await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { saveAsDefault: true }));
    assert.equal(saved.status, 200);
    assert.deepEqual(applied, ['session-1', 'session-2']);

    applied.length = 0;
    await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { saveAsDefault: true }));
    assert.deepEqual(applied, []);

    applied.length = 0;
    const record = { differentiateModels: true, models: { 'p/m': { t1Percent: 50 } } };
    await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { modelSettings: record }));
    assert.deepEqual(applied, ['session-1', 'session-2']);
    applied.length = 0;
    await handlePolicyRequest(host,
      request('/cremator/policy?session=session-1', 'PUT', { modelSettings: record }));
    assert.deepEqual(applied, []);

    applied.length = 0;
    await handlePolicyRequest(host, request('/cremator/policy', 'PUT', { resetDefaults: true }));
    assert.deepEqual(applied, ['session-1', 'session-2']);
    applied.length = 0;
    await handlePolicyRequest(host, request('/cremator/policy', 'PUT', { resetDefaults: true }));
    assert.deepEqual(applied, []);
  });

test('ISSUE-1382: the dock reads the latch\'s own stand-down decision, not a second rule', async (t) => {
  assert.equal(t1StoodDownOf(true, false), true, 'a pass that left the depth over the line');
  assert.equal(t1StoodDownOf(true, true), false, 'a summary baseline is a fresh cycle');
  assert.equal(t1StoodDownOf(false, false), false, 'a pass that left it under the line');
  const root = makeRoot(t);
  const trigger: PolicyTriggerView = {
    rebuildBaseline: false,
    baselineTokens: 112_507,
    thresholdTokens: 60_000,
    hostPointTokens: 400_000,
    hostPointSource: 'documented-defaults',
    rearmAt: 172_507,
    rearmCapped: false,
    foldArmed: true,
    foldAtTokens: 400_000,
    foldAtSource: 'compaction-point',
    ...(t1StoodDownOf(true, false) ? { stoodDown: true, stoodDownAtTokens: 400_000 } : {}),
  };
  const sessions = new Map<string, PolicyRouteSession>([
    ['session-1', { windowTokens: 500_000, triggerView: () => trigger }],
  ]);
  const body = await payload(await handlePolicyRequest(
    makeHost(root, { configWindowTokens: 500_000, sessions }),
    request('/cremator/policy?session=session-1')));
  const answered = body['trigger'] as Record<string, unknown>;
  assert.equal(answered['stoodDown'], true, 'the popover is told the tier is stood down');
  assert.equal(answered['stoodDownAtTokens'], 400_000, 'and the point the fold runs at');
});
test('ISSUE-1382: a stood-down tier 1 reaches the dock, so it can name the point instead of a fire', async (t) => {
  const root = makeRoot(t);
  const host = makeHost(root, { sessions: new Map([['session-1', {
    windowTokens: 500_000,
    triggerView: () => ({ rebuildBaseline: false, baselineTokens: 112_507,
      thresholdTokens: 60_000, hostPointTokens: 400_000,
      hostPointSource: 'documented-defaults', rearmAt: 172_507, rearmCapped: false,
      foldArmed: true, foldAtTokens: 400_000, foldAtSource: 'compaction-point',
      ...(t1StoodDownOf(true, false) ? { stoodDown: true, stoodDownAtTokens: 400_000 } : {}) }),
  }]]) });
  const body = await payload(await handlePolicyRequest(host, request('/cremator/policy?session=session-1')));
  const trigger = body['trigger'] as Record<string, unknown>;
  assert.equal(trigger['stoodDown'], true, 'the dock learns the tier is stood down');
  assert.equal(trigger['stoodDownAtTokens'], 400_000, 'and the host point the fold will run at');
  assert.equal(trigger['foldAtTokens'], 400_000);
});

test('the policy read answers the per-model record and names the layer in force',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const sessions = new Map([['s-model', {
      windowTokens: 200_000, windowProvider: 'deepseek', windowModel: 'chat',
    } as PolicyRouteSession]]);
    let asks = 0;
    const host = makeHost(root, {
      sessions,
      modelSettings: () => ({
        differentiateModels: true, subagentsInheritParent: false,
        models: { 'deepseek/chat': { enabled: false, t1Percent: 30 } },
      }),
      modelKeys: async () => { asks += 1; return ['deepseek/chat', 'x/y']; },
    });
    const body = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=s-model&open=1')));
    assert.deepEqual(body['modelSettings'], {
      differentiateModels: true, subagentsInheritParent: false,
      models: { 'deepseek/chat': { enabled: false, t1Percent: 30 } },
    });
    assert.deepEqual(body['modelKeys'], ['deepseek/chat', 'x/y']);
    assert.equal(body['modelKey'], 'deepseek/chat');
    const effective = body['effective'] as Record<string, unknown>;
    assert.equal(effective['enabled'], false,
      "ISSUE-1421: the entry's off switch is the payload state, the same one the status line names");
    assert.equal(body['settingsLayer'], 'mixed');
    assert.equal(body['settingsStatus'], "In force: this model's entry for the automatic trigger "
      + 'switch and the T1 size; the all-sessions defaults for the tier 2 share, the tier 3 line '
      + 'and the stop near compaction switch');
    assert.equal(asks, 1, "the popover's open is the one list moment");

    await handlePolicyRequest(host, request('/cremator/policy?session=s-model', 'PUT',
      { t1TriggerRatio: 0.5 }));
    const after = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=s-model')));
    assert.equal(after['settingsLayer'], 'mixed');
    assert.match(String(after['settingsStatus']),
      /this session's own saved settings for the T1 size/,
      'the size the owner saved is the session\'s, and the line says so');
    assert.equal((after['effective'] as Record<string, unknown>)['enabled'], false,
      "ISSUE-1421: the entry's switch still answers the state after a session write");
  });

test('ISSUE-1403: a file naming one value does not name the layer that holds the bar',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 's1', { stopAutoTriggerNearCompaction: true });
    const host = makeHost(root, {
      store,
      sessions: new Map([['s1', {
        windowTokens: 200_000, windowProvider: 'deepseek', windowModel: 'chat',
      } as PolicyRouteSession]]),
      modelSettings: () => ({
        differentiateModels: true, subagentsInheritParent: false,
        models: { 'deepseek/chat': { t1Percent: 20 } },
      }),
    });
    const body = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=s1')));
    assert.equal(body['t1BarTokens'], 40_000, 'the bar in force is the entry 20% of 200,000');
    assert.equal(body['settingsLayer'], 'mixed',
      'the file, the entry and the defaults each supply a value');
    assert.equal(body['settingsStatus'], "In force: this session's own saved settings for the "
      + "stop near compaction switch; this model's entry for the T1 size; the all-sessions "
      + 'defaults for the automatic trigger switch, the tier 2 share and the tier 3 line');
    assert.notEqual(body['settingsStatus'], "In force: this session's own saved settings",
      'the bare sentence was the fault: it named the file over a bar the file never set');

    const fullRoot = makeRoot(t);
    const fullStore = new SessionPolicyStore();
    fullStore.write(fullRoot, 's1', {
      enabled: true, t1TriggerRatio: 0.2, t2PostPassRatio: 0.4, tierLineRatio: 0.4,
      stopAutoTriggerNearCompaction: true,
    });
    const full = await payload(await handlePolicyRequest(makeHost(fullRoot, {
      store: fullStore,
      sessions: new Map([['s1', {
        windowTokens: 200_000, windowProvider: 'deepseek', windowModel: 'chat',
      } as PolicyRouteSession]]),
    }), request('/cremator/policy?session=s1')));
    assert.equal(full['settingsLayer'], 'session');
    assert.equal(full['settingsStatus'], "In force: this session's own saved settings");
  });

test('ISSUE-1404: one place names the window a journal row acted under', () => {
  assert.equal(windowSourceOf(640_000, 200_000), 'config',
    'a configured window is the config, whatever the host answered for the pair');
  assert.equal(windowSourceOf(null, 200_000), 'host-model-info',
    "with nothing configured, the number is the host's answer");
  assert.equal(windowSourceOf(null, null), null, 'no window in force states no source');
});

test('a host whose model list throws still answers the record',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const sessions = new Map([['s-model', {
      windowTokens: 200_000, windowProvider: 'p', windowModel: 'm',
    } as PolicyRouteSession]]);
    const host = makeHost(root, {
      sessions,
      modelSettings: () => ({ differentiateModels: false }),
      modelKeys: async () => { throw new Error('no catalog'); },
    });
    const body = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=s-model')));
    assert.deepEqual(body['modelKeys'], []);
    assert.equal((body['modelSettings'] as Record<string, unknown>)['differentiateModels'], false);
  });
test('the model list is asked at the open and the two saves, and nowhere else',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    let asks = 0;
    let last: readonly string[] = [];
    const host = makeHost(root, {
      sessions: new Map([['s1', {
        windowTokens: 200_000, windowProvider: 'p', windowModel: 'm',
      } as PolicyRouteSession]]),
      modelKeys: async () => { asks += 1; last = ['p/m']; return last; },
      readModelKeys: () => last,
      modelSettings: () => ({ differentiateModels: false, models: {} }),
      saveModelSettings: async () => undefined,
      saveDefaults: async () => undefined,
    });
    await handlePolicyRequest(host, request('/cremator/policy?session=s1&open=1'));
    assert.equal(asks, 1, 'popover open: 1');
    await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'PUT',
      { t1TriggerRatio: 0.5 }));
    assert.equal(asks, 1, 'slider save: 0');
    await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'PUT', { reset: true }));
    assert.equal(asks, 1, 'session reset: 0');
    await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'PUT',
      { saveAsDefault: true }));
    assert.equal(asks, 1, 'saveAsDefault: 0, its answer is not one of the three moments');
    await handlePolicyRequest(host, request('/cremator/policy?session=s1', 'PUT',
      { modelSettings: { differentiateModels: true, models: {} } }));
    assert.equal(asks, 2, 'modelSettings save: 1');
    await handlePolicyRequest(host, request('/cremator/policy?defaults=1'));
    assert.equal(asks, 2, 'config page read: 0');
    await handlePolicyRequest(host, request('/cremator/policy', 'PUT', { resetDefaults: true }));
    assert.equal(asks, 2, 'defaults reset: 0');
  });

test('the status line names the parent settings a subagent runs, not its own layers',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const host = makeHost(root, {
      sessions: new Map([
        ['child', { windowTokens: 100_000, windowProvider: 'p', windowModel: 'child' } as PolicyRouteSession],
        ['parent', { windowTokens: 400_000, windowProvider: 'p', windowModel: 'parent' } as PolicyRouteSession],
      ]),
      parentSessionOf: id => (id === 'child' ? 'parent' : null),
      modelSettings: () => ({
        differentiateModels: true, subagentsInheritParent: true,
        models: { 'p/parent': { enabled: false, t1Percent: 30 } },
      }),
    });
    const body = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=child')));
    assert.equal(body['settingsSource'], 'parent');
    assert.equal(body['settingsLayer'], 'mixed');
    assert.equal(body['settingsStatus'], "In force: the parent session's model entry for the "
      + 'automatic trigger switch and the T1 size; the all-sessions defaults for the tier 2 '
      + 'share, the tier 3 line and the stop near compaction switch');
  });

test('an entry above the window keeps its off switch and the line names the refused size',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const host = makeHost(root, {
      sessions: new Map([['s1', {
        windowTokens: 100_000, windowProvider: 'p', windowModel: 'm',
      } as PolicyRouteSession]]),
      modelSettings: () => ({
        differentiateModels: true, subagentsInheritParent: false,
        models: { 'p/m': { enabled: false, t1Tokens: 500_000 } },
      }),
    });
    const body = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=s1')));
    assert.equal(body['settingsLayer'], 'mixed');
    assert.equal(body['settingsStatus'], "In force: this model's entry for the automatic "
      + 'trigger switch; the all-sessions defaults for the T1 size, the tier 2 share, the tier 3 '
      + "line and the stop near compaction switch, the model entry's T1 size refused: above the "
      + 'window');
  });
test('the T1 slider and count show the model entry in force, else today\'s value',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const session = { windowTokens: 200_000, windowProvider: 'p', windowModel: 'm' } as PolicyRouteSession;
    const withEntry = makeHost(root, {
      sessions: new Map([['s1', session]]),
      readDefaults: () => ({ t1TriggerRatio: 0.3 }),
      modelSettings: () => ({ differentiateModels: true, subagentsInheritParent: false,
        models: { 'p/m': { t1Percent: 50 } } }),
    });
    const entry = await payload(await handlePolicyRequest(withEntry,
      request('/cremator/policy?session=s1')));
    const effective = entry['effective'] as Record<string, unknown>;
    assert.equal(entry['t1BarTokens'], 100_000, 'the count is the entry\'s bar, not 60,000');
    assert.equal(effective['t1TriggerRatio'], 0.5, 'the share is the entry\'s, not 0.3');
    assert.equal(effective['t1Tokens'], 100_000, 'the effective count is the entry\'s bar too');

    const withoutEntry = makeHost(root, {
      sessions: new Map([['s1', session]]),
      readDefaults: () => ({ t1TriggerRatio: 0.3 }),
      modelSettings: () => ({ differentiateModels: false, models: {} }),
    });
    const plain = await payload(await handlePolicyRequest(withoutEntry,
      request('/cremator/policy?session=s1')));
    assert.equal(plain['t1BarTokens'], 60_000, 'with the switch off the slider keeps today\'s 60,000');
    assert.equal((plain['effective'] as Record<string, unknown>)['t1TriggerRatio'], 0.3,
      'and today\'s 30%, not an invented number');
  });

test('a subagent with the override on shows the parent\'s bar, not its own',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 's1', { t1TriggerRatio: 0.3 });
    store.write(root, 'p1', {});
    const host = makeHost(root, {
      store,
      sessions: new Map<string, PolicyRouteSession>([
        ['s1', { windowTokens: 200_000, windowProvider: 'c', windowModel: 'm' }],
        ['p1', { windowTokens: 200_000, windowProvider: 'p', windowModel: 'm' }],
      ]),
      parentSessionOf: () => 'p1',
      modelSettings: () => ({ differentiateModels: true, subagentsInheritParent: true,
        models: { 'p/m': { t1Percent: 50 } } }),
    });
    const body = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=s1')));
    const effective = body['effective'] as Record<string, unknown>;
    assert.equal(body['settingsSource'], 'parent', 'the parent is the layer in force');
    assert.equal(body['t1BarTokens'], 100_000, 'the shown count is the parent\'s 100,000');
    assert.equal(effective['t1TriggerRatio'], 0.5, 'and the shown share is the parent\'s 0.5');
    assert.equal(effective['t1Tokens'], 100_000, 'the effective count follows the parent');
    assert.equal(body['settingsStatus'], "In force: the parent session's model entry for the "
      + 'T1 size; the all-sessions defaults for the automatic trigger switch, the tier 2 share, '
      + 'the tier 3 line and the stop near compaction switch',
      'the status line names that same layer');
  });
test('a subagent with the override on answers only the parent\'s file',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 's1', { t1TriggerRatio: 0.3, t2PostPassRatio: 0.45, tierLineRatio: 0.6 });
    store.write(root, 'p1', { enabled: false, t1TriggerRatio: 0.7, t2PostPassRatio: 0.5,
      tierLineRatio: 0.8 });
    const sessions = () => new Map<string, PolicyRouteSession>([
      ['s1', { windowTokens: 100_000, windowProvider: 'c', windowModel: 'm' }],
      ['p1', { windowTokens: 100_000, windowProvider: 'p', windowModel: 'm' }],
    ]);
    const on = makeHost(root, { store, sessions: sessions(), parentSessionOf: () => 'p1',
      modelSettings: () => ({ differentiateModels: true, subagentsInheritParent: true,
        models: {} }) });
    const body = await payload(await handlePolicyRequest(on,
      request('/cremator/policy?session=s1')));
    const effective = body['effective'] as Record<string, unknown>;
    assert.deepEqual(body['policy'], {},
      'no field still holds the child\'s own stored share');
    assert.equal(body['t1BarTokens'], 70_000, 'the bar in force is the parent\'s 70,000');
    assert.equal(effective['enabled'], false, 'the parent\'s switch is off');
    assert.equal(effective['t1TriggerRatio'], 0.7, 'T1 is the parent\'s 0.7');
    assert.equal(effective['t1Tokens'], 70_000, 'and its count');
    assert.equal(effective['t2PostPassRatio'], 0.5, 'T2 is the parent\'s 0.5');
    assert.equal(effective['tierLineRatio'], 0.8, 'T3 is the parent\'s 0.8');
    assert.equal(body['settingsSource'], 'parent', 'and the status names the parent');

    const off = makeHost(root, { store, sessions: sessions(), parentSessionOf: () => 'p1',
      modelSettings: () => ({ differentiateModels: true, subagentsInheritParent: false,
        models: {} }) });
    const control = makeHost(root, { store, sessions: sessions(), parentSessionOf: () => 'p1' });
    const offBody = await payload(await handlePolicyRequest(off,
      request('/cremator/policy?session=s1')));
    const controlBody = await payload(await handlePolicyRequest(control,
      request('/cremator/policy?session=s1')));
    for (const key of ['policy', 'effective', 't1BarTokens', 'settingsSource',
      'settingsStatus', 'settingsLayer']) {
      assert.deepEqual(offBody[key], controlBody[key], `override off: ${key} is today\'s answer`);
    }
    assert.deepEqual(offBody['policy'],
      { t1TriggerRatio: 0.3, t2PostPassRatio: 0.45, tierLineRatio: 0.6 },
      'the child\'s own file still answers when the override is off');
  });
runSuite('test/policy-route.test.ts');

test('ADR-0129: the GET reports the armed fold and the point it runs at', async (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  const at = (trigger: PolicyTriggerView) => new Map<string, PolicyRouteSession>([
    ['s-fold', { windowTokens: 400_000, triggerView: () => trigger }],
  ]);
  const on = at({
    rebuildBaseline: true, baselineTokens: 200_000, thresholdTokens: 100_000,
    hostPointTokens: 320_000, hostPointSource: 'documented-defaults',
    rearmAt: 300_000, rearmCapped: false,
    foldArmed: true, foldAtTokens: 320_000, foldAtSource: 'compaction-point',
  });
  const onBody = await payload(await handlePolicyRequest(makeHost(root, { store, sessions: on }),
    request('/cremator/policy?session=s-fold')));
  const onTrigger = onBody['trigger'] as Record<string, unknown>;
  assert.equal(onTrigger['foldArmed'], true, 'the armed fold is reported');
  assert.equal(onTrigger['foldAtTokens'], 320_000,
    'and the point it runs at is the host compaction point');
  assert.equal(onTrigger['foldAtSource'], 'compaction-point');
  assert.equal((onBody['effective'] as Record<string, unknown>)['stopAutoTriggerNearCompaction'],
    true, 'the option is on for a session that has no value');

  const off = at({
    rebuildBaseline: true, baselineTokens: 200_000, thresholdTokens: 100_000,
    hostPointTokens: 320_000, hostPointSource: 'documented-defaults',
    rearmAt: 300_000, rearmCapped: false,
    foldArmed: true, foldAtTokens: 300_000, foldAtSource: 'next-t1-point',
  });
  const host = makeHost(root, { store, sessions: off });
  const offBody = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-fold', 'PUT',
      { stopAutoTriggerNearCompaction: false })));
  const offTrigger = offBody['trigger'] as Record<string, unknown>;
  assert.equal(offBody['policy'] instanceof Object, true);
  assert.equal((offBody['policy'] as Record<string, unknown>)['stopAutoTriggerNearCompaction'],
    false, 'the option is stored per session');
  assert.equal((offBody['effective'] as Record<string, unknown>)['stopAutoTriggerNearCompaction'],
    false, 'and the effective answer follows it');
  assert.equal(offTrigger['foldArmed'], true);
  assert.equal(offTrigger['foldAtTokens'], 300_000,
    'off: the fold runs at the next tier-1 point');
  assert.equal(offTrigger['foldAtSource'], 'next-t1-point');

  const idle = at({
    rebuildBaseline: false, baselineTokens: null, thresholdTokens: 100_000,
    hostPointTokens: 320_000, hostPointSource: 'documented-defaults',
    rearmAt: null, rearmCapped: false,
  });
  const idleBody = await payload(await handlePolicyRequest(makeHost(root, { store, sessions: idle }),
    request('/cremator/policy?session=s-fold')));
  const idleTrigger = idleBody['trigger'] as Record<string, unknown>;
  assert.equal(idleTrigger['foldArmed'], undefined, 'no fold due, no fold field');
  assert.equal(idleTrigger['foldAtTokens'], undefined);
});

test('ISSUE-1379: a load repairs only the value that does not fit and spends its words on the open', async (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  store.write(root, 's-reset', {
    t1TriggerRatio: 0.35, stopAutoTriggerNearCompaction: false, pruneThresholdTokens: 300_000,
  });
  store.write(root, 's-valid', { t1TriggerRatio: 0.35, pruneThresholdTokens: 100_000 });
  let waiting: string[] = [];
  const host = makeHost(root, {
    store,
    sessions: new Map([
      ['s-reset', { windowTokens: 200_000 }],
      ['s-valid', { windowTokens: 200_000 }],
    ]),
    readPolicyForWindow: (sessionId, windowTokens) => {
      const repaired = repairSessionPolicyForWindow(store.read(root, sessionId), windowTokens);
      if (repaired.resets.length > 0) {
        waiting = repaired.resets.map(reset => reset.message);
        store.write(root, sessionId, repaired.policy);
      }
      return repaired.policy;
    },
    settingsResets: (_sessionId, consume) => {
      const words = [...waiting];
      if (consume) waiting = [];
      return words;
    },
  });

  const valid = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-valid&open=1')));
  assert.deepEqual(valid['policy'], { t1TriggerRatio: 0.35, pruneThresholdTokens: 100_000 });
  assert.deepEqual(valid['resets'], [], 'a valid value is never reset');

  const open = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-reset&open=1')));
  assert.deepEqual(open['policy'], { t1TriggerRatio: 0.35, stopAutoTriggerNearCompaction: false },
    'only the bar above the window reset');
  assert.deepEqual(open['resets'], [
    'Reset the T1 bar to the default: 300000 tokens is above the context window 200000.',
  ], 'the open read names what it reset');
  assert.deepEqual(store.read(root, 's-reset'),
    { t1TriggerRatio: 0.35, stopAutoTriggerNearCompaction: false },
    'the reset is on disk for the next load');

  const poll = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-reset')));
  assert.deepEqual(poll['resets'], [], 'a later poll spends no words');
  assert.deepEqual(poll['policy'], open['policy'], 'and keeps every surviving value');
});

