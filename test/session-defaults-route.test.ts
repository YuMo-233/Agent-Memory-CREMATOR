import assert from 'node:assert/strict';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { runSuite, test } from './support/cases.mjs';
import { handlePolicyRequest } from '../src/policy-route.js';
import type { PolicyRouteHost } from '../src/policy-route.js';
import { readModelSettings, readSessionDefaults } from '../src/session-policy.js';

const SITE = '127.0.0.1:3080';

function request(url: string): Request {
  return new Request(`http://${SITE}${url}`, { headers: { host: SITE } });
}

function writeRequest(url: string, body: Record<string, unknown>): Request {
  return new Request(`http://${SITE}${url}`, {
    method: 'PUT',
    headers: { host: SITE, origin: `http://${SITE}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

interface HostOptions {
  readonly defaults?: () => Record<string, unknown>;
  readonly config?: PolicyRouteHost['config'];
  readonly modelSettings?: () => Record<string, unknown>;
  readonly modelKeys?: () => readonly string[];
  readonly readModelKeys?: () => readonly string[];
  readonly sessions?: PolicyRouteHost['sessions'];
  readonly saveModelSettings?: (settings: unknown) => Promise<void>;
  readonly repairDefaults?: () => Promise<readonly string[]>;
}

function makeHost(options: HostOptions = {}): PolicyRouteHost {
  return {
    sessions: new Map(),
    storageRoot: null,
    configWindowTokens: 400_000,
    tiered: true,
    config: options.config
      ?? { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION },
    readPolicy: () => ({}),
    savePolicy: () => {},
    ...(options.defaults === undefined ? {} : {
      readDefaults: () => readSessionDefaults(options.defaults!()),
    }),
    ...(options.modelSettings === undefined ? {} : {
      readModelSettings: () => readModelSettings(options.modelSettings!()),
    }),
    ...(options.modelKeys === undefined ? {} : { modelKeys: async () => options.modelKeys!() }),
    ...(options.readModelKeys === undefined ? {} : { readModelKeys: options.readModelKeys }),
    ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    ...(options.saveModelSettings === undefined
      ? {} : { saveModelSettings: options.saveModelSettings }),
    ...(options.repairDefaults === undefined ? {} : { repairDefaults: options.repairDefaults }),
  };
}

async function effectiveOf(host: PolicyRouteHost): Promise<Record<string, unknown>> {
  const response = await handlePolicyRequest(host, request('/cremator/policy?defaults=1'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const payload = await response.json() as Record<string, unknown>;
  return payload['effective'] as Record<string, unknown>;
}

test('the defaults read answers what a session with no saved settings starts from', async () => {
  const shipped = await effectiveOf(makeHost());
  assert.equal(shipped['enabled'], true, 'nothing saved starts on');
  assert.equal(shipped['t1TriggerRatio'], 0.25);
  assert.equal(shipped['t2PostPassRatio'], 0.4);
  assert.equal(shipped['tierLineRatio'], 0.4);

  const off = await effectiveOf(makeHost({ defaults: () => ({ enabled: false }) }));
  assert.equal(off['enabled'], false, 'a saved default off is the value, not the shipped on');

  const configured = await effectiveOf(makeHost({
    config: {
      pruneThresholdTokens: 200_000,
      tieredCompaction: { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.55, tierLineRatio: 0.65 },
    },
  }));
  assert.equal(configured['t1TriggerRatio'], 0.5);
  assert.equal(configured['t2PostPassRatio'], 0.55);
  assert.equal(configured['tierLineRatio'], 0.65);

  const noSession = await handlePolicyRequest(makeHost(), request('/cremator/policy'));
  assert.equal(noSession.status, 400);
  assert.equal((await noSession.json() as Record<string, unknown>)['error'], 'session is required');
});

test('the defaults read carries the per-model record and the host model list',
  { timeout: 5000 }, async () => {
    let asks = 0;
    const host = makeHost({
      modelSettings: () => ({
        differentiateModels: true, subagentsInheritParent: false,
        models: { 'p/m': { enabled: false, t1Percent: 30 } },
      }),
      modelKeys: () => { asks += 1; return []; },
      readModelKeys: () => ['p/m', 'q/n'],
    });
    const response = await handlePolicyRequest(host, request('/cremator/policy?defaults=1'));
    assert.equal(response.status, 200);
    const payload = await response.json() as Record<string, unknown>;
    const record = payload['modelSettings'] as Record<string, unknown>;
    assert.equal(record['differentiateModels'], true);
    assert.deepEqual(record['models'], { 'p/m': { enabled: false, t1Percent: 30 } });
    assert.deepEqual(payload['modelKeys'], ['p/m', 'q/n']);
    assert.equal(asks, 0, 'a config-page read never lists; it answers from the last list');
  });

test('a modelSettings save is written through the host and answers the record it stored',
  { timeout: 5000 }, async () => {
    let saved: unknown = null;
    let stored: Record<string, unknown> = {};
    const host = makeHost({
      sessions: new Map([['s1', {
        windowTokens: 1000, windowProvider: 'p', windowModel: 'm',
      }]]),
      modelSettings: () => stored,
      saveModelSettings: async (settings) => {
        saved = settings;
        stored = settings as Record<string, unknown>;
      },
    });
    const response = await handlePolicyRequest(host, writeRequest('/cremator/policy?session=s1', {
      modelSettings: {
        differentiateModels: true, subagentsInheritParent: true,
        models: { 'p/m': { enabled: false, t1Percent: 30 } },
      },
    }));
    assert.equal(response.status, 200);
    const payload = await response.json() as Record<string, unknown>;
    assert.deepEqual((saved as Record<string, unknown>)['models'],
      { 'p/m': { enabled: false, t1Percent: 30 } });
    assert.equal(payload['settingsLayer'], 'mixed',
      "ISSUE-1403: the entry names the switch and the size; the rest is the defaults");
  });

test('a count above the session window is stored and named, a wrong field is refused',
  { timeout: 5000 }, async () => {
    let stores = 0;
    let stored: Record<string, unknown> = {};
    const host = makeHost({
      sessions: new Map([['s1', {
        windowTokens: 1000, windowProvider: 'p', windowModel: 'm',
      }]]),
      modelSettings: () => stored,
      saveModelSettings: async (settings) => {
        stores += 1;
        stored = settings as Record<string, unknown>;
      },
    });
    const above = await handlePolicyRequest(host, writeRequest('/cremator/policy?session=s1', {
      modelSettings: { differentiateModels: true, models: { 'p/m': { t1Tokens: 2000 } } },
    }));
    assert.equal(above.status, 200);
    const answer = await above.json() as Record<string, unknown>;
    assert.equal(answer['settingsLayer'], 'defaults',
      'a refused size is not in force, so nothing of the entry supplies a value');
    assert.equal(answer['settingsStatus'], 'In force: the all-sessions defaults, the model '
      + "entry's T1 size refused: above the window");
    const wrong = await handlePolicyRequest(host, writeRequest('/cremator/policy?session=s1', {
      modelSettings: { differentiateModels: 'yes' },
    }));
    assert.equal(wrong.status, 400);
    assert.match(String((await wrong.json() as Record<string, unknown>)['error']),
      /differentiateModels/);
    assert.equal(stores, 1, 'only the wrongly typed field stopped its save');
  });
runSuite('test/session-defaults-route.test.ts');

