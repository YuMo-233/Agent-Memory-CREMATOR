import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { handlePolicyRequest } from '../src/policy-route.js';
import type { PolicyRouteHost } from '../src/policy-route.js';
import { SessionPolicyStore, readSessionDefaults } from '../src/session-policy.js';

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

interface HostOptions {
  readonly saves?: Array<Record<string, unknown>>;
}

function makeHost(root: string, options: HostOptions = {}): PolicyRouteHost {
  const store = new SessionPolicyStore();
  return {
    sessions: new Map([['s-1', { windowTokens: 400_000 }]]),
    storageRoot: root,
    configWindowTokens: 400_000,
    tiered: true,
    config: { pruneThresholdTokens: 100_000, tieredCompaction: DEFAULT_TIERED_COMPACTION },
    readPolicy: sessionId => store.read(root, sessionId),
    savePolicy: (sessionId, policy) => {
      if (policy === null) store.clear(root, sessionId);
      else store.write(root, sessionId, policy);
    },
    readDefaults: () => readSessionDefaults(options.saves?.[options.saves.length - 1] ?? {}),
    saveDefaults: async (values) => { options.saves?.push({ ...values }); },
  };
}

test('a reset clears the saved defaults, keeps a session record, and leaves the row config in force', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-reset-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const saves: Array<Record<string, unknown>> = [];
  const host = makeHost(root, { saves });

  const own = await handlePolicyRequest(host,
    request('/cremator/policy?session=s-1', 'PUT', { t2PostPassRatio: 0.6 }));
  assert.equal(own.status, 200);
  const saved = await handlePolicyRequest(host,
    request('/cremator/policy?session=s-1', 'PUT', { saveAsDefault: true }));
  assert.equal(saved.status, 200);
  assert.equal(saves.length, 1, 'the save item wrote the record');
  const fresh = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-2')));
  assert.equal((fresh['effective'] as Record<string, unknown>)['t2PostPassRatio'], 0.6,
    'a session with no settings starts from the default');

  const reset = await handlePolicyRequest(host, request('/cremator/policy', 'PUT',
    { resetDefaults: true }));
  assert.equal(reset.status, 200);
  assert.equal(reset.headers.get('cache-control'), 'no-store');
  const answer = await payload(reset);
  assert.deepEqual(saves[saves.length - 1], {},
    'the record is cleared: an empty object is no default at all');
  assert.deepEqual(answer['allSessions'], {}, 'the answer says nothing is saved');
  const effective = answer['effective'] as Record<string, unknown>;
  assert.equal(effective['t2PostPassRatio'], DEFAULT_TIERED_COMPACTION.t2PostPassRatio,
    'the answer is the row config, not the record that was cleared');
  assert.equal(effective['t1TriggerRatio'], 0.25, 'and the T1 bar is the configured one');

  const page = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?defaults=1')));
  assert.deepEqual(page['allSessions'], {});
  assert.equal((page['effective'] as Record<string, unknown>)['t2PostPassRatio'],
    DEFAULT_TIERED_COMPACTION.t2PostPassRatio);

  const opened = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-3')));
  assert.equal((opened['effective'] as Record<string, unknown>)['t2PostPassRatio'],
    DEFAULT_TIERED_COMPACTION.t2PostPassRatio);

  const kept = await payload(await handlePolicyRequest(host,
    request('/cremator/policy?session=s-1')));
  assert.deepEqual(kept['policy'], { t2PostPassRatio: 0.6 });
  assert.equal((kept['effective'] as Record<string, unknown>)['t2PostPassRatio'], 0.6,
    'the session still runs under its own value');

  const mixed = await handlePolicyRequest(host, request('/cremator/policy', 'PUT',
    { resetDefaults: true, t1Percent: 40 }));
  assert.equal(mixed.status, 400);
  assert.match(String((await payload(mixed))['error']), /cannot be combined/u);
  const notTrue = await handlePolicyRequest(host, request('/cremator/policy', 'PUT',
    { resetDefaults: false }));
  assert.equal(notTrue.status, 400);
  const foreign = new Request(`http://${SITE}/cremator/policy`, {
    method: 'PUT',
    headers: { host: SITE, 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ resetDefaults: true }),
  });
  assert.equal((await handlePolicyRequest(host, foreign)).status, 403);
});

