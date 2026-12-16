import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { handlePolicyRequest } from '../src/policy-route.js';
import type { PolicyRouteHost, PolicyRouteSession } from '../src/policy-route.js';
import { SessionPolicyStore, readModelSettings } from '../src/session-policy.js';
import type { SessionDefaults } from '../src/session-policy.js';

interface HostOptions {
  readonly sessions?: Map<string, PolicyRouteSession>;
  readonly store?: SessionPolicyStore;
  readonly modelSettings?: () => unknown;
  readonly parentSessionOf?: (sessionId: string) => string | null;
  readonly readDefaults?: () => SessionDefaults;
}

function makeRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'cremator-inherited-settings-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function makeHost(root: string, options: HostOptions = {}): PolicyRouteHost {
  const store = options.store ?? new SessionPolicyStore();
  return {
    sessions: options.sessions ?? new Map(),
    storageRoot: root,
    configWindowTokens: 400_000,
    tiered: true,
    config: { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION },
    ...(options.modelSettings === undefined
      ? {} : { readModelSettings: () => readModelSettings(options.modelSettings!()) }),
    ...(options.parentSessionOf === undefined
      ? {} : { parentSessionOf: options.parentSessionOf }),
    ...(options.readDefaults === undefined ? {} : { readDefaults: options.readDefaults }),
    readPolicy: sessionId => store.read(root, sessionId),
    savePolicy: (sessionId, policy) => {
      if (policy === null) store.clear(root, sessionId);
      else store.write(root, sessionId, policy);
    },
  };
}

const SITE = '127.0.0.1:3080';

function request(url: string, method = 'GET', body?: unknown): Request {
  const headers: Record<string, string> = { host: SITE };
  if (method !== 'GET' && method !== 'HEAD') headers['origin'] = `http://${SITE}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json', ...headers };
    init.body = JSON.stringify(body);
  }
  return new Request(`http://${SITE}${url}`, init);
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

function inheritedHost(root: string, store: SessionPolicyStore): PolicyRouteHost {
  return makeHost(root, {
    store,
    sessions: new Map<string, PolicyRouteSession>([
      ['child', { windowTokens: 100_000, windowProvider: 'c', windowModel: 'm' }],
      ['parent', { windowTokens: 100_000, windowProvider: 'p', windowModel: 'm' }],
    ]),
    parentSessionOf: id => (id === 'child' ? 'parent' : null),
    modelSettings: () => ({
      differentiateModels: true, subagentsInheritParent: true, models: {},
    }),
  });
}

test('ISSUE-1434: an inherited session refuses the write its controls would send',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 'child', { t2PostPassRatio: 0.45 });
    store.write(root, 'parent', { enabled: false, t2PostPassRatio: 0.5 });
    const host = inheritedHost(root, store);

    const answer = await handlePolicyRequest(host,
      request('/cremator/policy?session=child', 'PUT', { t2PostPassRatio: 0.6 }));
    assert.equal(answer.status, 400, 'the save is refused, not stored');
    const body = await payload(answer);
    assert.match(String(body['error']), /inherits the parent session's settings/u,
      'the refusal names the inherited state');
    assert.deepEqual(store.read(root, 'child'), { t2PostPassRatio: 0.45 },
      'the child file is untouched');

    const view = await payload(await handlePolicyRequest(host,
      request('/cremator/policy?session=child')));
    assert.equal(view['settingsSource'], 'parent', 'the read still names the parent');
    const effective = view['effective'] as Record<string, unknown>;
    assert.equal(effective['t2PostPassRatio'], 0.5, 'the next read answers the parent 0.5');
    assert.notEqual(effective['t2PostPassRatio'], 0.6, 'the refused 0.6 never reaches the read');
  });

test('ISSUE-1434: the parent session itself still writes its own settings',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 'child', { t2PostPassRatio: 0.45 });
    store.write(root, 'parent', { enabled: false, t2PostPassRatio: 0.5 });
    const host = inheritedHost(root, store);

    const answer = await handlePolicyRequest(host,
      request('/cremator/policy?session=parent', 'PUT', { t2PostPassRatio: 0.65 }));
    assert.equal(answer.status, 200, 'the parent has no parent above it');
    assert.deepEqual(store.read(root, 'parent'), { enabled: false, t2PostPassRatio: 0.65 },
      'the parent stores the new share');
    const body = await payload(answer);
    assert.equal(body['settingsSource'], 'session', 'and the read names its own file');
    assert.equal((body['effective'] as Record<string, unknown>)['t2PostPassRatio'], 0.65,
      'the written value survives the answer');
  });

test('ISSUE-1434: the override on with no named parent keeps the session writable',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    const host = makeHost(root, {
      store,
      sessions: new Map<string, PolicyRouteSession>([
        ['s1', { windowTokens: 100_000, windowProvider: 'p', windowModel: 'm' }],
      ]),
      modelSettings: () => ({
        differentiateModels: true, subagentsInheritParent: true, models: {},
      }),
    });
    const answer = await handlePolicyRequest(host,
      request('/cremator/policy?session=s1', 'PUT', { t2PostPassRatio: 0.55 }));
    assert.equal(answer.status, 200, 'nothing is inherited without a parent fact');
    assert.deepEqual(store.read(root, 's1'), { t2PostPassRatio: 0.55 });
  });

test('ISSUE-1434: saving the values in force as defaults stays open in a child',
  { timeout: 5000 }, async (t) => {
    const root = makeRoot(t);
    const store = new SessionPolicyStore();
    store.write(root, 'parent', { t2PostPassRatio: 0.5 });
    const saved: unknown[] = [];
    const host: PolicyRouteHost = {
      ...inheritedHost(root, store),
      saveDefaults: async defaults => { saved.push(defaults); },
    };
    const answer = await handlePolicyRequest(host,
      request('/cremator/policy?session=child', 'PUT', { saveAsDefault: true }));
    assert.equal(answer.status, 200, 'the global write is not the child file');
    assert.equal(saved.length, 1, 'the row record was written');
    assert.deepEqual(store.read(root, 'child'), {}, 'and the child file stays absent');
  });

runSuite('test/inherited-settings-route.test.ts');

