import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSuite, test } from './support/cases.mjs';

interface Answer { ok: boolean; status: number; json(): Promise<unknown> }

interface LoadOptions {
  readonly seeds?: readonly unknown[];
  readonly fetch?: (url: string, init?: { method?: string; body?: string }) => Promise<Answer>;
}

interface Node {
  type?: unknown;
  props?: Record<string, unknown>;
  children?: unknown;
}

const T1_LABEL = 'T1 auto cremate every new >';
const T2_LABEL = 'T2 queue a fold at the compaction point if post T1 total >';
const T3_LABEL = 'T3 compact if post T2 total >';
const STOP_LABEL = 'stop auto trigger if nearing compaction';
const NOTE = /Inherited from the parent session; these settings are read-only here\./u;

const PARENT_VIEW = {
  sessionId: 's-1', windowTokens: 100_000, tiered: true,
  policy: { t1TriggerRatio: 0.3, t2PostPassRatio: 0.45, tierLineRatio: 0.6 },
  t1BarTokens: 70_000, trigger: null, rearmAt: null,
  effective: {
    enabled: false, t1TriggerRatio: 0.7, t1Tokens: 70_000,
    t2PostPassRatio: 0.5, t2Tokens: 50_001, tierLineRatio: 0.8, t3Tokens: 80_000,
    t3MaxPercent: 99,
  },
  defaults: { enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.4, tierLineRatio: 0.4 },
  allSessions: {},
  settingsSource: 'parent',
  settingsStatus: "In force: the parent session's own saved settings",
  modelSettings: { differentiateModels: true, subagentsInheritParent: true, models: {} },
  modelKeys: [], modelKey: 'p/m',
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
    navigator: { language: 'en' },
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

function rangeOf(tree: unknown, label: string): Node | undefined {
  return walk(tree)
    .find(node => node.props?.['type'] === 'range' && node.props?.['aria-label'] === label);
}

function checkboxOf(tree: unknown, label: string): Node | undefined {
  return walk(tree)
    .find(node => node.props?.['type'] === 'checkbox' && node.props?.['aria-label'] === label);
}

function buttonOf(tree: unknown, label: string): Node | undefined {
  return walk(tree).find(node => node.type === 'button'
    && Array.isArray(node.children) && node.children.includes(label));
}

async function settle(): Promise<void> {
  for (let at = 0; at < 6; at += 1) await new Promise(resolve => setImmediate(resolve));
}

function seedDock(): readonly unknown[] {
  return [null, true, { left: 8, bottom: 8 }, false, false, null, null, '', null, 0];
}

function openDock(client: ReturnType<typeof loadClient>) {
  const dock = client.registrations
    .find(entry => entry.options['name'] === 'conversation.composer.dock');
  assert.ok(dock, 'the dock registered');
  return dock;
}

test('ISSUE-1434: a subagent shows the parent settings read-only with one note',
  { timeout: 5000 }, async (t) => {
    const calls: string[] = [];
    const client = loadClient({
      seeds: seedDock(),
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`);
        return { ok: true, status: 200, json: async () => PARENT_VIEW };
      },
    });
    t.after(client.restore);
    const dock = openDock(client);
    client.render(dock.component, { sessionId: 's-1' });
    client.runEffects();
    await settle();
    const tree = client.render(dock.component, { sessionId: 's-1' });

    assert.match(textOf(tree), NOTE, 'the one note says why the controls cannot move');
    assert.equal(checkboxOf(tree, 'Auto cremate')?.props?.['disabled'], true,
      'Auto cremate is read-only');
    assert.equal(checkboxOf(tree, STOP_LABEL)?.props?.['disabled'], true,
      'the stop-near switch is read-only');
    for (const label of [T1_LABEL, T2_LABEL, T3_LABEL]) {
      assert.equal(rangeOf(tree, label)?.props?.['disabled'], true, `${label} is read-only`);
    }
    assert.equal(buttonOf(tree, 'Reset')?.props?.['disabled'], true,
      'Reset writes the child file, so it is read-only here');

    (rangeOf(tree, T2_LABEL)?.props?.['onChange'] as (event: unknown) => void)(
      { target: { value: '60' } });
    (checkboxOf(tree, 'Auto cremate')?.props?.['onChange'] as () => void)();
    await settle();
    assert.deepEqual(calls.filter(call => call.startsWith('PUT')), [],
      'no write leaves the read-only panel');
  });

test('ISSUE-1434: a session with its own settings keeps every control writable',
  { timeout: 5000 }, async (t) => {
    const ownView = {
      ...PARENT_VIEW,
      settingsSource: 'session',
      settingsStatus: "In force: this session's own saved settings",
    };
    const calls: string[] = [];
    const client = loadClient({
      seeds: seedDock(),
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`);
        return { ok: true, status: 200, json: async () => ownView };
      },
    });
    t.after(client.restore);
    const dock = openDock(client);
    client.render(dock.component, { sessionId: 's-1' });
    client.runEffects();
    await settle();
    const tree = client.render(dock.component, { sessionId: 's-1' });

    assert.doesNotMatch(textOf(tree), NOTE, 'no inherited note on an own session');
    assert.notEqual(checkboxOf(tree, 'Auto cremate')?.props?.['disabled'], true,
      'Auto cremate stays writable');
    assert.notEqual(rangeOf(tree, T2_LABEL)?.props?.['disabled'], true,
      'the T2 bar stays writable');
    assert.notEqual(buttonOf(tree, 'Reset')?.props?.['disabled'], true,
      'Reset stays writable');

    (rangeOf(tree, T2_LABEL)?.props?.['onChange'] as (event: unknown) => void)(
      { target: { value: '60' } });
    client.fireWindow(150);
    await settle();
    await settle();
    const writes = calls.filter(call => call.startsWith('PUT'));
    assert.equal(writes.length, 1, 'the drag still writes on an own session');
    assert.match(writes[0] ?? '', /t2PostPassRatio/u, 'the body carries the moved share');
  });

