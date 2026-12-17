import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { racoonsConfigSchema } from '../src/config-schema.js';
import { createRacoonsMount, createRacoonsPlugin, createSessionDefaultsReader,
  resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { handlePolicyRequest } from '../src/policy-route.js';
import type { PolicyRouteHost } from '../src/policy-route.js';
import {
  EMPTY_SESSION_DEFAULTS, SessionPolicyStore, effectiveSessionPolicy,
  readModelSettings, readSessionDefaults, repairSessionDefaults, sessionDefaultsFromEffective,
  triggerOverridesOf,
} from '../src/session-policy.js';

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

function makeRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'cremator-defaults-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

interface HostOptions {
  readonly saves?: Array<Record<string, unknown>>;
  readonly defaults?: () => Record<string, unknown>;
  readonly withEditor?: boolean;
  readonly editorRefuses?: string;
}

function makeHost(root: string | null, options: HostOptions = {}): PolicyRouteHost {
  const store = new SessionPolicyStore();
  return {
    sessions: new Map([['s-1', { windowTokens: 400_000 }]]),
    storageRoot: root,
    configWindowTokens: 400_000,
    tiered: true,
    config: { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION },
    readPolicy: sessionId => (root === null ? {} : store.read(root, sessionId)),
    savePolicy: (sessionId, policy) => {
      if (root === null) return;
      if (policy === null) store.clear(root, sessionId);
      else store.write(root, sessionId, policy);
    },
    ...(options.defaults === undefined ? {} : {
      readDefaults: () => readSessionDefaults(options.defaults!()),
    }),
    ...(options.withEditor === false ? {} : {
      saveDefaults: async (values) => {
        if (options.editorRefuses !== undefined) throw new Error(options.editorRefuses);
        options.saves?.push({ ...values });
      },
    }),
  };
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

test('a session without saved settings reads the defaults, and its own field wins', () => {
  const defaults = { enabled: false, t1TriggerRatio: 0.3, t2PostPassRatio: 0.5, tierLineRatio: 0.6 };
  const config = { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION };

  const fromDefaults = effectiveSessionPolicy({}, 400_000, config, defaults);
  assert.equal(fromDefaults.enabled, false);
  assert.equal(fromDefaults.t1TriggerRatio, 0.3);
  assert.equal(fromDefaults.t1Tokens, 120_000);
  assert.equal(fromDefaults.t2PostPassRatio, 0.5);
  assert.equal(fromDefaults.tierLineRatio, 0.6);

  const own = effectiveSessionPolicy({ t1TriggerRatio: 0.4 }, 400_000, config, defaults);
  assert.equal(own.t1TriggerRatio, 0.4);
  assert.equal(own.t1Tokens, 160_000);
  assert.equal(own.t2PostPassRatio, 0.5, 'a field the session did not set still follows the defaults');

  const before = effectiveSessionPolicy({}, 400_000, config);
  assert.equal(before.t1Tokens, 100_000);
  assert.equal(before.t1TriggerRatio, 0.25);
  assert.equal(before.t2PostPassRatio, DEFAULT_TIERED_COMPACTION.t2PostPassRatio);

  assert.deepEqual(triggerOverridesOf({}, 400_000, defaults), {
    enabled: false, t1Tokens: 120_000, t2PostPassRatio: 0.5, tierLineRatio: 0.6,
    stopAutoTriggerNearCompaction: true,
  });
  assert.deepEqual(triggerOverridesOf({ enabled: true }, 400_000, defaults), {
    enabled: true, t1Tokens: 120_000, t2PostPassRatio: 0.5, tierLineRatio: 0.6,
    stopAutoTriggerNearCompaction: true,
  });
  assert.deepEqual(EMPTY_SESSION_DEFAULTS, {});
});

test('the row stores whole percents, and a bad one is named and dropped, never a failure', () => {
  const stored: Record<string, unknown> = { enabled: true, t1Percent: 25, t2Percent: 40, t3Percent: 70 };
  const reference = { get: () => stored };
  assert.deepEqual(readSessionDefaults(reference), {
    enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.4, tierLineRatio: 0.7,
  });

  stored['t1Percent'] = 35;
  assert.equal(readSessionDefaults(reference).t1TriggerRatio, 0.35);

  const dropped: string[] = [];
  const salvaged = readSessionDefaults(
    { enabled: true, t1Percent: 150, t2Percent: '25', t3Percent: 12.5 },
    (field) => { dropped.push(field); });
  assert.deepEqual(dropped.sort(), ['t1Percent', 't2Percent', 't3Percent']);
  assert.deepEqual(salvaged, { enabled: true });

  const names: string[] = [];
  assert.deepEqual(readSessionDefaults(7, (field) => { names.push(field); }), {});
  assert.deepEqual(readSessionDefaults('x', (field) => { names.push(field); }), {});
  assert.deepEqual(names, ['sessionDefaults', 'sessionDefaults']);
  names.length = 0;
  readSessionDefaults(undefined, (field) => { names.push(field); });
  assert.deepEqual(names, [], 'nothing saved is not a refused value');

  for (const bad of [{ sessionDefaults: { t1Percent: 150 } },
    { sessionDefaults: { t1Percent: '25' } },
    { sessionDefaults: 42 }, { sessionDefaults: null }]) {
    const validated = racoonsConfigSchema['~standard'].validate(bad) as { issues?: unknown };
    assert.equal(validated.issues, undefined, `${JSON.stringify(bad)} must validate`);
  }
  assert.equal(createRacoonsPlugin().Config, racoonsConfigSchema);
  const row = racoonsConfigSchema['~standard'].validate({
    barBytes: 512, enforcement: 'apply', protocol: { a: 1 },
    sessionDefaults: { enabled: true, t1Percent: 25 },
  }) as { issues?: unknown; value?: Record<string, unknown> };
  assert.equal(row.issues, undefined);
  assert.equal(row.value?.['barBytes'], 512);
  assert.deepEqual(row.value?.['protocol'], { a: 1 });
  assert.equal((row.value?.['sessionDefaults'] as { get(): unknown }).get() ? true : false, true);

  const saved = sessionDefaultsFromEffective(effectiveSessionPolicy({}, 400_000, {
    pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION,
  }, { enabled: false, t1TriggerRatio: 0.333, t2PostPassRatio: 0.5, tierLineRatio: 0.619 }));
  assert.deepEqual(saved, {
    enabled: false, t1Percent: 33, t2Percent: 50, t3Percent: 62,
    stopAutoTriggerNearCompaction: true,
  });
});

test('ISSUE-1381: the defaults repair resets only the field that is not a default', () => {
  const repaired = repairSessionDefaults({
    enabled: false, t1Percent: 150, t2Percent: 55, t3Percent: 70,
    stopAutoTriggerNearCompaction: false,
  });
  assert.deepEqual(repaired.stored, {
    enabled: false, t2Percent: 55, t3Percent: 70, stopAutoTriggerNearCompaction: false,
  });
  assert.deepEqual(repaired.resets.map(reset => reset.field), ['t1Percent']);
  assert.match(repaired.resets[0]?.message ?? '', /Reset T1/u);

  const wrongType = repairSessionDefaults({ enabled: 'yes', t2Percent: 40 });
  assert.deepEqual(wrongType.stored, { t2Percent: 40 });
  assert.deepEqual(wrongType.resets.map(reset => reset.field), ['enabled']);
  const node = repairSessionDefaults(42);
  assert.deepEqual(node.stored, {});
  assert.deepEqual(node.resets.map(reset => reset.field), ['sessionDefaults']);
  assert.deepEqual(repairSessionDefaults({ t1Percent: 25 }).resets, [],
    'a valid default is never reset');
});

test('the mount applies the defaults at each boundary and re-reads them live', async (t) => {
  const root = makeRoot(t);
  const stored: Record<string, unknown> = { enabled: false, t1Percent: 30 };
  let raw: unknown = stored;
  const warnings: string[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig({
      barBytes: 64, contextWindowTokens: 400_000, pruneThresholdTokens: 100_000,
    }),
    storage: resolveStorage({ root }, root),
    readDefaults: createSessionDefaultsReader({ get: () => raw }, (message) => {
      warnings.push(message);
    }),
  });
  t.after(async () => { await mount.close(); });
  const session = {
    id: 's-live', log: [],
    append: () => ({ seq: 0, type: 'step', data: {} }),
  } as unknown as Parameters<typeof mount.sessionFor>[1] & object;
  const entry = await mount.sessionFor(session.id, session);
  assert.equal(entry.pruneTrigger.threshold, 100_000, 'the row config answers before any boundary');

  await mount.runStep(session, { turn: 1, step: 1 });
  assert.equal(entry.pruneTrigger.threshold, 120_000, '30% of the window, from the defaults');
  assert.equal(entry.pruneTrigger.autoEnabled, false, 'the switch came from the defaults too');

  stored['t1Percent'] = 25;
  stored['enabled'] = true;
  await mount.runStep(session, { turn: 1, step: 2 });
  assert.equal(entry.pruneTrigger.threshold, 100_000);
  assert.equal(entry.pruneTrigger.autoEnabled, true);

  stored['t1Percent'] = 150;
  await mount.runStep(session, { turn: 1, step: 3 });
  assert.equal(entry.pruneTrigger.threshold, 100_000, 'the refused default is dropped');
  assert.equal(entry.pruneTrigger.autoEnabled, true, 'the other defaults still answer');
  await mount.runStep(session, { turn: 1, step: 4 });
  assert.deepEqual(warnings, ['sessionDefaults.t1Percent is not in range;'
    + ' that field is not a default'], 'one warning per refused name, however often it is read');

  raw = 7;
  await mount.runStep(session, { turn: 1, step: 5 });
  await mount.runStep(session, { turn: 1, step: 6 });
  assert.equal(entry.pruneTrigger.threshold, 100_000);
  assert.deepEqual(warnings.slice(1),
    ['sessionDefaults is not a set of fields; every default is ignored']);
});

test('the save item writes the session numbers through the host editor', async (t) => {
  const root = makeRoot(t);
  const saves: Array<Record<string, unknown>> = [];
  const host = makeHost(root, { saves, defaults: () => saves[0] ?? {} });

  const response = await handlePolicyRequest(host,
    request('/cremator/policy?session=s-1', 'PUT', { saveAsDefault: true }));
  assert.equal(response.status, 200);
  const body = await payload(response);
  assert.deepEqual(body['savedAsDefault'], {
    enabled: true, t1Percent: 25, t2Percent: 40, t3Percent: 40,
    stopAutoTriggerNearCompaction: true,
  });
  assert.deepEqual(saves, [body['savedAsDefault']]);

  const bare = await handlePolicyRequest(makeHost(root, { withEditor: false }),
    request('/cremator/policy?session=s-1', 'PUT', { saveAsDefault: true }));
  assert.equal(bare.status, 400);
  assert.match(String((await payload(bare))['error']), /cannot store the all-sessions defaults/);

  const refused = await handlePolicyRequest(makeHost(root, {
    editorRefuses: 'the host config editor is not available in this profile',
  }), request('/cremator/policy?session=s-1', 'PUT', { saveAsDefault: true }));
  assert.equal(refused.status, 400);
  assert.equal((await payload(refused))['error'],
    'the host config editor is not available in this profile');

  const mixed = await handlePolicyRequest(host,
    request('/cremator/policy?session=s-1', 'PUT', { saveAsDefault: true, enabled: false }));
  assert.equal(mixed.status, 400);
  assert.match(String((await payload(mixed))['error']), /cannot be combined/);

  const view = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-1')));
  assert.equal((view['effective'] as Record<string, unknown>)['t1TriggerRatio'], 0.25);
  assert.equal(view['t1BarTokens'], 100_000);
  assert.deepEqual(view['allSessions'], body['savedAsDefault']);
});

test('ISSUE-1395: a reset, a save-as-default and a model record reach a live latch at the save',
  async (t) => {
    const root = makeRoot(t);
    let storedDefaults: unknown = {};
    let modelRecord: unknown = { differentiateModels: false, models: {} };
    const mount = createRacoonsMount({
      config: resolvePluginConfig({
        barBytes: 64, contextWindowTokens: 400_000, pruneThresholdTokens: 100_000,
      }),
      storage: resolveStorage({ root }, root),
      readDefaults: () => readSessionDefaults(storedDefaults),
      readModelSettings: () => readModelSettings(modelRecord),
    });
    t.after(async () => { await mount.close(); });
    const fake = (id: string) => {
      const session = { id, log: [], append: () => ({ seq: 0, type: 'step', data: {} }) };
      return session as unknown as Parameters<typeof mount.sessionFor>[1];
    };
    const sessionA = await mount.sessionFor('s-a', fake('s-a'));
    const sessionB = await mount.sessionFor('s-b', fake('s-b'));
    const host: PolicyRouteHost = {
      sessions: mount.sessions,
      storageRoot: root,
      configWindowTokens: 400_000,
      tiered: true,
      config: { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION },
      readPolicy: sessionId => mount.readSessionPolicy(sessionId),
      savePolicy: (sessionId, policy) => mount.writeSessionPolicy(sessionId, policy),
      readDefaults: () => readSessionDefaults(storedDefaults),
      saveDefaults: async values => { storedDefaults = { ...values }; },
      readModelSettings: () => readModelSettings(modelRecord),
      saveModelSettings: async settings => { modelRecord = settings; },
      applyPolicyNow: sessionId => mount.applySessionPolicyNow(sessionId),
    };

    assert.equal((await handlePolicyRequest(host,
      request('/cremator/policy?session=s-a', 'PUT', { t1TriggerRatio: 0.2 }))).status, 200);
    assert.equal(sessionA.pruneTrigger.threshold, 80_000, 'the live latch took 20% of the window');
    assert.equal(sessionB.pruneTrigger.threshold, 100_000);

    assert.equal((await handlePolicyRequest(host,
      request('/cremator/policy?session=s-a', 'PUT', { saveAsDefault: true }))).status, 200);
    assert.equal(sessionB.pruneTrigger.threshold, 80_000,
      'the other live latch took the new default at the save');

    const beforeUnchanged = sessionB.pruneTrigger.tierState;
    assert.equal((await handlePolicyRequest(host,
      request('/cremator/policy?session=s-a', 'PUT', { saveAsDefault: true }))).status, 200);
    assert.equal(sessionB.pruneTrigger.threshold, 80_000);
    assert.deepEqual(sessionB.pruneTrigger.tierState, beforeUnchanged,
      'an unchanged save leaves the latch exactly as it was');

    const sessionC = await mount.sessionFor('s-c', fake('s-c'));
    assert.equal((await handlePolicyRequest(host,
      request('/cremator/policy?session=s-c', 'PUT', { t1TriggerRatio: 0.3 }))).status, 200);
    assert.equal(sessionC.pruneTrigger.threshold, 120_000);
    assert.equal((await handlePolicyRequest(host,
      request('/cremator/policy?session=s-c', 'PUT', { reset: true }))).status, 200);
    assert.equal(sessionC.pruneTrigger.threshold, 80_000,
      'the cleared latch resolves the saved default at the save');

    sessionB.windowProvider = 'p';
    sessionB.windowModel = 'm';
    const record = { differentiateModels: true, models: { 'p/m': { t1Percent: 50 } } };
    const modelSaved = await handlePolicyRequest(host,
      request('/cremator/policy?session=s-b', 'PUT', { modelSettings: record }));
    assert.equal(modelSaved.status, 200);
    assert.equal((await payload(modelSaved))['t1BarTokens'], 200_000,
      'the answer and the latch draw the same bar on the same render');
    assert.equal(sessionB.pruneTrigger.threshold, 200_000,
      'the live latch took the model record at the save');

    const beforeModelRepeat = sessionB.pruneTrigger.tierState;
    assert.equal((await handlePolicyRequest(host,
      request('/cremator/policy?session=s-b', 'PUT', { modelSettings: record }))).status, 200);
    assert.equal(sessionB.pruneTrigger.threshold, 200_000);
    assert.deepEqual(sessionB.pruneTrigger.tierState, beforeModelRepeat);
  });

interface PageForm {
  readonly state: {
    readonly status: 'ready';
    readonly value: Record<string, unknown>;
    readonly revision: number;
  };
  readonly mutate: (ops: unknown, revision?: number) => Promise<boolean>;
}

interface PageProps {
  readonly view: 'page' | 'summary';
  readonly form?: PageForm;
}

interface LoadOptions {
  readonly seeds?: readonly unknown[];
  readonly onTimer?: (callback: () => void, ms: number) => void;
  readonly fetch?: (url: string, init?: { method?: string; body?: string }) =>
    Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
}

function loadClient(options: LoadOptions = {}) {
  const registrations: Array<{ options: Record<string, unknown>; component: (props: unknown) => unknown }> = [];
  const store: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const seeds = options.seeds ?? [];
  let hookAt = 0;
  let refAt = 0;
  const React = {
    useState(init: unknown) {
      const at = hookAt;
      hookAt += 1;
      if (!(at in store)) {
        store[at] = at in seeds
          ? seeds[at]
          : (typeof init === 'function' ? (init as () => unknown)() : init);
      }
      return [store[at], (next: unknown) => {
        store[at] = typeof next === 'function' ? (next as (current: unknown) => unknown)(store[at]) : next;
      }];
    },
    useRef(init: unknown) {
      const at = refAt;
      refAt += 1;
      if (!(at in refs)) refs[at] = { current: init };
      return refs[at];
    },
    useEffect() {  },
    createElement(type: unknown, props: unknown, ...children: unknown[]) {
      return { type, props: props ?? {}, children };
    },
  };
  const previous = {
    window: (globalThis as Record<string, unknown>)['window'],
    document: (globalThis as Record<string, unknown>)['document'],
    fetch: (globalThis as Record<string, unknown>)['fetch'],
  };
  let module: { apply(ctx: unknown): void } | undefined;
  (globalThis as Record<string, unknown>)['window'] = {
    navigator: { language: 'en' },
    addEventListener() {}, removeEventListener() {},
    setTimeout(callback: () => void, ms: number) {
      options.onTimer?.(callback, ms);
      return 0;
    },
    clearTimeout() {},
    __ModuleLoader__: { load({ factory }: { factory: (require: (name: string) => unknown) => never }) {
      module = factory((name: string) => {
        if (name === 'react') return React;
        if (name === 'react-dom') return { createPortal: (node: unknown) => node };
        throw new Error(`unexpected require ${name}`);
      });
    } },
  };
  (globalThis as Record<string, unknown>)['document'] = {
    addEventListener() {}, removeEventListener() {}, body: {},
  };
  (globalThis as Record<string, unknown>)['fetch'] = options.fetch
    ?? (async () => ({ ok: false, status: 500, json: async () => ({}) }));
  new Function(readFileSync('client/client.js', 'utf8'))();
  const ctx = {
    slots: {
      inject(_name: string, callback: () => unknown) { callback(); },
      register(options: Record<string, unknown>, component: unknown) {
        if (options['name'] === 'plugins.row.config' && options['key'] === undefined) {
          throw new Error('keyed slot "plugins.row.config" requires options.key');
        }
        registrations.push({ options, component: component as never });
        return () => {};
      },
    },
  };
  module?.apply(ctx);
  const render = (component: unknown, props: unknown): unknown => {
    hookAt = 0;
    refAt = 0;
    return (component as (p: unknown) => unknown)(props);
  };
  const restore = (): void => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else (globalThis as Record<string, unknown>)[key] = value;
    }
  };
  return { registrations, render, restore };
}

