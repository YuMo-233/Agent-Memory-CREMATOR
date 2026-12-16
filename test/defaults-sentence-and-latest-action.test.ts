import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSuite, test } from './support/cases.mjs';

interface Answer { ok: boolean; status: number; json(): Promise<unknown> }

interface LoadOptions {
  readonly language?: string;
  readonly seeds?: readonly unknown[];
  readonly fetch?: (url: string, init?: { method?: string; body?: string }) => Promise<Answer>;
}

interface Node {
  type?: unknown;
  props?: Record<string, unknown>;
  children?: unknown;
}

const DEFAULTS_WRITE = '/cremator/policy';

const PAGE_ANSWER = {
  windowTokens: 400_000, tiered: true, policy: {}, defaults: {},
  allSessions: { enabled: true, t1Percent: 60, t2Percent: 40, t3Percent: 40 },
  effective: {
    enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240_000,
    t2PostPassRatio: 0.4, t2Tokens: 160_001,
    tierLineRatio: 0.4, t3Tokens: 160_000,
  },
};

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

function loadClient(options: LoadOptions = {}) {
  const registrations: Array<{
    options: Record<string, unknown>;
    component: (props: unknown) => unknown;
  }> = [];
  const store: unknown[] = [...(options.seeds ?? [])];
  const refs: Array<{ current: unknown }> = [];
  let hookAt = 0;
  let refAt = 0;
  let effectAt = 0;
  const effects: Array<() => void> = [];
  const ranEffects = new Set<number>();
  const React = {
    useState(init: unknown) {
      const at = hookAt;
      hookAt += 1;
      if (!(at in store)) {
        store[at] = typeof init === 'function' ? (init as () => unknown)() : init;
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
    useEffect(callback: () => unknown) {
      const at = effectAt;
      effectAt += 1;
      effects[at] = () => { callback(); };
    },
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
  let timerId = 0;
  const timers = new Map<number, { ms: number; run: () => void }>();
  (globalThis as Record<string, unknown>)['window'] = {
    navigator: { language: options.language ?? 'en' },
    innerWidth: 1024, innerHeight: 768,
    addEventListener() {}, removeEventListener() {},
    setTimeout(callback: () => void, ms?: number) {
      timerId += 1;
      timers.set(timerId, { ms: typeof ms === 'number' ? ms : 0, run: callback });
      return timerId;
    },
    clearTimeout(id?: number) { if (typeof id === 'number') timers.delete(id); },
    setInterval() { return 0; },
    clearInterval() {},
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
    addEventListener() {}, removeEventListener() {}, body: {}, visibilityState: 'visible',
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
    effectAt = 0;
    return (component as (p: unknown) => unknown)(props);
  };
  const runEffects = (): void => {
    for (let at = 0; at < effects.length; at += 1) {
      if (ranEffects.has(at)) continue;
      ranEffects.add(at);
      effects[at]?.();
    }
  };
  const fireWindow = (ms: number): void => {
    for (const [id, timer] of [...timers.entries()]) {
      if (timer.ms !== ms) continue;
      timers.delete(id);
      timer.run();
    }
  };
  const restore = (): void => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else (globalThis as Record<string, unknown>)[key] = value;
    }
  };
  return { registrations, render, restore, runEffects, fireWindow };
}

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

function leaves(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) leaves(child, out); return out; }
  leaves((node as Node).children, out);
  return out;
}

function buttonOf(tree: unknown, label: string): Node | undefined {
  return walk(tree).find(node => node.type === 'button'
    && Array.isArray(node.children) && node.children.includes(label));
}

function rangeOf(tree: unknown, label: string): Node | undefined {
  return walk(tree)
    .find(node => node.props?.['type'] === 'range' && node.props?.['aria-label'] === label);
}

function statusOf(tree: unknown): string {
  const node = walk(tree).find(entry => entry.props?.['role'] === 'status');
  return node ? textOf(node) : '';
}

async function settle(): Promise<void> {
  for (let at = 0; at < 4; at += 1) await new Promise(resolve => setImmediate(resolve));
}

interface PageForm {
  readonly state: {
    readonly status: 'ready';
    readonly value: Record<string, unknown>;
    readonly revision: number;
  };
  readonly mutate: (ops: unknown, revision?: number) => Promise<boolean>;
}

