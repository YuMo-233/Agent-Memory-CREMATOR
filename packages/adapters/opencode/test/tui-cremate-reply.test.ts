
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import type { CaseContext } from '../../../../test/support/cases.mjs';

interface Toast {
  message: string;
  variant?: string;
}

interface Command {
  title: string;
  run: () => Promise<void>;
}

interface TuiPlugin {
  setup(context: unknown): () => void;
}

const tui = createRequire(import.meta.url)('../ui/tui.js').default as TuiPlugin;

const EVENTS = {
  started: 'rpc.cremator-opencode.started',
  ended: 'rpc.cremator-opencode.ended',
} as const;

const SESSION_ID = 'ses_1';
const LOST_REPLY = 'Transport: Timed out waiting for the server to respond.';

interface Harness {
  toasts: Toast[];
  reply(call: () => Promise<unknown>): void;
  emit(type: string, data: Record<string, unknown>): void;
  command(): Command;
}

function harness(t: CaseContext): Harness {
  const store = { bySession: {} as Record<string, unknown> };
  const handlers = new Map<string, Array<(event: unknown) => void>>();
  const toasts: Toast[] = [];
  let reply: () => Promise<unknown> = () => Promise.resolve({});
  let layer: (() => { commands: Command[] }) | undefined;

  const context = {
    storage: {
      memory: () => {
        const setStore = (mutate: (draft: typeof store) => void): void => { mutate(store); };
        return [store, setStore] as const;
      },
    },
    data: {
      on: (type: string, handler: (event: unknown) => void) => {
        const list = handlers.get(type) ?? [];
        list.push(handler);
        handlers.set(type, list);
        return () => {};
      },
      session: {
        get: () => undefined,
        message: { list: () => [] },
      },
      location: { model: { list: () => undefined } },
    },
    ui: {
      model: { current: () => undefined },
      router: { current: () => ({ type: 'session', sessionID: SESSION_ID }) },
      toast: { show: (toast: Toast) => { toasts.push(toast); } },
    },
    client: { rpc: { call: () => reply() } },
    keymap: {
      layer: (factory: () => { commands: Command[] }) => {
        layer = factory;
        return () => {};
      },
    },
  };

  t.after(tui.setup(context));

  return {
    toasts,
    reply(call) { reply = call; },
    emit(type, data) {
      for (const handler of handlers.get(type) ?? []) handler({ data });
    },
    command() {
      const factory = layer;
      assert.ok(factory, 'the plugin registers one keymap layer');
      const command = factory().commands[0];
      assert.ok(command, 'the layer holds the /cremate command');
      return command;
    },
  };
}

test('ISSUE-1460: a /cremate reply lost after a started event reports no failure', async (t) => {
  const h = harness(t);
  let reject!: (error: Error) => void;
  h.reply(() => new Promise<unknown>((_resolve, rejectCall) => { reject = rejectCall; }));
  const pending = h.command().run();
  h.emit(EVENTS.started, { sessionID: SESSION_ID, trigger: 'manual' });
  reject(new Error(LOST_REPLY));
  await pending;

  const failures = h.toasts.filter((toast) => toast.variant === 'error');
  assert.deepEqual(failures, [], 'the rejected call adds no failure toast');
  assert.equal(h.command().title, 'Cremating memory trash…',
    'the rejected call leaves the pass state to the events');

  h.emit(EVENTS.ended, { sessionID: SESSION_ID, fired: true, rows: 2 });
  const outcomes = h.toasts.filter((toast) => !toast.message.startsWith('Cremating memory trash'));
  assert.equal(outcomes.length, 1, 'the ended event is the single outcome toast');
  assert.match(outcomes[0]?.message ?? '', /^Cremation asked 2 row\(s\)/u);
});

test('ISSUE-1460: a /cremate reply lost without a started event reports the failure', async (t) => {
  const h = harness(t);
  h.reply(() => Promise.reject(new Error(LOST_REPLY)));
  await h.command().run();

  const failures = h.toasts.filter((toast) => toast.variant === 'error');
  assert.equal(failures.length, 1, 'the cold call shows one failure toast');
  assert.equal(failures[0]?.message, `Cremation failed: ${LOST_REPLY}`);
});

test('ISSUE-1460: a started event from an earlier press does not hide a later failure', async (t) => {
  const h = harness(t);
  let reject!: (error: Error) => void;
  h.reply(() => new Promise<unknown>((_resolve, rejectCall) => { reject = rejectCall; }));
  const pending = h.command().run();
  h.emit(EVENTS.started, { sessionID: SESSION_ID, trigger: 'manual' });
  reject(new Error(LOST_REPLY));
  await pending;
  h.emit(EVENTS.ended, { sessionID: SESSION_ID, fired: true, rows: 2 });

  h.reply(() => Promise.reject(new Error(LOST_REPLY)));
  await h.command().run();

  const failures = h.toasts.filter((toast) => toast.variant === 'error');
  assert.equal(failures.length, 1, 'the new press without a started event keeps its failure toast');
});

runSuite('packages/adapters/opencode/test/tui-cremate-reply.test.ts');