type Node = { type?: unknown; props?: Record<string, unknown>; children?: unknown };

function walk(node: unknown, out: Node[] = []): Node[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) walk(child, out); return out; }
  const element = node as Node;
  out.push(element);
  walk(element.children, out);
  return out;
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return textOf((node as Node).children);
}

test('the config page registers under the row key and writes each field by name', (t) => {
  const client = loadClient();
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered: a keyed slot needs options.key, not options.id');
  assert.equal(page.options['key'], 'cremator-dsh#cremator',
    'the key the Plugins page looks up: rowConfigKey(package, rowId)');
  assert.equal(page.options['id'], undefined, 'id belongs to a list slot, not this one');

  const writes: Array<{
    ops: Array<{ op: string; path: string[]; value?: unknown }>;
    revision: number | undefined;
  }> = [];
  const form: PageForm = {
    state: {
      status: 'ready',
      value: { sessionDefaults: { enabled: true, t1Percent: 25, t3Percent: 70 } },
      revision: 4,
    },
    mutate: async (ops, revision) => {
      writes.push({ ops: ops as never, revision });
      return true;
    },
  };
  const props: PageProps = { view: 'page', form };
  const tree = client.render(page.component, props);
  const slider = walk(tree).filter(node => node.props?.['type'] === 'range');
  assert.equal(slider.length, 3, 'one slider per tier');
  for (const node of slider) {
    assert.equal(node.props?.['min'], '10');
    assert.equal(node.props?.['max'], '99');
    assert.equal(node.props?.['step'], '1');
  }
  assert.equal(textOf(tree).includes('25%'), true, 'a stored default is shown');

  const onChange = slider.map(node => node.props?.['onChange'] as (event: unknown) => void);
  onChange[0]?.({ target: { value: '37' } });
  onChange[1]?.({ target: { value: '81' } });
  onChange[2]?.({ target: { value: '5' } });
  assert.deepEqual(writes[0], {
    ops: [{ op: 'set', path: ['sessionDefaults', 't1Percent'], value: 37 }], revision: 4,
  });
  assert.deepEqual(writes[1], {
    ops: [{ op: 'set', path: ['sessionDefaults', 't2Percent'], value: 81 }], revision: 4,
  });
  assert.deepEqual(writes[2], {
    ops: [{ op: 'set', path: ['sessionDefaults', 't3Percent'], value: 10 }], revision: 4,
  });

  const clear = walk(tree).filter(node => node.props?.['title'] === 'Clear this default');
  assert.ok(clear.length >= 1);
  (clear[0]?.props?.['onClick'] as () => void)();
  assert.deepEqual(writes[3]?.ops, [{ op: 'unset', path: ['sessionDefaults', 't1Percent'] }]);
  assert.equal(writes[3]?.revision, 4);

  const bad = client.render(page.component, {
    view: 'page',
    form: {
      state: { status: 'ready', value: { sessionDefaults: { t1Percent: 150 } }, revision: 5 },
      mutate: async () => true,
    },
  });
  const badText = textOf(bad);
  assert.equal(badText.includes('150%'), true, 'the refused value is visible');
  assert.equal(badText.includes('not a default'), true);
  assert.equal(badText.includes('not set'), true, 'an absent field is named as absent');

  assert.equal(typeof client.render(page.component, { view: 'summary' }), 'string');
  assert.equal(textOf(client.render(page.component, { view: 'page' }))
    .includes('does not expose the CREMATOR row settings'), true);
});