function pageForm(): PageForm {
  return {
    state: {
      status: 'ready',
      value: { sessionDefaults: { enabled: true, t1Percent: 60, t2Percent: 40, t3Percent: 40 } },
      revision: 3,
    },
    mutate: async () => true,
  };
}

function seedDock(): readonly unknown[] {
  return [null, true, { left: 8, bottom: 8 }, false, false, POLICY_VIEW,
    { enabled: true, t1: 25, t2: 40, t3: 70 }, '', null, 0];
}

function requestLog(fetchCalls: string[]): string[] {
  return fetchCalls;
}

test('ISSUE-1274: the page prints the tier sentence with the percent and the count', async (t) => {
  const client = loadClient({
    fetch: async () => ({ ok: true, status: 200, json: async () => PAGE_ANSWER }),
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  const form = pageForm();
  client.render(page.component, { view: 'page', form });
  client.runEffects();
  await settle();
  const tree = client.render(page.component, { view: 'page', form });
  assert.ok(
    textOf(tree).includes('T1 auto cremate every new > 60% (240k)'),
    "the sentence is the ticket's own: \"T1 auto cremate every new > X% (Xk)\"",
  );
  const words = leaves(tree);
  const at = words.indexOf('T2 queue a fold at the compaction point if post T1 total >');
  assert.deepEqual(words.slice(at, at + 3),
    ['T2 queue a fold at the compaction point if post T1 total >', '40% (160k)', ''],
    'every row names its own bar, with the count that bar sits at');

  const chinese = loadClient({
    language: 'zh-CN',
    fetch: async () => ({ ok: true, status: 200, json: async () => PAGE_ANSWER }),
  });
  t.after(chinese.restore);
  const zhPage = chinese.registrations
    .find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(zhPage, 'the page registered');
  chinese.render(zhPage.component, { view: 'page', form });
  chinese.runEffects();
  await settle();
  const zhWords = leaves(chinese.render(zhPage.component, { view: 'page', form }));
  const zhAt = zhWords.indexOf('增量每 >');
  assert.ok(zhAt >= 0, 'the Chinese set is drawn');
  assert.deepEqual(zhWords.slice(zhAt, zhAt + 3),
    ['增量每 >', '60% (240k)', '时触发 T1 自动焚化'], 'the Chinese sentence, word for word');
  assert.equal(zhWords[zhAt] + ' ' + zhWords[zhAt + 1] + zhWords[zhAt + 2],
    '增量每 > 60% (240k)时触发 T1 自动焚化', 'the ticket reads as one sentence on screen');
});

test('ISSUE-1274: a page save inside the reset window drops the reset', async (t) => {
  const calls: string[] = [];
  const client = loadClient({
    fetch: async (url, init) => {
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${String(init?.body ?? '')}`);
      return { ok: true, status: 200, json: async () => PAGE_ANSWER };
    },
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  const writes: Array<{ ops: unknown; revision?: number | undefined }> = [];
  const form: PageForm = {
    state: pageForm().state,
    mutate: async (ops, revision) => {
      writes.push({ ops, revision });
      return true;
    },
  };

  let tree = client.render(page.component, { view: 'page', form });
  const reset = buttonOf(tree, 'Reset to default');
  assert.ok(reset, 'the page carries one reset control');
  (reset?.props?.['onClick'] as () => void)();
  await settle();
  assert.deepEqual(calls, [], 'the reset sends nothing at the click');
  tree = client.render(page.component, { view: 'page', form });
  assert.match(textOf(tree), /Reset to default: waiting 150 ms/u,
    'the reset says it is waiting');

  const slider = rangeOf(tree, 'T1 auto cremate every new >');
  assert.ok(slider, 'the T1 slider is on the page');
  (slider?.props?.['onChange'] as (event: unknown) => void)({ target: { value: '60' } });
  await settle();
  assert.equal(writes.length, 1, 'the values moved are saved now');
  assert.deepEqual(requestLog(calls), [], 'the save keeps the reset from being sent, too');

  client.fireWindow(150);
  await settle();
  assert.deepEqual(calls, [], 'the reset the save dropped never runs');

  const after = client.render(page.component, { view: 'page', form });
  const text = textOf(after);
  assert.match(text, /Saved\./u, 'the page reports the save');
  assert.doesNotMatch(text,
    /(?:Not reset|did not land|still in flight|waiting 150 ms)/u,
    'nothing is said about the reset');

  (buttonOf(after, 'Reset to default')?.props?.['onClick'] as () => void)();
  await settle();
  assert.match(textOf(client.render(page.component, { view: 'page', form })),
    /Reset to default: waiting 150 ms/u, 'the reset control answers a new click');
  client.fireWindow(150);
  await settle();
  assert.deepEqual(calls, ['PUT /cremator/policy {"resetDefaults":true}'],
    'the next reset is the only write the route saw');
});


const PARENT_VIEW = {
  ...POLICY_VIEW,
  policy: { t1TriggerRatio: 0.3 },
  t1BarTokens: 200_000,
  effective: { ...POLICY_VIEW.effective, t1TriggerRatio: 0.5, t1Tokens: 200_000 },
  settingsSource: 'parent',
  settingsStatus: "In force: the parent session's model entry",
  modelSettings: { differentiateModels: true, subagentsInheritParent: true, models: {} },
  modelKeys: [],
  modelKey: 'p/m',
};

test('ISSUE-1375: a subagent with the override on shows the parent bar and cannot move it',
  async (t) => {
    const client = loadClient({
      seeds: [null, true, { left: 8, bottom: 8 }, false, false, null, null, '', null, 0],
      fetch: async () => ({ ok: true, status: 200, json: async () => PARENT_VIEW }),
    });
    t.after(client.restore);
    const dock = client.registrations
      .find(entry => entry.options['name'] === 'conversation.composer.dock');
    assert.ok(dock, 'the dock registered');
    client.render(dock.component, { sessionId: 's-1' });
    client.runEffects();
    await settle();
    const tree = client.render(dock.component, { sessionId: 's-1' });
    const slider = rangeOf(tree, 'T1 auto cremate every new >');
    assert.ok(slider, 'the T1 slider is drawn');
    assert.equal(slider.props?.['value'], '50',
      'the parent 50% is shown, not the child\'s stored 30%');
    assert.equal(slider.props?.['disabled'], true,
      'an edit here cannot take effect, so the control is inert');
    assert.match(textOf(tree), /50% \(200k\)/u, 'the count is the parent bar, 200k');
  });

const INHERIT_VIEW = {
  ...POLICY_VIEW,
  windowTokens: 100_000,
  policy: { t1TriggerRatio: 0.3, t2PostPassRatio: 0.45, tierLineRatio: 0.6 },
  t1BarTokens: 70_000,
  effective: {
    enabled: false, t1TriggerRatio: 0.7, t1Tokens: 70_000,
    t2PostPassRatio: 0.5, t2Tokens: 50_001, tierLineRatio: 0.8, t3Tokens: 80_000,
    t3MaxPercent: 99,
  },
  defaults: { enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.4, tierLineRatio: 0.4 },
  settingsSource: 'parent',
  settingsStatus: "In force: the parent session's own saved settings",
  modelSettings: { differentiateModels: true, subagentsInheritParent: true, models: {} },
  modelKeys: [],
  modelKey: 'p/m',
};

test('ISSUE-1375: the override on shows every parent tier and no stored text',
  { timeout: 5000 }, async (t) => {
    const client = loadClient({
      seeds: [null, true, { left: 8, bottom: 8 }, false, false, null, null, '', null, 0],
      fetch: async () => ({ ok: true, status: 200, json: async () => INHERIT_VIEW }),
    });
    t.after(client.restore);
    const dock = client.registrations
      .find(entry => entry.options['name'] === 'conversation.composer.dock');
    assert.ok(dock, 'the dock registered');
    client.render(dock.component, { sessionId: 's-1' });
    client.runEffects();
    await settle();
    const tree = client.render(dock.component, { sessionId: 's-1' });
    assert.equal(rangeOf(tree, 'T1 auto cremate every new >')?.props?.['value'], '70',
      'T1 is the parent\'s 70%, not the child\'s stored 30%');
    assert.equal(rangeOf(tree, 'T2 queue a fold at the compaction point if post T1 total >')
      ?.props?.['value'], '50', 'T2 is the parent\'s 50%, not the child\'s 45%');
    assert.equal(rangeOf(tree, 'T3 compact if post T2 total >')?.props?.['value'], '80',
      'T3 is the parent\'s 80%, not the child\'s 60%');
    assert.doesNotMatch(textOf(tree), /stored/iu,
      'no tier row prints a stored reading from the child\'s file');
  });
test('ISSUE-1274: a popover save inside the page reset window drops the reset', async (t) => {
  const calls: string[] = [];
  const client = loadClient({
    seeds: seedDock(),
    fetch: async (url, init) => {
      const body = String(init?.body ?? '');
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${body}`);
      if (body.includes('"saveAsDefault":true')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            ...POLICY_VIEW,
            savedAsDefault: { enabled: true, t1Percent: 25, t2Percent: 40, t3Percent: 70 },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ...POLICY_VIEW }) };
    },
  });
  t.after(client.restore);
  const dock = client.registrations
    .find(entry => entry.options['name'] === 'conversation.composer.dock');
  assert.ok(dock, 'the dock registered');

  assert.equal(buttonOf(client.render(dock.component, { sessionId: 's-1' }),
    'Reset to default'), undefined, 'the popover carries no all-sessions reset');
  const page = client.registrations
    .find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  const form = {
    state: { status: 'ready', value: { sessionDefaults: { t1Percent: 25 } }, revision: 4 },
    mutate: async () => true,
  };
  const reset = buttonOf(client.render(page.component, { view: 'page', form }),
    'Reset to default');
  assert.ok(reset, 'the page carries the reset item');
  (reset?.props?.['onClick'] as () => void)();
  await settle();
  assert.deepEqual(calls, [] as string[], 'the reset sends nothing at the click');

  const save = buttonOf(client.render(dock.component, { sessionId: 's-1' }),
    'Save current settings as all sessions default');
  assert.ok(save, 'the popover carries the save item');
  (save?.props?.['onClick'] as () => void)();
  await settle();
  assert.equal(calls.filter(call => call.includes('"saveAsDefault":true')).length, 1,
    'the save is the newer action, so it is what the route is sent');

  client.fireWindow(150);
  await settle();
  assert.equal(calls.some(call => call.includes('"resetDefaults":true')), false,
    'the reset the save dropped never runs');

  const tree = client.render(dock.component, { sessionId: 's-1' });
  const note = statusOf(tree);
  assert.match(note, /Saved as all sessions default/u, 'the popover reports the save');
  assert.doesNotMatch(note, /(?:Not reset|did not land|still in flight|waiting 150 ms)/u,
    'nothing is said about the reset');
  assert.equal(buttonOf(tree, 'Save current settings as all sessions default')
    ?.props?.['disabled'], false, 'the save item sits at rest');

  (buttonOf(client.render(page.component, { view: 'page', form }),
    'Reset to default')?.props?.['onClick'] as () => void)();
  await settle();
  client.fireWindow(150);
  await settle();
  assert.equal(calls.filter(call => call.includes('"resetDefaults":true')).length, 1,
    'the next reset is the only reset the route saw');
});


