
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import type { CaseContext } from '../../../../test/support/cases.mjs';
import { PER_MODEL_SETTINGS_HINT } from '../src/policy-menu.js';

const plugin = createRequire(import.meta.url)('../ui/gui-experimental.cjs').default as {
  setup(ctx: unknown): () => void;
};

const HOST_FRAME_WIDTH = 320;
const HOST_FRAME_INSET = 4;
const HOST_CONTENT_WIDTH = HOST_FRAME_WIDTH - 2 * HOST_FRAME_INSET;
const ROOT_STYLE = 'display:flex;flex-direction:column;gap:10px;width:100%;'
  + 'min-width:0;max-width:none;box-sizing:border-box;'
  + 'padding:2px;font:inherit;color:inherit;';
const MENU_ATTRIBUTE = 'data-cremator-menu';
const MENU_VALUE = 'session-settings';

class StandInNode {
  readonly tag: string;
  readonly children: StandInNode[] = [];
  readonly attributes: Record<string, string> = {};
  readonly listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  readonly style = { cssText: '' };
  hidden = false;
  disabled = false;
  type = '';
  min = '';
  max = '';
  step = '';
  value = '';
  private text = '';

  constructor(tag: string) {
    this.tag = tag;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  appendChild(child: StandInNode): StandInNode {
    this.children.push(child);
    return child;
  }

  append(...nodes: StandInNode[]): void {
    this.children.push(...nodes);
  }

  addEventListener(type: string, listener: (...args: unknown[]) => void): void {
    const existing = this.listeners[type];
    if (existing === undefined) this.listeners[type] = [listener];
    else existing.push(listener);
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.text = value;
    this.children.length = 0;
  }
}

interface Pill {
  menu(input: { session: unknown; close(): void }): unknown;
}

function openMenu(t: CaseContext, locale: string): StandInNode {
  const pills: Pill[] = [];
  const ctx = {
    storage: { memory: () => [{ byKey: {} }, () => {}] },
    locale: { locale: () => locale },
    add(token: { id: string }, factory: () => unknown) {
      const item = factory();
      if (token.id === 'composer-pill') pills.push(item as Pill);
      return () => {};
    },
  };
  const scope = globalThis as { document?: unknown };
  scope.document = { createElement: (tag: string) => new StandInNode(tag) };
  t.after(() => {
    delete scope.document;
  });
  t.after(plugin.setup(ctx));
  const pill = pills[0];
  assert.ok(pill, 'the plugin registers one composer pill');
  const session = {
    key: 'ses_1',
    id: 'ses_1',
    server: { client: { rpc: { call: () => new Promise(() => {}) } } },
  };
  const root = pill.menu({ session, close() {} });
  assert.ok(root instanceof StandInNode, 'the pill answers a node for the popover');
  return root;
}

function tagsUnder(node: StandInNode, tag: string): StandInNode[] {
  const found: StandInNode[] = [];
  for (const child of node.children) {
    if (child.tag === tag) found.push(child);
    found.push(...tagsUnder(child, tag));
  }
  return found;
}

function nodesUnder(node: StandInNode): StandInNode[] {
  const found: StandInNode[] = [];
  for (const child of node.children) {
    found.push(child, ...nodesUnder(child));
  }
  return found;
}

function rulesOf(sheet: string): [string, string][] {
  return sheet.split('}').filter((part) => part.trim() !== '').map((part) => {
    const brace = part.indexOf('{');
    assert.ok(brace > 0, `a rule opens a brace: ${part}`);
    return [part.slice(0, brace).trim(), part.slice(brace + 1)];
  });
}

function declarationsOf(rule: string): string[] {
  return rule.split(';').filter((part) => part.trim() !== '').map((part) => part.trim());
}

function sheetOf(t: CaseContext, locale: string): { root: StandInNode; sheet: string } {
  const root = openMenu(t, locale);
  const styles = root.children.filter((child) => child.tag === 'style');
  assert.equal(styles.length, 1, 'the root holds one style element');
  const sheet = styles[0]?.textContent ?? '';
  assert.ok(sheet !== '', 'the style element holds rules');
  return { root, sheet };
}

test('ISSUE-1418: the panel fills the host frame and declares no fixed width above it', (t) => {
  const root = openMenu(t, 'en-US');
  assert.equal(root.tag, 'div', 'the popover is one root element');
  assert.equal(root.attributes[MENU_ATTRIBUTE], MENU_VALUE, 'the root names the menu');
  assert.equal(root.style.cssText, ROOT_STYLE, 'the panel fills the host frame and keeps its spacing and padding');

  const declarations = declarationsOf(root.style.cssText);
  assert.deepEqual(declarations.filter((d) => d.startsWith('width:')), ['width:100%'],
    'the menu has one width, and it fills the host frame');
  assert.ok(declarations.includes('min-width:0'),
    'no fixed minimum holds the menu wider than the host frame');
  assert.ok(declarations.includes('max-width:none'),
    'the host frame, not the menu, owns the maximum');
  assert.ok(declarations.includes('box-sizing:border-box'),
    'the menu padding stays inside the frame');
  const minWidth = declarations.find((d) => d.startsWith('min-width:'));
  assert.ok(minWidth, 'the menu states its minimum width');
  const floor = Number(minWidth.slice('min-width:'.length).replace(/px$/u, ''));
  assert.ok(Number.isFinite(floor) && floor <= HOST_CONTENT_WIDTH,
    `the menu's ${minWidth} fits the host's ${HOST_CONTENT_WIDTH}px content box`);
});

test('every button under the root gets the boundary, the padding and the corner radius', (t) => {
  const { root, sheet } = sheetOf(t, 'en-US');
  const buttons = tagsUnder(root, 'button');
  assert.equal(buttons.length, 6, 'the popover holds six buttons');

  const rule = `[${MENU_ATTRIBUTE}='${MENU_VALUE}'] button`;
  assert.equal(root.attributes[MENU_ATTRIBUTE], MENU_VALUE, 'the root carries the attribute the rule names');
  const shape = rulesOf(sheet).find(([selector]) => selector === rule);
  assert.ok(shape, `the sheet holds the rule for every button under the root: ${rule}`);
  const declarations = declarationsOf(shape[1]);
  assert.ok(declarations.some((d) => /^border:1px solid var\(--v2-/.test(d)),
    `the boundary is a theme line: ${declarations.join(' | ')}`);
  assert.ok(declarations.some((d) => /^padding:[1-9]\d*px [1-9]\d*px$/u.test(d)),
    `the text does not sit on the edge: ${declarations.join(' | ')}`);
  assert.ok(declarations.some((d) => /^border-radius:var\(--radius-/.test(d)),
    `the corner is the host's small radius: ${declarations.join(' | ')}`);
  assert.ok(declarations.some((d) => /^background-color:var\(--v2-/.test(d)),
    `the surface is a theme value: ${declarations.join(' | ')}`);
  assert.ok(buttons.every((button) => button.type === 'button'), 'no button submits anything');
});

test('hover, pressed, the keyboard focus ring and disabled are each stated from theme values', (t) => {
  const { sheet } = sheetOf(t, 'en-US');
  const base = `[${MENU_ATTRIBUTE}='${MENU_VALUE}'] button`;
  const rules = rulesOf(sheet);
  const stateOf = (selector: string): string[] => {
    const found = rules.find(([candidate]) => candidate === base + selector);
    assert.ok(found, `the sheet holds the rule for \`${selector}\``);
    return declarationsOf(found[1]);
  };
  assert.ok(stateOf(':hover:not(:disabled)').some((d) =>
    /^background-image:linear-gradient\(var\(--v2-overlay-/.test(d)), 'hover is a theme overlay');
  assert.ok(stateOf(':active:not(:disabled)').some((d) =>
    /^background-image:linear-gradient\(var\(--v2-overlay-/.test(d)), 'pressed is a theme overlay');
  assert.ok(stateOf(':focus-visible').some((d) =>
    /^outline:2px solid var\(--v2-border-/.test(d)), 'the focus ring is a theme line');
  const disabled = stateOf(':disabled');
  assert.ok(disabled.some((d) => /^cursor:not-allowed$/.test(d)), 'a disabled button says so under the pointer');
  assert.ok(disabled.some((d) => /^opacity:0\.\d+$/.test(d)), 'a disabled button is faded');

  assert.doesNotMatch(sheet, /#[0-9a-f]{3,8}|rgba?\(|hsla?\(/u, 'no fixed colour in the sheet');
  const tokens = [...sheet.matchAll(/var\((--[\w-]+)/gu)].flatMap((match) => match[1] ?? []);
  assert.ok(tokens.length >= 8, `the sheet reads theme tokens: ${tokens.join(', ')}`);
  for (const token of tokens) {
    assert.match(token, /^--(v2-|radius-)/u, `\`${token}\` is a token of the app's theme`);
  }
});

test('on open, Reset and the two defaults items wait for the settings read', (t) => {
  const buttons = tagsUnder(openMenu(t, 'en-US'), 'button');
  assert.deepEqual(buttons.map((button) => button.disabled), [false, false, false, true, true, true]);
});

test('ISSUE-1429: the menu names opencode.json for per-model settings and draws no per-model control', (t) => {
  for (const [locale, language] of [['en-US', 'en'], ['zh-CN', 'zh']] as const) {
    const root = openMenu(t, locale);
    const hint = PER_MODEL_SETTINGS_HINT[language];
    assert.match(hint, /opencode\.json/u, 'the tooltip names the JSON file');
    assert.match(hint, /~\/\.config\/opencode\/opencode\.json/u, 'the tooltip names the global file');
    const carriers = nodesUnder(root).filter((node) => node.attributes['title'] === hint);
    assert.equal(carriers.length, 1, `exactly one node carries the ${language} tooltip`);
    assert.match(carriers[0]?.textContent ?? '', /Auto cremate/u,
      'the tooltip sits on the session Auto cremate row');
  }

  const root = openMenu(t, 'en-US');
  assert.equal(tagsUnder(root, 'select').length, 0, 'the menu has no model dropdown');
  for (const input of tagsUnder(root, 'input')) {
    assert.doesNotMatch(input.attributes['aria-label'] ?? '', /model/iu, 'no input is per-model');
  }

  const bundle = readFileSync(new URL('../ui/gui-experimental.cjs', import.meta.url), 'utf8');
  assert.ok(bundle.includes(PER_MODEL_SETTINGS_HINT.en), 'the built bundle carries the English tooltip');
  assert.ok(bundle.includes(PER_MODEL_SETTINGS_HINT.zh), 'the built bundle carries the Chinese tooltip');
  for (const control of ['differentiate settings for different models', 'subagents always inherit',
    'crematorModelSettings', 'modelSettings', 'Model settings', 'model dropdown']) {
    assert.ok(!bundle.includes(control), `the built bundle carries no per-model control: ${control}`);
  }
});

interface Toast {
  title?: string;
  description?: string;
  variant?: string;
}

interface EventFeed {
  push(event: unknown): void;
  subscribe(options: { signal: AbortSignal }): AsyncGenerator<unknown>;
}

function eventFeed(): EventFeed {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let stopped = false;
  const wakeUp = (): void => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  return {
    push(event) {
      queue.push(event);
      wakeUp();
    },
    subscribe({ signal }) {
      signal.addEventListener('abort', () => {
        stopped = true;
        wakeUp();
      }, { once: true });
      return (async function* () {
        while (!stopped) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            continue;
          }
          yield queue.shift();
        }
      })();
    },
  };
}

interface PendingRejection {
  promise: Promise<never>;
  reject(error: unknown): void;
}

function pendingRejection(): PendingRejection {
  let reject!: (error: unknown) => void;
  const promise = new Promise<never>((_resolve, fail) => {
    reject = fail;
  });
  return { promise, reject };
}

interface StubStore {
  byKey: Record<string, Record<string, unknown>>;
}

interface StubClient {
  call(args: { method: string; input?: unknown }): Promise<unknown>;
  events: EventFeed;
}

function openMenuWithClient(t: CaseContext, client: StubClient): {
  root: StandInNode;
  toasts: Toast[];
  store: StubStore;
} {
  const pills: Pill[] = [];
  const toasts: Toast[] = [];
  const store: StubStore = { byKey: {} };
  const setStore = (mutation: (draft: StubStore) => void): void => {
    mutation(store);
  };
  const server = {
    id: 'server_1',
    client: {
      rpc: { call: (args: { method: string; input?: unknown }) => client.call(args) },
      event: { subscribe: (options: { signal: AbortSignal }) => client.events.subscribe(options) },
    },
  };
  const ctx = {
    storage: { memory: () => [store, setStore] as const },
    locale: { locale: () => 'en-US' },
    servers: {
      list: () => [server.id],
      get: (id: string) => (id === server.id ? server : undefined),
    },
    toast: {
      show(toast: Toast): void {
        toasts.push(toast);
      },
    },
    add(token: { id: string }, factory: () => unknown) {
      const item = factory();
      if (token.id === 'composer-pill') pills.push(item as Pill);
      return () => {};
    },
  };
  const scope = globalThis as { document?: unknown };
  scope.document = { createElement: (tag: string) => new StandInNode(tag) };
  t.after(() => {
    delete scope.document;
  });
  t.after(plugin.setup(ctx));
  const pill = pills[0];
  assert.ok(pill, 'the plugin registers one composer pill');
  const session = {
    key: `${server.id}\nses_1`,
    id: 'ses_1',
    server,
  };
  const root = pill.menu({ session, close() {} });
  assert.ok(root instanceof StandInNode, 'the pill answers a node for the popover');
  return { root, toasts, store };
}

function cremateButton(root: StandInNode): StandInNode {
  const button = tagsUnder(root, 'button').find((node) => node.textContent === 'T1 cremate now');
  assert.ok(button, 'the menu holds a manual cremate button');
  return button;
}

function click(node: StandInNode): void {
  const handlers = node.listeners.click;
  assert.ok(handlers !== undefined && handlers.length > 0, 'the button registers a click handler');
  for (const handler of handlers) handler();
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const TIMED_OUT = 'Transport: Timed out waiting for the server to respond';
const COLD_MS = 250;
const COLD_LIMIT = 10;
const STARTED_EVENT = 'rpc.cremator-opencode.started';
const ENDED_EVENT = 'rpc.cremator-opencode.ended';

test('ISSUE-1460: the Cremate now button after started leaves the outcome to the events', async (t) => {
  const events = eventFeed();
  const reply = pendingRejection();
  const { root, toasts, store } = openMenuWithClient(t, {
    call: (args) => (args.method === 'cremate' ? reply.promise : new Promise(() => {})),
    events,
  });
  click(cremateButton(root));
  events.push({ type: STARTED_EVENT, data: { sessionID: 'ses_1', trigger: 'manual' } });
  await settle();
  const started = store.byKey['server_1\nses_1'];
  assert.equal(started?.started, true, 'the started event arrived before the reply was lost');
  reply.reject(new Error(TIMED_OUT));
  await settle();
  assert.equal(toasts.length, 0, 'the lost reply adds no toast after started');
  const waiting = store.byKey['server_1\nses_1'];
  assert.equal(waiting?.running, true, 'the lost reply leaves running to the event');
  assert.equal(waiting?.failed, null, 'the lost reply leaves failed to the event');
  events.push({ type: ENDED_EVENT, data: { sessionID: 'ses_1', fired: true, rows: 94, reason: 'table' } });
  await settle();
  const failures = toasts.filter((toast) => toast.variant === 'error'
    || (toast.description ?? '').includes('Cremation failed'));
  assert.equal(failures.length, 0, 'the lost reply never toasts a failure');
  const successes = toasts.filter((toast) => toast.variant === 'success');
  assert.equal(successes.length, 1, 'the ended event is the one success toast');
  assert.match(successes[0]?.description ?? '', /^Cremation asked 94 row\(s\)/u);
  assert.equal(store.byKey['server_1\nses_1']?.running, false, 'the ended event ends the pass');
});

test('ISSUE-1460: the Cremate now button without started still shows the failure toast', async (t) => {
  const events = eventFeed();
  const reply = pendingRejection();
  const { root, toasts, store } = openMenuWithClient(t, {
    call: (args) => (args.method === 'cremate' ? reply.promise : new Promise(() => {})),
    events,
  });
  click(cremateButton(root));
  reply.reject(new Error(TIMED_OUT));
  await settle();
  const failures = toasts.filter((toast) => toast.variant === 'error');
  assert.equal(failures.length, 1, 'a reply that fails without started still toasts');
  assert.equal(failures[0]?.description, `Cremation failed: ${TIMED_OUT}.`);
  const entry = store.byKey['server_1\nses_1'];
  assert.equal(entry?.running, false, 'the failed reply clears running');
  assert.equal(entry?.failed, TIMED_OUT, 'the failed reply records the reason');
});


test('ISSUE-1452: the Cremate now button retries a cold RPC and runs the pass', async (t) => {
  const events = eventFeed();
  let calls = 0;
  const { root, toasts, store } = openMenuWithClient(t, {
    call: (args) => {
      if (args.method !== 'cremate') return new Promise(() => {});
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error('rpc is unavailable: cremator-opencode.cremate'));
      }
      return Promise.resolve({ output: { fired: true, rows: 3, reason: 'table' } });
    },
    events,
  });
  click(cremateButton(root));
  await new Promise((resolve) => setTimeout(resolve, COLD_MS + 150));
  assert.equal(calls, 2, 'the cold reply is retried once');
  const failures = toasts.filter((toast) => toast.variant === 'error'
    || (toast.description ?? '').includes('Cremation failed'));
  assert.equal(failures.length, 0, 'the retry adds no failure');
  const entry = store.byKey['server_1\nses_1'];
  assert.equal(entry?.running, false, 'the pass ends the running state');
  assert.equal(entry?.fired, true, 'the pass runs without another user action');
  assert.equal(entry?.rows, 3, 'the pass reports its rows');
});

test('ISSUE-1452: a non-cold Cremate error is shown once and is not retried', async (t) => {
  const events = eventFeed();
  let calls = 0;
  const { root, toasts, store } = openMenuWithClient(t, {
    call: (args) => {
      if (args.method !== 'cremate') return new Promise(() => {});
      calls += 1;
      return Promise.reject(new Error('boom'));
    },
    events,
  });
  click(cremateButton(root));
  await settle();
  assert.equal(calls, 1, 'the non-cold reply is final');
  const failures = toasts.filter((toast) => toast.variant === 'error');
  assert.equal(failures.length, 1, 'the failure shows once');
  assert.equal(failures[0]?.description, 'Cremation failed: boom.');
  assert.equal(store.byKey['server_1\nses_1']?.running, false, 'the failure clears running');
});

test('ISSUE-1452: exhausting the cold retries shows one failure and clears running', async (t) => {
  const events = eventFeed();
  let calls = 0;
  const { root, toasts, store } = openMenuWithClient(t, {
    call: (args) => {
      if (args.method !== 'cremate') return new Promise(() => {});
      calls += 1;
      return Promise.reject(new Error('rpc is unavailable: cremator-opencode.cremate'));
    },
    events,
  });
  click(cremateButton(root));
  await new Promise((resolve) => setTimeout(resolve, COLD_MS * COLD_LIMIT + 300));
  assert.equal(calls, COLD_LIMIT, 'the retries stop at the bound');
  const failures = toasts.filter((toast) => toast.variant === 'error');
  assert.equal(failures.length, 1, 'the exhausted retries show one failure');
  assert.match(failures[0]?.description ?? '', /^Cremation failed: rpc is unavailable/u);
  assert.equal(store.byKey['server_1\nses_1']?.running, false, 'the exhaustion clears running');
});

runSuite("packages/adapters/opencode/test/popover-buttons.test.ts");