test('ISSUE-1381: the page shows what the read reset and keeps every valid default', (t) => {
  const reset = 'Reset T1 to the default: the stored value is not a whole percent from 10 to 99.';
  const client = loadClient({ seeds: [null, { values: {
    enabled: true, t1: 25, t2: 55, t3: 70, stopNear: true, windowTokens: 400_000,
    tokens: { t1: 100_000, t2: 220_000, t3: 280_000 },
    saved: null, modelSettings: null, modelKeys: [], resets: [reset],
  } }] });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page);
  const form: PageForm = {
    state: {
      status: 'ready',
      value: { sessionDefaults: { t1Percent: 150, t2Percent: 55, t3Percent: 70 } },
      revision: 6,
    },
    mutate: async () => true,
  };
  const tree = client.render(page.component, { view: 'page', form });
  const text = textOf(tree);
  assert.equal(text.includes(reset), true, 'the status lane names the reset');
  assert.equal(text.includes('150%'), false, 'the reset field is not drawn as a stored value');
  assert.equal(text.includes('25%'), true, 'it draws the resolved default instead');
  assert.equal(text.includes('55%') && text.includes('70%'), true,
    'the valid stored defaults stay exactly as saved');
  assert.deepEqual(walk(tree).filter(node => node.props?.['type'] === 'range')
    .map(node => node.props?.['value']), [25, 55, 70], 'no valid slider moved');
  const status = walk(tree).find(node => node.props?.['role'] === 'status');
  assert.equal(textOf(status), reset);
});