const ABOVE_VIEW = {
  ...PARENT_VIEW,
  settingsSource: 'session' as const,
  settingsStatus: "In force: this session's own saved settings",
  windowTokens: 200_000,
  t1BarTokens: 300_000,
  trigger: {
    rearmAt: 140_000, rearmCapped: true, stoodDown: false, windowKnown: true,
  },
};

test('ISSUE-1399: a bar above the window keeps the note but draws no fire',
  { timeout: 5000 }, async (t) => {
    const client = loadClient({
      seeds: seedDock(),
      fetch: async () => ({ ok: true, status: 200, json: async () => ABOVE_VIEW }),
    });
    t.after(client.restore);
    const dock = openDock(client);
    client.render(dock.component, { sessionId: 's-1' });
    client.runEffects();
    await settle();
    const refused = client.render(dock.component, { sessionId: 's-1' });
    assert.match(textOf(refused), /T1 bar is above the context window/u,
      'the refusal note stays');
    assert.equal(walk(refused).some(node => node.props?.['key'] === 'next-fire'), false,
      'no next-fire line is drawn');

    const inside = { ...ABOVE_VIEW, t1BarTokens: 100_000 };
    let view = inside;
    const second = loadClient({
      seeds: seedDock(),
      fetch: async () => ({ ok: true, status: 200, json: async () => view }),
    });
    t.after(second.restore);
    const dock2 = openDock(second);
    second.render(dock2.component, { sessionId: 's-1' });
    second.runEffects();
    await settle();
    const allowed = second.render(dock2.component, { sessionId: 's-1' });
    assert.equal(walk(allowed).some(node => node.props?.['key'] === 'next-fire'), true,
      'a bar inside the window still draws the fire');
    view = inside;
  });

runSuite('test/inherited-settings-client.test.ts');