interface PageForm {
  readonly state: {
    readonly status: 'ready';
    readonly value: Record<string, unknown>;
    readonly revision: number;
  };
  readonly mutate: (ops: unknown, revision?: number) => Promise<boolean>;
}

interface LoadOptions {
  readonly seeds?: readonly unknown[];
  readonly fetch?: (url: string, init?: { method?: string; body?: string }) =>
    Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
}

function loadClient(options: LoadOptions = {}) {
  const registrations: Array<{
    options: Record<string, unknown>;
    component: (props: unknown) => unknown;
  }> = [];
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
        store[at] = typeof next === 'function'
          ? (next as (current: unknown) => unknown)(store[at]) : next;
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
  const timers: Array<() => void> = [];
  (globalThis as Record<string, unknown>)['window'] = {
    navigator: { language: 'en' },
    addEventListener() {}, removeEventListener() {},
    setTimeout(callback: () => void) { timers.push(callback); return timers.length; },
    clearTimeout() {},
    __ModuleLoader__: {
      load({ factory }: { factory: (require: (name: string) => unknown) => never }) {
        module = factory((name: string) => {
          if (name === 'react') return React;
          if (name === 'react-dom') return { createPortal: (node: unknown) => node };
          throw new Error(`unexpected require ${name}`);
        });
      },
    },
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
      register(registration: Record<string, unknown>, component: unknown) {
        registrations.push({ options: registration, component: component as never });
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
  const runTimers = (): void => {
    for (const run of timers.splice(0)) run();
  };
  return { registrations, render, restore, runTimers };
}

interface Node { type?: unknown; props?: Record<string, unknown>; children?: unknown }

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

function pageResetButton(tree: unknown): Node | undefined {
  return walk(tree).find(node => node.type === 'button'
    && Array.isArray(node.children) && node.children.includes('Reset to default'));
}

test('the config page carries one reset control, and it clears through the route', async (t) => {
  const calls: string[] = [];
  const client = loadClient({
    seeds: [null, { values: { enabled: true, t1: 60, t2: 40, t3: 40 } }],
    fetch: async (url, init) => {
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${String(init?.body ?? '')}`);
      return { ok: true, status: 200, json: async () => ({
        windowTokens: 400_000, tiered: true, policy: {}, defaults: {},
        allSessions: {},
        effective: {
          enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100_000,
          t2PostPassRatio: 0.4, t3Tokens: 160_000, tierLineRatio: 0.4,
        },
      }) };
    },
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  const form: PageForm = {
    state: { status: 'ready', value: { sessionDefaults: { t1Percent: 60 } }, revision: 7 },
    mutate: async () => true,
  };
  const tree = client.render(page.component, { view: 'page', form });
  const reset = pageResetButton(tree);
  assert.ok(reset, 'the page carries "Reset to default"');
  assert.equal(textOf(tree).includes('60%'), true, 'the saved default is shown before the click');

  (reset?.props?.['onClick'] as () => void)();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], 'nothing is sent at the click');
  assert.match(textOf(client.render(page.component, { view: 'page', form })),
    /Reset to default: waiting 150 ms/u, 'the item says it is waiting');
  (pageResetButton(client.render(page.component, { view: 'page', form }))
    ?.props?.['onClick'] as () => void)();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], 'the second click starts nothing either');
  client.runTimers();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['PUT /cremator/policy {"resetDefaults":true}'],
    'one sessionless write, and nothing else');
  assert.match(textOf(client.render(page.component, { view: 'page', form })),
    /Reset to default: a session with no saved settings starts from this profile's own settings again/u,
    'the page confirms the reset');

  assert.equal(walk(tree).find(node => node.type === 'button'
    && node.props?.['title'] === 'Clear the stored all-sessions default'), undefined);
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

test('the popover carries no all-sessions reset, and its own Reset still clears this chat', async (t) => {
  const calls: string[] = [];
  const client = loadClient({
    seeds: [null, true, { left: 8, bottom: 8 }, false, false, POLICY_VIEW,
      { enabled: true, t1: 25, t2: 40, t3: 70 }, '', null, 0],
    fetch: async (url, init) => {
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${String(init?.body ?? '')}`);
      return { ok: true, status: 200, json: async () => ({
        netBytes: 0, display: '0 B', ...POLICY_VIEW,
      }) };
    },
  });
  t.after(client.restore);
  const dock = client.registrations
    .find(entry => entry.options['name'] === 'conversation.composer.dock');
  assert.ok(dock, 'the dock registered');
  const tree = client.render(dock.component, { sessionId: 's-1' });
  const buttons = walk(tree).filter(node => node.type === 'button');
  assert.equal(buttons.find(node => Array.isArray(node.children)
    && node.children.includes('Reset to default')), undefined,
  'the popover carries no all-sessions reset');
  const sessionReset = buttons.find(node => Array.isArray(node.children)
    && node.children.includes('Reset'));
  assert.ok(sessionReset, "the session's own Reset is still its own control");

  (sessionReset?.props?.['onClick'] as () => void)();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['PUT /cremator/policy?session=s-1 {"reset":true}'],
    'one session-scoped write, and nothing else');
  const status = walk(client.render(dock.component, { sessionId: 's-1' }))
    .filter(node => node.props?.['role'] === 'status').map(node => textOf(node));
  assert.equal(status.some(text => /Reset to default/u.test(text)), false,
    'no all-sessions confirmation is shown in the popover');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function defaultsAnswer(
  record: Record<string, unknown>,
  effective: Record<string, unknown>,
): Record<string, unknown> {
  return {
    windowTokens: 400_000, tiered: true, policy: {}, defaults: {},
    allSessions: record, effective,
  };
}

const IN_FORCE = {
  enabled: true,
  t1TriggerRatio: 0.25,
  t2PostPassRatio: 0.4,
  tierLineRatio: 0.4,
  t1Tokens: 100_000,
  t2Tokens: 160_000,
  t3Tokens: 280_000,
};

const OLD_RECORD = { enabled: false, t1Percent: 60, t2Percent: 55, t3Percent: 70 };

test('ISSUE-1264: a reset answer is what the page shows, not the row it was handed', async (t) => {
  const client = loadClient({
    seeds: [null, { values: { enabled: false, t1: 60, t2: 55, t3: 70 } }],
    fetch: async (_url, init) => {
      if (init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => defaultsAnswer({}, IN_FORCE) };
      }
      return { ok: true, status: 200, json: async () => defaultsAnswer(OLD_RECORD, IN_FORCE) };
    },
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  const form: PageForm = {
    state: { status: 'ready', value: { sessionDefaults: OLD_RECORD }, revision: 3 },
    mutate: async () => true,
  };
  const props = { view: 'page', form } as const;
  assert.equal(textOf(client.render(page.component, props)).includes('60%'), true,
    'the row the host handed over is drawn first');

  (pageResetButton(client.render(page.component, props))?.props?.['onClick'] as () => void)();
  client.runTimers();
  await new Promise(resolve => setImmediate(resolve));

  const shown = textOf(client.render(page.component, props));
  assert.equal(shown.includes('25%'), true, 'T1 is the percent in force');
  assert.equal(shown.includes('40%'), true, 'T2 and T3 are the percents in force');
  assert.equal(shown.includes('60%'), false, 'the reset T1 is not drawn');
  assert.equal(shown.includes('55%'), false, 'the reset T2 is not drawn');
  assert.equal(shown.includes('70%'), false, 'the reset T3 is not drawn');
  assert.match(shown, /not set/u, 'nothing is saved, so every field says so');
  const box = walk(client.render(page.component, props))
    .find(node => node.props?.['type'] === 'checkbox');
  assert.equal(box?.props?.['checked'], true, 'the switch is the value in force, not the old row');
});

test('ISSUE-1264: a second defaults write is refused while the first is open', async (t) => {
  const calls: string[] = [];
  const answer = deferred<{ ok: boolean; status: number; json(): Promise<unknown> }>();
  const client = loadClient({
    seeds: [null, { values: { enabled: true, t1: 60, t2: 55, t3: 70 } }],
    fetch: async (url, init) => {
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${String(init?.body ?? '')}`);
      if (init?.method === 'PUT') return answer.promise;
      return { ok: true, status: 200, json: async () => defaultsAnswer({}, IN_FORCE) };
    },
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page);
  const form: PageForm = {
    state: { status: 'ready', value: { sessionDefaults: OLD_RECORD }, revision: 3 },
    mutate: async () => true,
  };
  const props = { view: 'page', form } as const;
  const click = () => (pageResetButton(client.render(page.component, props))
    ?.props?.['onClick'] as () => void)();

  click();
  client.runTimers();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1, 'one defaults write is in flight');

  click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1, 'the second click starts no second write');
  assert.match(textOf(client.render(page.component, props)),
    /another defaults write is still in flight/u,
    'and it says why in plain words');

  answer.resolve({ ok: true, status: 200, json: async () => defaultsAnswer({}, IN_FORCE) });
  await new Promise(resolve => setImmediate(resolve));
  const landed = textOf(client.render(page.component, props));
  assert.match(landed,
    /Reset to default: a session with no saved settings starts from this profile's own settings again/u);
  assert.equal(landed.includes('25%'), true, 'the values the landed write left are drawn');
  assert.equal(landed.includes('60%'), false, 'the pre-click percent is gone');
});

test('ISSUE-1269: the refusal sentence ends the gate, so no second reset starts behind it', async (t) => {
  const calls: string[] = [];
  type Answer = { ok: boolean; status: number; json(): Promise<unknown> };
  const firstPut = deferred<Answer>();
  const secondPut = deferred<Answer>();
  const refusalBody = deferred<{ error: string }>();
  const puts = [firstPut, secondPut];
  let putAt = 0;
  const client = loadClient({
    seeds: [null, { values: { enabled: true, t1: 60, t2: 55, t3: 70 } }],
    fetch: async (url, init) => {
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${String(init?.body ?? '')}`);
      if (init?.method === 'PUT') return puts[putAt++]!.promise;
      return { ok: true, status: 200, json: async () => defaultsAnswer({}, IN_FORCE) };
    },
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page);
  const form: PageForm = {
    state: { status: 'ready', value: { sessionDefaults: OLD_RECORD }, revision: 3 },
    mutate: async () => true,
  };
  const props = { view: 'page', form } as const;
  const click = () => (pageResetButton(client.render(page.component, props))
    ?.props?.['onClick'] as () => void)();
  const note = () => textOf(client.render(page.component, props));

  click();
  client.runTimers();
  await new Promise(resolve => setImmediate(resolve));
  firstPut.resolve({ ok: false, status: 400, json: () => refusalBody.promise });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);

  click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1, 'no second write starts while the sentence is read');
  assert.match(note(), /another defaults write is still in flight/u);

  refusalBody.resolve({ error: 'the first write was refused' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(note(), /Not reset: the first write was refused/u,
    'the route sentence is what the page keeps');

  click();
  client.runTimers();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2, 'the reset item is free once that sentence landed');
  secondPut.resolve({ ok: true, status: 200, json: async () => defaultsAnswer({}, IN_FORCE) });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(note(),
    /Reset to default: a session with no saved settings starts from this profile's own settings again/u);
});

runSuite('test/reset-to-default.test.ts');