test('a stored default that is not a set of fields is named on the page', (t) => {
  const client = loadClient();
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page);

  const writes: Array<{
    ops: Array<{ op: string; path: string[] }>;
    revision: number | undefined;
  }> = [];
  const tree = client.render(page.component, {
    view: 'page',
    form: {
      state: { status: 'ready', value: { sessionDefaults: 7 }, revision: 9 },
      mutate: async (ops: unknown, revision?: number) => {
        writes.push({ ops: ops as never, revision });
        return true;
      },
    },
  });
  const shown = textOf(tree);
  assert.equal(shown.includes('The stored all-sessions default is not a set of fields'), true,
    'the page says why every field reads "not set"');
  assert.equal(shown.includes('not set'), true);
  assert.equal(walk(tree).filter(node => node.props?.['type'] === 'range').length, 3);
  const clear = walk(tree).find(node => Array.isArray(node.children)
    && node.children.includes('Reset to default'));
  assert.ok(clear, 'the page carries the one reset control');
  assert.equal(walk(tree).find(node => node.props?.['title']
    === 'Clear the stored all-sessions default'), undefined,
  'the older partial clear is removed');
  assert.equal(writes.length, 0, 'rendering the page writes nothing');
});

test('a stored switch that is not true or false is named on the page', (t) => {
  const client = loadClient();
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page);

  const writes: Array<{ ops: Array<{ op: string; path: string[]; value?: unknown }> }> = [];
  const tree = client.render(page.component, {
    view: 'page',
    form: {
      state: {
        status: 'ready',
        value: { sessionDefaults: { enabled: 'yes', t1Percent: 25 } },
        revision: 3,
      },
      mutate: async (ops: unknown) => { writes.push({ ops: ops as never }); return true; },
    },
  });
  const shown = textOf(tree);
  assert.equal(shown.includes('not a default: true or false'), true,
    'the Auto cremate row names the refused value');
  const box = walk(tree).find(node => node.props?.['type'] === 'checkbox');
  assert.equal(box?.props?.['checked'], false, 'a string is not a checked switch');

  (box?.props?.['onChange'] as () => void)();
  assert.deepEqual(writes[0]?.ops, [{ op: 'set', path: ['sessionDefaults', 'enabled'], value: true }]);
  const clear = walk(tree).find(node =>
    node.props?.['title'] === 'Clear the Auto cremate default');
  assert.ok(clear, 'the switch row has its own clear link');
  (clear?.props?.['onClick'] as () => void)();
  assert.deepEqual(writes[1]?.ops, [{ op: 'unset', path: ['sessionDefaults', 'enabled'] }]);
});

