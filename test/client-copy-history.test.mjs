import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { runSuite, test } from './support/cases.mjs';

function store(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { value = next; for (const fn of [...listeners]) fn(); },
    size: () => listeners.size,
  };
}

const original = { seq: 553, type: 'assistant/message', surfaceOp: 'append', data: {} };
const userCopy = { seq: 575, type: 'user/message', surfaceOp: 'append', data: { source: { crematorCopy: true } } };
const tail = [
  { seq: 557, type: 'turn/start' },
  { seq: 569, type: 'turn/start' },
  { seq: 572, type: 'command/done' },
  { seq: 574, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 30, endSeq: 553 } },
  userCopy,
  ...Array.from({ length: 101 }, (_, i) => ({ ...original, seq: 632 + i, data: { crematorCopy: true } })),
];

function windowOf(events, kind = 'replace') {
  return { entries: events.map(event => ({ type: 'event', event })), change: { kind }, hasMore: true };
}

let client;
async function mount(events = tail, options = {}, pages = [[original]], lifecycle = {}) {
  if (!client) {
    const saved = globalThis.window;
    globalThis.window = { __ModuleLoader__: { load(entry) { client = entry; } } };
    try { await import('../dist/client.js?copy-history'); }
    finally {
      if (saved === undefined) delete globalThis.window;
      else globalThis.window = saved;
    }
  }
  const plugin = client.factory(() => new Proxy({}, { get: () => () => null }));
  const list = store({ byId: {} });
  const session = store({ openState: 'open', hasMore: true, historyLoadStatus: 'idle', ...options });
  const eventSource = store(windowOf(events));
  const snapshot = store({ views: new Map([['chat', { order: ['turn-tail'] }]]) });
  let binding = { sessionId: 's', session, eventSource };
  const retention = store({});
  const delayConversationFacet = lifecycle.delayConversationFacet === true;
  function select(active) {
    const retainedBy = active ? { mainView: 1 } : { recent: 1 };
    retention.set({ retainedBy,
      retainedFacets: active && !delayConversationFacet ? { conversation: 1 } : {} });
    list.set({ byId: { s: { id: 's', retainedBy } } });
  }
  const loads = [];
  session.loadOlder = async () => {
    const before = eventSource.getSnapshot().entries;
    loads.push(before[0].event.seq);
    session.set({ ...session.getSnapshot(), historyLoadStatus: 'loading' });
    const page = await pages.shift();
    const current = eventSource.getSnapshot().entries;
    if (page) eventSource.set(windowOf([...page, ...current.map(row => row.event)], 'prepend'));
    session.set({ ...session.getSnapshot(), historyLoadStatus: 'idle' });
  };
  let hide;
  const cleanups = [];
  select(true);
  plugin.apply({
    sessions: { list, binding: () => binding, retainInfo: () => retention },
    uiConversation: {
      binding: () => ({ snapshot }),
      events: { register(def) { hide = def; cleanups.push(() => { hide = undefined; }); } },
    },
    effect(start) { cleanups.push(start()); },
  });
  const visible = () => eventSource.getSnapshot().entries.map(row => row.event)
    .filter(e => e.surfaceOp === 'append' && !hide?.match(e)).map(e => e.seq);
  return { loads, pages, select, visible, eventSource, session, snapshot,
    retainConversation() {
      retention.set({ ...retention.getSnapshot(), retainedFacets: { conversation: 1 } });
    },
    replaceBinding() { binding = { ...binding }; },
    disable() {
      for (const stop of cleanups.reverse()) stop();
      for (const source of [list, retention, eventSource, session, snapshot]) assert.equal(source.size(), 0);
    } };
}

test('the opening page and repeated buffered returns show originals without a click', async () => {
  const chat = await mount(tail, { openState: 'loading' });
  assert.deepEqual(chat.visible(), []);
  chat.session.set({ ...chat.session.getSnapshot(), openState: 'open' });
  await settle();
  assert.deepEqual(chat.visible(), [553]);
  for (let i = 0; i < 2; i++) {
    chat.select(false);
    chat.eventSource.set(windowOf(tail));
    chat.pages.push([original]);
    await settle();
    assert.deepEqual(chat.visible(), []);
    chat.select(true);
    await settle();
    assert.deepEqual(chat.visible(), [553]);
  }
  assert.deepEqual(chat.loads, [557, 557, 557]);
  chat.disable();
  assert.equal(chat.visible().length, 103);
});

test('a chat recovers when its conversation facet arrives after binding activation', async () => {
  const chat = await mount(tail, {}, [[original]], { delayConversationFacet: true });
  await settle();
  assert.deepEqual(chat.loads, []);
  chat.retainConversation();
  await settle();
  assert.deepEqual(chat.loads, [557]);
  assert.deepEqual(chat.visible(), [553]);
  chat.disable();
});

test('only copies justify loading and each page must advance', async () => {
  const chat = await mount(tail, {}, [[{ ...userCopy, seq: 554 }], [original]]);
  await settle();
  assert.deepEqual(chat.loads, [557, 554]);
  assert.deepEqual(chat.visible(), [553]);
  chat.disable();
  const stalled = await mount(tail, {}, [[], [original]]);
  await settle();
  assert.deepEqual(stalled.loads, [557]);
  stalled.disable();
  for (const [rows, state] of [
    [[original, ...tail]], [tail.slice(0, 4)], [tail, { hasMore: false }],
    [tail, { historyLoadStatus: 'pendingConsumption' }], [tail, { historyLoadStatus: 'error' }],
  ]) {
    const other = await mount(rows, state);
    await settle();
    assert.deepEqual(other.loads, []);
    other.disable();
  }
});

test('recovery stops when the chat changes, a live original arrives or the plugin unloads', async () => {
  for (const stop of ['fold', 'leave', 'replace', 'reply', 'disable']) {
    const chat = await mount(tail, { openState: 'loading' });
    const page = Promise.withResolvers();
    chat.pages.unshift(page.promise);
    if (stop === 'fold') chat.snapshot.set({ ...chat.snapshot.getSnapshot(), inheritedHistoryFolded: true });
    chat.session.set({ ...chat.session.getSnapshot(), openState: 'open' });
    await settle();
    if (stop === 'leave') chat.select(false);
    if (stop === 'replace') chat.replaceBinding();
    if (stop === 'reply') chat.eventSource.set(windowOf([...tail, { ...original, seq: 733 }], 'append'));
    if (stop === 'disable') chat.disable();
    page.resolve([{ ...userCopy, seq: 554 }]);
    await settle();
    assert.deepEqual(chat.loads, stop === 'fold' ? [] : [557]);
    if (stop !== 'disable') chat.disable();
  }
});

runSuite('client copy history');