test('ISSUE-1274: a page reset with no save inside its window still runs', async (t) => {
  const calls: string[] = [];
  const client = loadClient({
    fetch: async (url, init) => {
      calls.push(`${String(init?.method ?? 'GET')} ${url} ${String(init?.body ?? '')}`);
      return { ok: true, status: 200, json: async () => PAGE_ANSWER };
    },
  });
  t.after(client.restore);
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  const form = pageForm();
  const tree = client.render(page.component, { view: 'page', form });
  (buttonOf(tree, 'Reset to default')?.props?.['onClick'] as () => void)();
  await settle();
  assert.deepEqual(calls, [], 'nothing is sent at the click');
  client.fireWindow(150);
  await settle();
  assert.deepEqual(calls, [`PUT ${DEFAULTS_WRITE} {"resetDefaults":true}`],
    'the reset runs at the end of its window');
});

test('ISSUE-1274: the popover save item stays clickable while the page reset waits', async (t) => {
  const client = loadClient({
    seeds: seedDock(),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ...POLICY_VIEW }) }),
  });
  t.after(client.restore);
  const dock = client.registrations
    .find(entry => entry.options['name'] === 'conversation.composer.dock');
  assert.ok(dock, 'the dock registered');
  const page = client.registrations
    .find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the page registered');
  (buttonOf(client.render(page.component, { view: 'page', form: pageForm() }),
    'Reset to default')?.props?.['onClick'] as () => void)();
  await settle();
  const after = client.render(dock.component, { sessionId: 's-1' });
  assert.equal(buttonOf(after, 'Save current settings as all sessions default')
    ?.props?.['disabled'], false, 'a reset only waiting in its window holds no write');
});

runSuite('test/defaults-sentence-and-latest-action.test.ts');