const POLICY_VIEW = {
  sessionId: 's-1', windowTokens: 400_000, t1BarTokens: 100_000, tiered: true,
  policy: {}, trigger: null, rearmAt: null,
  effective: {
    enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100_000, t2PostPassRatio: 0.4,
    t2Tokens: 160_001, tierLineRatio: 0.7, t3Tokens: 280_000, t3MaxPercent: 99,
  },
  defaults: { enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.4, tierLineRatio: 0.4 },
  allSessions: {},
};

test('the save item copies only after the session write landed, and names a refusal', async () => {
  const label = 'Save current settings as all sessions default';
  const seedDock = (): readonly unknown[] => [
    null,
    true,
    { left: 8, bottom: 8 },
    false, false,
    POLICY_VIEW,
    { enabled: true, t1: 37, t2: 40, t3: 70 },
    '',
    null,
  ];
  const buttonOf = (tree: unknown) => walk(tree).find(node => Array.isArray(node.children)
    && node.children.includes(label));
  const noteOf = (tree: unknown) => walk(tree).find(node => node.props?.['role'] === 'status');

  const refused: string[] = [];
  const first = loadClient({
    seeds: seedDock(),
    fetch: async (url, init) => {
      refused.push(`${String(init?.method)} ${url} ${String(init?.body ?? '')}`);
      if (init?.method === 'PUT') {
        return { ok: false, status: 400, json: async () => ({ error: 'no storage root' }) };
      }
      return { ok: true, status: 200, json: async () => ({ netBytes: 0, display: '0 B' }) };
    },
  });
  try {
    const dock = first.registrations
      .find(entry => entry.options['name'] === 'conversation.composer.dock');
    assert.ok(dock, 'the dock registered');
    (buttonOf(first.render(dock.component, { sessionId: 's-1' }))?.props?.['onClick'] as () => void)();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(refused.some(request => request.includes('"saveAsDefault":true')), false,
      'a refused session write copies nothing');
    assert.match(textOf(noteOf(first.render(dock.component, { sessionId: 's-1' }))),
      /Not saved as default: this session's own settings were not saved/);
  } finally {
    first.restore();
  }

  const accepted: string[] = [];
  const second = loadClient({
    seeds: seedDock(),
    fetch: async (url, init) => {
      const body = String(init?.body ?? '');
      accepted.push(`${String(init?.method)} ${url} ${body}`);
      if (body.includes('"saveAsDefault":true')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            ...POLICY_VIEW,
            savedAsDefault: { enabled: true, t1Percent: 37, t2Percent: 40, t3Percent: 70 },
          }),
        };
      }
      if (init?.method === 'PUT') return { ok: true, status: 200, json: async () => POLICY_VIEW };
      return { ok: true, status: 200, json: async () => ({ netBytes: 0, display: '0 B' }) };
    },
  });
  try {
    const dock = second.registrations
      .find(entry => entry.options['name'] === 'conversation.composer.dock');
    assert.ok(dock, 'the dock registered');
    (buttonOf(second.render(dock.component, { sessionId: 's-1' }))?.props?.['onClick'] as () => void)();
    await new Promise(resolve => setTimeout(resolve, 20));
    const fields = accepted.findIndex(entry => entry.includes('"t1TriggerRatio"'));
    const copy = accepted.findIndex(entry => entry.includes('"saveAsDefault":true'));
    assert.ok(fields >= 0, 'the session write went first');
    assert.ok(copy > fields, 'the copy follows the write that landed');
    assert.equal(textOf(noteOf(second.render(dock.component, { sessionId: 's-1' }))),
      'Saved as all sessions default: auto cremate on, T1 37%, T2 40%, T3 70%.');
  } finally {
    second.restore();
  }
});

