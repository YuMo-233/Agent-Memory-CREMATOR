
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runSuite, test } from '../../../../test/support/cases.mjs';

const status = createRequire(import.meta.url)('../ui/status.cjs');
const plugin = createRequire(import.meta.url)('../ui/gui-experimental.cjs').default as {
  setup(ctx: unknown): () => void;
};

interface Pill {
  show(input: { session: unknown }): { label: string } | undefined;
}

class StandInNode {
  tag = '';
  constructor(tag: string) { this.tag = tag; }
  readonly children: StandInNode[] = [];
  appendChild(child: StandInNode): StandInNode { this.children.push(child); return child; }
  readonly style = { cssText: '' };
  hidden = false;
  setAttribute(...rest: unknown[]): void { void rest; }
  addEventListener(...rest: unknown[]): void { void rest; }
  get textContent(): string { return this.children.map((child) => child.textContent).join(''); }
  set textContent(value: string) { this.children.length = 0; void value; }
}

function history() {
  return [
    { id: 'asst_1', type: 'assistant', tokens: { input: 400, output: 100 } },
    { id: 'user_1', type: 'user' },
    { id: 'fold_1', type: 'compaction', status: 'completed' },
    { id: 'asst_2', type: 'assistant', tokens: { input: 60 } },
  ];
}

function desktopFill(t: { after(fn: () => void): void }, messages: unknown[]): string {
  const pills: Pill[] = [];
  const ctx = {
    storage: { memory: () => [{ byKey: {} }, () => {}] },
    locale: { locale: () => 'en-US' },
    add(token: { id: string }, factory: () => unknown) {
      if (token.id === 'composer-pill') pills.push(factory() as Pill);
      return () => {};
    },
  };
  const scope = globalThis as { document?: unknown };
  scope.document = { createElement: (tag: string) => new StandInNode(tag) };
  t.after(() => { delete scope.document; });
  t.after(plugin.setup(ctx));
  const info = { model: { providerID: 'p', id: 'm' }, revert: { messageID: 'user_1' } };
  const data = {
    session: { get: () => info, message: { list: () => messages } },
    location: { model: { list: () => [{ providerID: 'p', modelID: 'm', id: 'm', limit: { context: 1000 } }] } },
  };
  const session = { key: 'ses_1', id: 'ses_1', server: { id: 'srv', data } };
  const view = pills[0]?.show({ session });
  return view?.label ?? '';
}

test('ISSUE-1313: the terminal status reader uses the assistant usage the revert kept', () => {
  const fill = status.contextStatus({ messages: history(), limit: 1000, boundary: 'user_1' });
  assert.equal(fill.used, 500, 'the retained assistant row is the reading');
  assert.equal(fill.percent, 50, 'the meter shows half the window');
});

test('ISSUE-1313: the terminal status reader keeps the exclusion a visible compaction covers', () => {
  const fill = status.contextStatus({ messages: history(), limit: 1000, boundary: 'asst_2' });
  assert.equal(fill.used, null, 'the rows the completed compaction covered stay excluded');
});

test('ISSUE-1313: the desktop pill uses the assistant usage the revert kept', (t) => {
  assert.equal(desktopFill(t, history()), '50% ctx', 'the retained reading shows');
});

test('ISSUE-1313: the desktop pill keeps the exclusion a visible compaction covers', (t) => {
  const messages = [history()[0], history()[1], history()[2], history()[3]];
  // boundary before the compaction: the fold is visible and covers the assistant row
  const scoped = globalThis as { document?: unknown };
  const pills: Pill[] = [];
  const ctx = {
    storage: { memory: () => [{ byKey: {} }, () => {}] },
    locale: { locale: () => 'en-US' },
    add(token: { id: string }, factory: () => unknown) {
      if (token.id === 'composer-pill') pills.push(factory() as Pill);
      return () => {};
    },
  };
  scoped.document = { createElement: (tag: string) => new StandInNode(tag) };
  t.after(() => { delete scoped.document; });
  t.after(plugin.setup(ctx));
  const info = { model: { providerID: 'p', id: 'm' }, revert: { messageID: 'asst_2' } };
  const data = {
    session: { get: () => info, message: { list: () => messages } },
    location: { model: { list: () => [{ providerID: 'p', modelID: 'm', id: 'm', limit: { context: 1000 } }] } },
  };
  const session = { key: 'ses_1', id: 'ses_1', server: { id: 'srv', data } };
  const view = pills[0]?.show({ session });
  assert.equal(view?.label, 'CREMATOR', 'the covered rows stay excluded');
});

runSuite('packages/adapters/opencode/test/context-meter.test.ts');