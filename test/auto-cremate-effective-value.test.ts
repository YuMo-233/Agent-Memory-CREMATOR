import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSuite, test } from './support/cases.mjs';

interface PageForm {
  readonly state: {
    readonly status: 'ready';
    readonly value: Record<string, unknown>;
    readonly revision: number;
  };
  readonly mutate: (ops: unknown, revision?: number) => Promise<boolean>;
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

interface ServedResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

interface LoadOptions {
  readonly fetch: (url: string) => Promise<ServedResponse>;
}

function loadPage(options: LoadOptions) {
  const registrations: Array<{ options: Record<string, unknown>; component: (props: unknown) => unknown }> = [];
  const store: unknown[] = [];
  const effects: boolean[] = [];
  let hookAt = 0;
  let effectAt = 0;
  const React = {
    useState(init: unknown) {
      const at = hookAt;
      hookAt += 1;
      if (!(at in store)) {
        store[at] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      return [store[at], (next: unknown) => { store[at] = next; }];
    },
    useRef(init: unknown) {
      return { current: init };
    },
    useEffect(fn: () => (() => void) | undefined) {
      const at = effectAt;
      effectAt += 1;
      if (effects[at]) return;
      effects[at] = true;
      fn();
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
  (globalThis as Record<string, unknown>)['window'] = {
    navigator: { language: 'en' },
    addEventListener() {}, removeEventListener() {},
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
  (globalThis as Record<string, unknown>)['fetch'] =
    (url: string): Promise<ServedResponse> => options.fetch(url);
  new Function(readFileSync('client/client.js', 'utf8'))();
  module?.apply({ slots: {
    inject(_name: string, callback: () => unknown) { callback(); },
    register(entry: Record<string, unknown>, component: unknown) {
      registrations.push({ options: entry, component: component as never });
      return () => {};
    },
  } });
  const render = (component: unknown, props: unknown): unknown => {
    hookAt = 0;
    effectAt = 0;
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

function servedPayload(values: {
  readonly enabled: boolean;
  readonly t1Percent?: number | null;
  readonly t2Percent?: number | null;
  readonly t3Percent?: number | null;
}): Record<string, unknown> {
  const share = (percent: number | null | undefined, fallback: number): number =>
    typeof percent === 'number' ? percent / 100 : fallback;
  return {
    windowTokens: 400_000,
    tiered: true,
    policy: {},
    effective: {
      enabled: values.enabled,
      t1TriggerRatio: typeof values.t1Percent === 'number' ? values.t1Percent / 100 : null,
      t1Tokens: null,
      t2PostPassRatio: share(values.t2Percent, 0.4),
      t2Tokens: null,
      tierLineRatio: share(values.t3Percent, 0.4),
      t3Tokens: null,
      t3MaxPercent: 99,
    },
    defaults: { enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.4, tierLineRatio: 0.4 },
  };
}

async function answeredPage(client: ReturnType<typeof loadPage>, row: Record<string, unknown>,
  written: unknown[] = []): Promise<{ tree: unknown; box: { checked: unknown; click: () => void; label: string } }> {
  const page = client.registrations.find(entry => entry.options['name'] === 'plugins.row.config');
  assert.ok(page, 'the row config page registered');
  const form: PageForm = {
    state: { status: 'ready', value: { sessionDefaults: row }, revision: 7 },
    mutate: async (ops) => { written.push(ops); return true; },
  };
  client.render(page.component, { view: 'page', form });
  await new Promise(resolve => setTimeout(resolve, 0));
  const tree = client.render(page.component, { view: 'page', form });
  const nodes = walk(tree);
  const box = nodes.find(node => node.props?.['type'] === 'checkbox');
  const label = nodes.find(node => Array.isArray(node.children)
    && node.children.some(child => (child as Node | undefined)?.props?.['type'] === 'checkbox'));
  return {
    tree,
    box: {
      checked: box?.props?.['checked'],
      click: box?.props?.['onChange'] as () => void,
      label: textOf(label),
    },
  };
}

function sliderValues(tree: unknown): unknown[] {
  return walk(tree).filter(node => node.props?.['type'] === 'range')
    .map(node => node.props?.['value']);
}

test('nothing saved shows on, and one click writes off', async (t) => {
  const payload = servedPayload({ enabled: true, t1Percent: 50, t2Percent: 55, t3Percent: 65 });
  const client = loadPage({ fetch: async () => ({ ok: true, status: 200, json: async () => payload }) });
  t.after(client.restore);
  const written: unknown[] = [];
  const { tree, box } = await answeredPage(client, {}, written);

  assert.equal(box.checked, true,
    'a session with no saved settings starts on, so the page shows on');
  assert.match(box.label, /not set/, 'the row says the value is not one the operator stored');
  assert.deepEqual(sliderValues(tree), [50, 55, 65],
    'the rows take the route numbers, not their own literals');

  box.click();
  assert.deepEqual(written[0], [
    { op: 'set', path: ['sessionDefaults', 'enabled'], value: false },
  ], 'a click writes the opposite of the value on screen');
});

test('a saved default off shows off, and a saved default on shows on', async (t) => {
  const offClient = loadPage({
    fetch: async () => ({
      ok: true, status: 200, json: async () => servedPayload({ enabled: false }),
    }),
  });
  t.after(offClient.restore);
  const off = await answeredPage(offClient, { enabled: false });
  assert.equal(off.box.checked, false, 'a saved default with the switch off shows off');
  assert.doesNotMatch(off.box.label, /not set/, 'a stored value is not named as unset');

  const onClient = loadPage({
    fetch: async () => ({
      ok: true, status: 200, json: async () => servedPayload({ enabled: true }),
    }),
  });
  t.after(onClient.restore);
  const on = await answeredPage(onClient, { enabled: true });
  assert.equal(on.box.checked, true, 'a saved default with the switch on shows on');
  assert.doesNotMatch(on.box.label, /not set/, 'a stored value is not named as unset');
});

test('a percent the route cannot name keeps its own row and says so', async (t) => {
  const client = loadPage({
    fetch: async () => ({
      ok: true, status: 200, json: async () => servedPayload({
        enabled: true, t1Percent: null, t2Percent: 55, t3Percent: 65,
      }),
    }),
  });
  t.after(client.restore);
  const { tree } = await answeredPage(client, {});
  assert.deepEqual(sliderValues(tree), [25, 55, 65]);
  assert.match(textOf(tree), /effective value unknown here/,
    'the row the route could not resolve says so instead of inventing a number');
});

test('a read that fails is named, and the stored row stays on screen', async (t) => {
  const written: unknown[] = [];
  const client = loadPage({ fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
  t.after(client.restore);
  const { tree, box } = await answeredPage(client, {}, written);
  assert.match(textOf(tree), /The effective values could not be read here/);
  assert.match(box.label, /effective value unreadable here/);
  box.click();
  assert.deepEqual(written[0], [
    { op: 'set', path: ['sessionDefaults', 'enabled'], value: true },
  ]);
});

runSuite('test/auto-cremate-effective-value.test.ts');