test('a save item whose request never settles says so and stays busy until it answers', async () => {
  const label = 'Save current settings as all sessions default';
  const timers: Array<{ ms: number; fire: () => void }> = [];
  const hanging: Array<() => void> = [];
  const requests: string[] = [];
  const client = loadClient({
    seeds: [
      null, true, { left: 8, bottom: 8 }, false, false, POLICY_VIEW,
      { enabled: true, t1: 37, t2: 40, t3: 70 }, '', null,
    ],
    onTimer: (callback, ms) => { timers.push({ ms, fire: callback }); },
    fetch: (url, init) => {
      const body = String(init?.body ?? '');
      requests.push(body);
      if (body.includes('"saveAsDefault":true')) {
        return Promise.resolve({
          ok: true, status: 200,
          json: async () => ({
            ...POLICY_VIEW,
            savedAsDefault: { enabled: true, t1Percent: 37, t2Percent: 40, t3Percent: 70 },
          }),
        });
      }
      return new Promise((resolve) => {
        hanging.push(() => resolve({ ok: true, status: 200, json: async () => POLICY_VIEW }));
      });
    },
  });
  try {
    const dock = client.registrations
      .find(entry => entry.options['name'] === 'conversation.composer.dock');
    assert.ok(dock);
    const button = () => walk(client.render(dock.component, { sessionId: 's-1' }))
      .find(node => Array.isArray(node.children) && node.children.includes(label));
    const note = () => textOf(walk(client.render(dock.component, { sessionId: 's-1' }))
      .find(node => node.props?.['role'] === 'status'));
    (button()?.props?.['onClick'] as () => void)();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(button()?.props?.['disabled'], true, 'the item is busy while the write is open');
    assert.equal(note(), '');
    assert.equal(hanging.length, 1, 'the session write is in flight');

    const watchdog = timers.find(timer => timer.ms === 8000);
    assert.ok(watchdog, 'the item arms an 8000 ms recovery timer');
    watchdog.fire();
    assert.equal(button()?.props?.['disabled'], true,
      'the item stays busy while the write it waits for is open');
    assert.match(note(), /Still waiting/u);
    assert.match(note(), /still in flight/u);

    const page = client.registrations
      .find(entry => entry.options['name'] === 'plugins.row.config');
    assert.ok(page, 'the page registered');
    const pageProps = {
      view: 'page',
      form: {
        state: { status: 'ready', value: { sessionDefaults: { t1Percent: 37 } }, revision: 3 },
        mutate: async () => true,
      },
    };
    const pageReset = () => walk(client.render(page.component, pageProps))
      .find(node => Array.isArray(node.children) && node.children.includes('Reset to default'));
    const pageNote = () => textOf(walk(client.render(page.component, pageProps))
      .find(node => node.props?.['role'] === 'status') ?? null);
    (pageReset()?.props?.['onClick'] as () => void)();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(requests.some(body => body.includes('"resetDefaults":true')), false,
      'the reset starts no second write');
    assert.match(pageNote(), /another defaults write is still in flight/u);

    hanging.forEach(release => release());
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(requests.some(body => body.includes('"saveAsDefault":true')), true);
    assert.equal(note(), 'Saved as all sessions default: auto cremate on, T1 37%, T2 40%, T3 70%.');
    assert.equal(button()?.props?.['disabled'], false, 'the answer frees the item');

    watchdog.fire();
    assert.equal(note(), 'Saved as all sessions default: auto cremate on, T1 37%, T2 40%, T3 70%.',
      'the confirmation stands after the answered attempt\'s own timer fires');
    assert.equal(button()?.props?.['disabled'], false,
      'the save item stays free after the timer');
    assert.ok(pageReset(), 'the page reset item is still there after the timer');
    assert.equal(pageNote(), '', 'the page says nothing about that save');
  } finally {
    client.restore();
  }
});

function fireResetWindow(timers: Array<{ ms: number; fire: () => void }>): void {
  const window = timers.find(timer => timer.ms === 150);
  assert.ok(window, 'the reset queues a 150 ms window');
  window.fire();
}

test('ISSUE-1264: the page names its own hanging reset, and the answer clears the note', async () => {
  type Answer = { ok: boolean; status: number; json(): Promise<unknown> };
  const timers: Array<{ ms: number; fire: () => void }> = [];
  let settle!: (answer: Answer) => void;
  const answer = new Promise<Answer>((done) => { settle = done; });
  const requests: string[] = [];
  const client = loadClient({
    onTimer: (callback, ms) => { timers.push({ ms, fire: callback }); },
    fetch: (_url, init) => {
      requests.push(String(init?.method ?? 'GET'));
      if (init?.method === 'PUT') return answer;
      return Promise.resolve({
        ok: true, status: 200,
        json: async () => ({
          windowTokens: 400_000, tiered: true, policy: {}, defaults: {},
          allSessions: {}, effective: {},
        }),
      });
    },
  });
  try {
    const page = client.registrations
      .find(entry => entry.options['name'] === 'plugins.row.config');
    assert.ok(page, 'the page registered');
    const props: PageProps = {
      view: 'page',
      form: {
        state: { status: 'ready', value: { sessionDefaults: { t1Percent: 60 } }, revision: 2 },
        mutate: async () => true,
      },
    };
    const button = () => walk(client.render(page.component, props))
      .find(node => Array.isArray(node.children) && node.children.includes('Reset to default'));
    const note = () => textOf(walk(client.render(page.component, props))
      .find(node => node.props?.['role'] === 'status') ?? null);

    (button()?.props?.['onClick'] as () => void)();
    assert.match(note(), /Reset to default: waiting 150 ms/u, 'the item says it is waiting');
    fireResetWindow(timers);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(requests.length, 1, 'one defaults write is in flight');
    assert.equal(note(), 'Resetting the saved defaults…');

    const watchdog = timers.find(timer => timer.ms === 8000);
    assert.ok(watchdog, 'the page arms the same 8000 ms recovery timer');
    watchdog.fire();
    assert.match(note(), /Still waiting on the all-sessions default/u);
    assert.match(note(), /nothing else can be written/u);

    settle({
      ok: true, status: 200,
      json: async () => ({
        windowTokens: 400_000, tiered: true, policy: {}, defaults: {},
        allSessions: {}, effective: {
          enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.4,
          tierLineRatio: 0.4, t1Tokens: 100_000, t2Tokens: 160_000, t3Tokens: 280_000,
        },
      }),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.doesNotMatch(note(), /Still waiting/u, 'the wait is gone once the answer lands');
    assert.match(note(),
      /Reset to default: a session with no saved settings starts from this profile's own settings again/u);

    watchdog.fire();
    assert.doesNotMatch(note(), /Still waiting/u, 'a late timer cannot speak over the answer');
  } finally {
    client.restore();
  }
});

test('ISSUE-1264: a page default reset that throws leaves no timer to disable the item',
  async () => {
  const timers: Array<{ ms: number; fire: () => void }> = [];
  let puts = 0;
  const client = loadClient({
    seeds: [
      null, true, { left: 8, bottom: 8 }, false, false, POLICY_VIEW,
      { enabled: true, t1: 37, t2: 40, t3: 70 }, '', null,
    ],
    onTimer: (callback, ms) => { timers.push({ ms, fire: callback }); },
    fetch: (_url, init) => {
      if (init?.method === 'PUT') {
        puts += 1;
        throw new Error('the client went away');
      }
      return Promise.resolve({
        ok: true, status: 200,
        json: async () => ({
          windowTokens: 400_000, tiered: true, policy: {}, defaults: {},
          allSessions: {}, effective: {},
        }),
      });
    },
  });
  try {
    const page = client.registrations
      .find(entry => entry.options['name'] === 'plugins.row.config');
    assert.ok(page, 'the page registered');
    const pageProps = {
      view: 'page',
      form: {
        state: { status: 'ready', value: { sessionDefaults: { t1Percent: 37 } }, revision: 5 },
        mutate: async () => true,
      },
    };
    const reset = () => walk(client.render(page.component, pageProps))
      .find(node => Array.isArray(node.children) && node.children.includes('Reset to default'));
    const note = () => textOf(walk(client.render(page.component, pageProps))
      .find(node => node.props?.['role'] === 'status') ?? null);

    (reset()?.props?.['onClick'] as () => void)();
    fireResetWindow(timers);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(puts, 1, 'the write was attempted once');
    assert.match(note(), /^Not reset/u, 'the catch names the failure');
    assert.ok(reset(), 'the throw leaves the item ready');

    const watchdog = timers.find(timer => timer.ms === 8000);
    assert.ok(watchdog, 'the attempt armed its watchdog');
    watchdog.fire();
    assert.match(note(), /^Not reset/u, 'the fired timer cannot replace the failure');
    assert.ok(reset(), 'the fired timer cannot take the item away');

    (reset()?.props?.['onClick'] as () => void)();
    fireResetWindow(timers);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(puts, 2, 'the next click starts its own write');
  } finally {
    client.restore();
  }
});

test('ISSUE-1318: an unresolved Tier 1 share saves no percent and names the gap', async (t) => {
  const config = { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION };
  const unresolved = effectiveSessionPolicy({ pruneThresholdTokens: 300_000 }, null, config);
  assert.equal(unresolved.t1TriggerRatio, null,
    'an absolute bar with no window resolves to no ratio');
  assert.equal('t1Percent' in sessionDefaultsFromEffective(unresolved), false,
    'no percent is invented');

  const root = makeRoot(t);
  const saves: Array<Record<string, unknown>> = [];
  const host = {
    ...makeHost(root, { saves, defaults: () => ({ t2Percent: 45 }) }),
    sessions: new Map(),
    configWindowTokens: null,
  };
  const response = await handlePolicyRequest(host,
    request('/cremator/policy?session=s-unknown', 'PUT', { saveAsDefault: true }));
  assert.equal(response.status, 200);
  const body = await payload(response);
  const saved = body['savedAsDefault'] as Record<string, unknown>;
  assert.equal('t1Percent' in saved, false,
    'no T1 percent is stored over the existing default');
  assert.equal(saved['t2Percent'], 45, 'the other defaults still save');
  assert.match(String(body['savedAsDefaultStatus']),
    /T1 .*unchanged/u, 'the status names the unresolved share');
  assert.equal('t1Percent' in (saves[0] ?? {}), false);
});

test('ISSUE-1318: a known ratio and a known window still save the T1 percent', async (t) => {
  const config = { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION };
  assert.equal(sessionDefaultsFromEffective(
    effectiveSessionPolicy({ pruneThresholdTokens: 300_000 }, 400_000, config))['t1Percent'], 75,
    'a known window converts the absolute bar');
  assert.equal(sessionDefaultsFromEffective(
    effectiveSessionPolicy({ t1TriggerRatio: 0.2 }, null, config))['t1Percent'], 20,
    'a saved ratio needs no window');
});
runSuite('test/all-sessions-defaults.test.ts');

