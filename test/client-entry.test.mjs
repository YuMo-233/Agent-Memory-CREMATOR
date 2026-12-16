import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuite, test } from './support/cases.mjs';

function hookHarness() {
  const states = [];
  const refs = [];
  const effects = [];
  const calls = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;
  const React = {
    createElement(type, props) {
      return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) };
    },
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = initial;
      const setter = (value) => {
        const next = typeof value === 'function' ? value(states[index]) : value;
        calls.push({ index, value: next });
        states[index] = next;
      };
      return [states[index], setter];
    },
    useEffect(fn, deps) {
      const index = effectIndex++;
      const previous = effects[index];
      const changed = !previous || !deps || !previous.deps
        || deps.length !== previous.deps.length
        || deps.some((value, at) => value !== previous.deps[at]);
      if (changed && previous && typeof previous.cleanup === 'function') previous.cleanup();
      if (changed) effects[index] = { deps: deps ? Array.from(deps) : null, cleanup: fn() };
    },
    useRef() {
      const index = refIndex++;
      if (!(index in refs)) refs[index] = { current: null };
      return refs[index];
    },
  };
  return {
    React,
    states,
    calls,
    seed(index, value) { states[index] = value; },
    render(component, sessionId) {
      stateIndex = 0;
      refIndex = 0;
      effectIndex = 0;
      return component({ sessionId });
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function policyPayload(overrides = {}) {
  return {
    windowTokens: 400000,
    tiered: true,
    policy: {},
    trigger: { hostPointTokens: 320000, rearmAt: null },
    rearmAt: null,
    effective: {
      enabled: true,
      t1TriggerRatio: 0.25,
      t2PostPassRatio: 0.45,
      tierLineRatio: 0.7,
      t3MaxPercent: 70,
      t3Tokens: 280000,
    },
    ...overrides,
  };
}

function okJson(payload) {
  return { ok: true, json: async () => payload };
}

function panelView(overrides = {}) {
  return {
    windowTokens: 400000,
    tiered: true,
    enabled: true,
    t1: 25,
    t2: 45,
    t3: 70,
    t3Max: 70,
    stored: { auto: false, t1: false, t2: false, t3: false, stopNear: false },
    storedPercent: { t1: null, t2: null, t3: null },
    stopNear: true,
    foldArmed: false,
    foldAt: null,
    foldAtCompaction: false,
    ...overrides,
  };
}

function panelDraft(overrides = {}) {
  return { enabled: true, t1: 25, t2: 45, t3: 70, stopNear: true, ...overrides };
}

async function loadCounterPlugin(query, React, extra) {
  const loaded = [];
  globalThis.window.__ModuleLoader__ = { load(entry) { loaded.push(entry); } };
  await import('../dist/client.js' + query);
  const plugin = loaded[0].factory((id) => {
    if (id === 'react') return React;
    throw new Error('not provided: ' + id);
  });
  const registered = [];
  plugin.apply({
    slots: {
      inject(name, activate) { activate(); },
      register(options, component) { registered.push(component); return () => {}; },
    },
    ...(extra || {}),
  });
  return registered[0];
}

function treeTexts(tree) {
  const texts = [];
  (function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    walk(node.children);
  })(tree);
  return texts;
}

function treeTitles(tree) {
  const titles = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node === 'string') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props && typeof node.props.title === 'string') titles.push(node.props.title);
    walk(node.children);
  })(tree);
  return titles;
}

function dockStrings(tree) {
  const strings = treeTexts(tree);
  (function walk(node) {
    if (node === null || node === undefined || typeof node === 'string') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props) {
      if (typeof node.props.title === 'string') strings.push(node.props.title);
      if (typeof node.props['aria-label'] === 'string') strings.push(node.props['aria-label']);
    }
    walk(node.children);
  })(tree);
  return strings;
}

function dockButton(tree) {
  let found = null;
  (function walk(node) {
    if (!node || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string') return;
    if (node.type === 'button' && node.props && node.props['aria-haspopup'] === 'dialog') {
      found = node;
      return;
    }
    walk(node.children);
  })(tree);
  return found;
}

function findLabel(tree, name) {
  let found = null;
  (function walk(node) {
    if (!node || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string') return;
    if (node.type === 'label' && treeTexts(node).includes(name)) { found = node; return; }
    walk(node.children);
  })(tree);
  return found;
}


function findNode(tree, predicate) {
  let found = null;
  (function walk(node) {
    if (!node || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string') return;
    if (predicate(node)) { found = node; return; }
    walk(node.children);
  })(tree);
  return found;
}

function findRange(tree, name) {
  let found = null;
  (function walk(node) {
    if (!node || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string') return;
    if (node.type === 'input' && node.props['aria-label'] === name) { found = node; return; }
    walk(node.children);
  })(tree);
  return found;
}

function rangeProps(tree, name) {
  const range = findRange(tree, name);
  return { min: range.props.min, max: range.props.max, value: range.props.value };
}

function findButton(tree, text) {
  let found = null;
  (function walk(node) {
    if (!node || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string') return;
    if (node.type === 'button' && node.children.includes(text)) { found = node; return; }
    walk(node.children);
  })(tree);
  return found;
}

function manualNote(tree) {
  const found = findNode(tree, (node) => node.props && node.props.role === 'status'
    && node.children.length === 1 && typeof node.children[0] === 'string'
    && node.children[0].includes('cremate now'));
  return found === null ? null : found.children[0];
}

function runLatestTimer(timers) {
  for (let index = timers.length - 1; index >= 0; index -= 1) {
    if (timers[index]) { timers[index](); return; }
  }
  throw new Error('no scheduled timer');
}


test('the built client entry imports without a dsh runtime', async () => {
  const saved = globalThis.window;
  try {
    delete globalThis.window;
    const module = await import('../dist/client.js?no-runtime=1');
    assert.equal(typeof module, 'object');
  } finally {
    if (saved !== undefined) globalThis.window = saved;
  }
});

test('the built client entry registers one dock counter through the module loader', async () => {
  const loaded = [];
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { loaded.push(entry); },
    },
  };
  try {
    await import('../dist/client.js?loader=1');
    assert.equal(loaded.length, 1, 'the artifact registers exactly one module');
    assert.equal(loaded[0].id, 'cremator-dsh');

    const React = {
      createElement: () => ({}),
      useState: value => [value, () => {}],
      useEffect: () => {},
      useRef: () => ({ current: null }),
    };
    const registered = [];
    const ctx = {
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) {
          registered.push({ options, component });
          return () => {};
        },
      },
    };
    const plugin = loaded[0].factory(id => {
      if (id === 'react') return React;
      throw new Error('not provided: ' + id);
    });
    assert.deepEqual(plugin.inject, ['slots', 'remote.commands', 'uiConversation', 'sessions']);
    plugin.apply(ctx);
    const docks = registered.filter(row => row.options.name === 'conversation.composer.dock');
    assert.equal(docks.length, 1);
    assert.equal(docks[0].options.order, 2);
    assert.equal(docks[0].component.name, 'CrematedCounter');
    assert.ok(registered.some(row => row.options.name === 'plugins.row.config'));
  } finally {
    delete globalThis.window;
  }
});

test('the built client keeps the policy menu inside a classic ES5 script', () => {
  const source = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8');
  assert.equal(/=>|\bconst\b|\blet\b/mu.test(source), false, 'ES5 syntax only');
  assert.equal(/^\s*(?:import|export)\s/mu.test(source), false, 'no module syntax');
  assert.doesNotThrow(() => new Function(source), 'the artifact parses as a classic script');
});

test('ISSUE-1302: a press reaches the host through the road it holds now', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const routeCalls = [];
  let cremateRoute = () => Promise.resolve(okJson({ ok: true }));
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target === '/cremator/cremate') {
      routeCalls.push({ url: target, init });
      return cremateRoute(target, init);
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  const DEAD = {
    execute() {
      return Promise.resolve({ ok: false, error: { code: 'gateway/internal',
        message: 'client api: Remote method commands/execute is no longer mounted' } });
    },
  };
  const render = async (query, ctx) => {
    const hooks = hookHarness();
    const component = await loadCounterPlugin(query, hooks.React, ctx);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    return { hooks, component };
  };
  const press = async (case_, label) => {
    findButton(case_.hooks.render(case_.component, 'session-1'), label).props.onClick();
    await flush();
    return manualNote(case_.hooks.render(case_.component, 'session-1'));
  };
  try {
    const sentByNamespace = [];
    const live = await render('?manual-namespace-answered=1', {
      remote: { commands: {
        execute(id, line) {
          sentByNamespace.push([id, line]);
          return Promise.resolve({ ok: true,
            value: { commandId: 'cmd-1', result: { kind: 'success', text: 'Cremation finished.' } } });
        },
      } },
    });
    assert.equal(await press(live, 'T1 cremate now'),
      'T1 cremate now: started. Its answer is a turn of its own.');
    assert.deepEqual(sentByNamespace, [['session-1', '/cremate']],
      'the press reaches the host as the same command a person can type');

    assert.equal(await press(live, 'T2 cremate now'),
      'T2 cremate now: started. Its answer is a turn of its own.');
    assert.deepEqual(sentByNamespace[1], ['session-1', '/cremate-t2']);

    const sent = [];
    const seamed = await render('?manual-session-road=1', {
      remote: { commands: DEAD },
      get(name) {
        if (name === 'connection') return { generation: { getSnapshot: () => 'generation-1' } };
        if (name === 'sessions') {
          return { binding: (id) => (id === 'session-1' ? { session: {
            command(line) { sent.push(line); return Promise.resolve({ ok: true, value: { matched: true } }); },
          } } : undefined) };
        }
        return undefined;
      },
    });
    assert.equal(await press(seamed, 'T1 cremate now'),
      'T1 cremate now: started. Its answer is a turn of its own.');
    assert.deepEqual(sent, ['/cremate'],
      'the press runs the command through the session seam, not the dead namespace');

    const linkless = await render('?manual-no-link=1', {
      remote: { commands: DEAD },
      get(name) {
        if (name === 'connection') return { generation: { getSnapshot: () => undefined } };
        if (name === 'sessions') {
          return { binding: () => ({ session: {
            command() { throw new Error('a page with no link must not send'); },
          } }) };
        }
        return undefined;
      },
    });
    assert.equal(await press(linkless, 'T2 cremate now'),
      'T2 cremate now: this page lost its link to dsh. Reload the page and press again.');

    const fallback = await render('?manual-namespace-road=1', {
      remote: { commands: { execute: () => Promise.resolve({ ok: true, value: undefined }) } },
      get(name) {
        if (name === 'connection') return { generation: { getSnapshot: () => 'generation-1' } };
        return undefined;
      },
    });
    assert.equal(await press(fallback, 'T1 cremate now'),
      'T1 cremate now: the command did not run in this chat.');

    const busy = await render('?manual-busy-card=1', {
      remote: { commands: { execute: () => Promise.resolve({ ok: true, value: {
        commandId: 'cmd-busy',
        result: { kind: 'error',
          text: 'A cremation is already running in this chat; it reports when it finishes.' },
      } }) } },
    });
    assert.equal(await press(busy, 'T2 cremate now'),
      'T2 cremate now: A cremation is already running in this chat;'
        + ' it reports when it finishes.');

    const retried = [];
    const staleSeam = await render('?manual-stale-seam=1', {
      remote: { commands: { execute: (id, line) => {
        retried.push(line);
        return Promise.resolve({ ok: true, value: { matched: true } });
      } } },
      get(name) {
        if (name === 'connection') return { generation: { getSnapshot: () => 'generation-2' } };
        if (name === 'sessions') {
          return { binding: () => ({ session: {
            command() { return Promise.reject(new Error('the generation before the restart')); },
          } }) };
        }
        return undefined;
      },
    });
    assert.equal(await press(staleSeam, 'T2 cremate now'),
      'T2 cremate now: started. Its answer is a turn of its own.');
    assert.deepEqual(retried, ['/cremate-t2'],
      'the dead seam sent nothing; the namespace road carried the press');

    const deadBoth = await render('?manual-dead-both=1', {
      remote: { commands: { execute: () => Promise.reject(new Error('no host')) } },
      get(name) {
        if (name === 'connection') return { generation: { getSnapshot: () => 'generation-2' } };
        if (name === 'sessions') {
          return { binding: () => ({ session: {
            command() { throw new Error('no host either'); },
          } }) };
        }
        return undefined;
      },
    });
    cremateRoute = () => Promise.reject(new Error('no route'));
    assert.equal(await press(deadBoth, 'T2 cremate now'),
      'T2 cremate now: this page could not reach dsh. Reload the page and press again.');

    const busySeams = { seam: [], namespace: [] };
    cremateRoute = () => Promise.resolve(okJson({ ok: true, queued: true }));
    routeCalls.length = 0;
    const busied = await render('?manual-busy-route=1', {
      remote: { commands: { execute: (id, line) => {
        busySeams.namespace.push(line);
        return Promise.resolve({ ok: false,
          error: { code: 'session/agent-busy', message: 'a turn is open' } });
      } } },
      get(name) {
        if (name === 'connection') return { generation: { getSnapshot: () => 'generation-2' } };
        if (name === 'sessions') {
          return { binding: (id) => (id === 'session-1' ? { session: {
            command(line) {
              busySeams.seam.push(line);
              return Promise.resolve({ ok: false,
                error: { code: 'session/agent-busy', message: 'a turn is open' } });
            },
          } } : undefined) };
        }
        return undefined;
      },
    });
    assert.equal(await press(busied, 'T2 cremate now'),
      'T2 cremate now: started. Its answer is a turn of its own.');
    assert.equal(await press(busied, 'T1 cremate now'),
      'T1 cremate now: started. Its answer is a turn of its own.');
    assert.deepEqual(busySeams.seam, ['/cremate-t2', '/cremate'],
      'the session seam was tried before the route');
    assert.deepEqual(busySeams.namespace, ['/cremate-t2', '/cremate'],
      'the namespace was tried before the route');
    assert.deepEqual(routeCalls.map(call => JSON.parse(call.init.body)), [
      { sessionId: 'session-1', tier: 't2' },
      { sessionId: 'session-1', tier: 't1' },
    ], 'the route road names the session and the rung');

    const switched = await render('?manual-session-switch=1', {
      remote: { commands: {
        execute: () => Promise.resolve({ ok: true, value: { matched: true } }),
      } },
    });
    assert.equal(await press(switched, 'T1 cremate now'),
      'T1 cremate now: started. Its answer is a turn of its own.');
    assert.equal(manualNote(switched.hooks.render(switched.component, 'session-1')),
      'T1 cremate now: started. Its answer is a turn of its own.');
    switched.hooks.render(switched.component, 'session-2');
    assert.deepEqual(switched.hooks.states[10], { busy: false, note: '' },
      'the session change clears the manual work');
    assert.equal(manualNote(switched.hooks.render(switched.component, 'session-2')), null,
      'the new session shows no note from the old one');

    const inFlight = await render('?manual-in-flight=1', {
      remote: { commands: { execute: () => new Promise(() => {}) } },
    });
    findButton(inFlight.hooks.render(inFlight.component, 'session-1'), 'T1 cremate now')
      .props.onClick();
    await flush();
    assert.equal(await press(inFlight, 'T2 cremate now'),
      'T2 cremate now: a cremation is already running in this chat;'
        + ' it reports when it finishes.');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('the open popover renders the settings controls from the policy view', async () => {
  const loaded = [];
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { loaded.push(entry); },
    },
    setTimeout() { return 0; },
    clearTimeout() {},
  };
  try {
    await import('../dist/client.js?render=1');
    const settings = { windowTokens: 400000, tiered: true, enabled: true,
      t1: 25, t2: 45, t3: 70, t3Max: 70 };
    let uses = 0;
    const React = {
      createElement(type, props) {
        return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) };
      },
      useState(value) {
        const index = uses;
        uses += 1;
        if (index === 1) return [true, () => {}];
        if (index === 2) return [{ left: 10, bottom: 10 }, () => {}];
        if (index === 5 || index === 6) return [settings, () => {}];
        return [value, () => {}];
      },
      useEffect() {},
      useRef() { return { current: null }; },
    };
    const registered = [];
    const plugin = loaded[0].factory(id => {
      if (id === 'react') return React;
      throw new Error('not provided: ' + id);
    });
    plugin.apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { registered.push({ options, component }); return () => {}; },
      },
    });
    const tree = registered[0].component({ sessionId: 'session-1' });
    const texts = [];
    const inputs = [];
    function walk(node) {
      if (node === null || node === undefined) return;
      if (typeof node === 'string') { texts.push(node); return; }
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.type === 'input') inputs.push(node);
      if (node.type === 'svg') {
        assert.equal(node.props.width, '16');
        assert.equal(node.props.height, '16');
      }
      walk(node.children);
    }
    walk(tree);
    for (const label of [
      'Freed',
      'Session settings',
      'Auto cremate',
      'T1 auto cremate every new >',
      "T2 queue a fold at the compaction point if post T1 total >",
      "T3 compact if post T2 total >",
      'Reset',
    ]) {
      assert.ok(texts.includes(label), label);
    }
    assert.ok(texts.includes('25% (100k)'));
    const ranges = inputs.filter(input => input.props.type === 'range');
    assert.deepEqual(ranges.map(range => [range.props.min, range.props.max]),
      [['10', '99'], ['10', '99'], ['10', '99']],
      'T1, T2 and T3 keep the independent 10..99 scale');
    assert.ok(inputs.some(input => input.props.type === 'checkbox'
      && input.props.checked === true));
  } finally {
    delete globalThis.window;
  }
});

test('ISSUE-1412: the settings popover is 396 pixels wide, 1.5 times the old 264', async () => {
  const loaded = [];
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { loaded.push(entry); },
    },
    setTimeout() { return 0; },
    clearTimeout() {},
  };
  try {
    await import('../dist/client.js?width=1');
    let uses = 0;
    const React = {
      createElement(type, props) {
        return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) };
      },
      useState(value) {
        const index = uses;
        uses += 1;
        if (index === 1) return [true, () => {}];
        if (index === 2) return [{ left: 10, bottom: 10 }, () => {}];
        return [value, () => {}];
      },
      useEffect() {},
      useRef() { return { current: null }; },
    };
    const registered = [];
    const plugin = loaded[0].factory(id => {
      if (id === 'react') return React;
      throw new Error('not provided: ' + id);
    });
    plugin.apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { registered.push({ options, component }); return () => {}; },
      },
    });
    const tree = registered[0].component({ sessionId: 'session-1' });
    const dialogs = [];
    (function walk(node) {
      if (node === null || node === undefined) return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (typeof node === 'object' && node.props) {
        if (node.props.role === 'dialog') dialogs.push(node);
        walk(node.children);
      }
    })(tree);
    assert.equal(dialogs.length, 1, 'the tree holds one popover dialog');
    assert.equal(dialogs[0].props.style.width, '396px',
      'the popover is 396px, 1.5x the old 264px');
  } finally {
    delete globalThis.window;
  }
});

test('the dock shows the red T2/T3 warnings above 40 and clears them at 40', async () => {
  const T2_WARNING = 'Setting T2 bar too high means T1 will do more work near the harness\' native compaction point, good for maximizing context window but bad for cost savings.';
  const T3_WARNING = 'T3 will still try to hijack compaction, which happens earlier than the set point. Manual compaction will not be hijacked.';
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.resolve(okJson(policyPayload()));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?warn-above-40=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    const hot = panelView({ t2: 41, t3: 41 });
    hooks.seed(5, hot);
    hooks.seed(6, { enabled: true, t1: 25, t2: 41, t3: 41, stopNear: true });
    const tree = hooks.render(component, 'session-1');
    const texts = treeTexts(tree);
    assert.ok(texts.includes(T2_WARNING), 'the T2 warning renders above 40');
    assert.ok(texts.includes(T3_WARNING), 'the T3 warning renders above 40');
    let warningColor = null;
    (function walk(node) {
      if (node === null || node === undefined || typeof node === 'string') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.props && node.props.style && node.props.style.color
        && (node.children.includes(T2_WARNING) || node.children.includes(T3_WARNING))) {
        warningColor = node.props.style.color;
        assert.equal(node.props.role, 'note', 'the warning carries the note role');
      }
      walk(node.children);
    })(tree);
    assert.match(warningColor, /var\(--dsw-alias-label-error/u,
      'the warning uses the host error label color');

    const calm = panelView({ t2: 40, t3: 40 });
    hooks.seed(5, calm);
    hooks.seed(6, { enabled: true, t1: 25, t2: 40, t3: 40, stopNear: true });
    const calmTree = hooks.render(component, 'session-1');
    assert.equal(treeTexts(calmTree).includes(T2_WARNING), false,
      'the T2 warning is gone at 40');
    assert.equal(treeTexts(calmTree).includes(T3_WARNING), false,
      'the T3 warning is gone at 40');

    const t2Input = findRange(calmTree, 'T2 queue a fold at the compaction point if post T1 total >');
    t2Input.props.onChange({ target: { value: '41' } });
    const movedTree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(movedTree).includes(T2_WARNING),
      'moving T2 above 40 turns the warning on');
    assert.equal(rangeProps(movedTree, 'T2 queue a fold at the compaction point if post T1 total >').value, '41');
    assert.ok(treeTitles(movedTree).some((title) =>
      title.includes('T2 queue a fold at the compaction point if post T1 total > 41% (164,001 tokens)')),
    'the T2 tooltip keeps the exact count after a drag, not the short 164k label');
    findRange(movedTree, 'T2 queue a fold at the compaction point if post T1 total >').props.onChange({ target: { value: '40' } });
    const backTree = hooks.render(component, 'session-1');
    assert.equal(treeTexts(backTree).includes(T2_WARNING), false,
      'moving T2 back to 40 turns the warning off');
    findRange(backTree, 'T2 queue a fold at the compaction point if post T1 total >').props.onChange({ target: { value: '5' } });
    const floorTree = hooks.render(component, 'session-1');
    assert.equal(rangeProps(floorTree, 'T2 queue a fold at the compaction point if post T1 total >').value, '10',
      'a drag below 10 is shown and held at 10');
    assert.ok(treeTitles(floorTree).some((title) =>
      title.includes('T2 queue a fold at the compaction point if post T1 total > 10% (40,001 tokens)')),
    'the floored T2 tooltip names its exact 10% soft line');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('Reset cancels a debounced slider save so it cannot overwrite the reset', async () => {
  const loaded = [];
  const timers = [];
  const puts = [];
  const savedClearTimeout = globalThis.clearTimeout;
  const savedFetch = globalThis.fetch;
  globalThis.window = {
    __ModuleLoader__: { load(entry) { loaded.push(entry); } },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init?.method === 'PUT') puts.push(JSON.parse(init.body));
    return Promise.resolve({
      ok: true,
      json: async () => ({ windowTokens: 400000, tiered: true,
        effective: { enabled: true, t1TriggerRatio: 0.3, t2PostPassRatio: 0.45,
          tierLineRatio: 0.7 } }),
    });
  };
  try {
    await import('../dist/client.js?reset=1');
    const policy = { windowTokens: 400000, tiered: true, enabled: true, t1: 25, t2: 45, t3: 70 };
    let uses = 0;
    const React = {
      createElement(type, props) {
        return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) };
      },
      useState(value) {
        const index = uses;
        uses += 1;
        if (index === 1) return [true, () => {}];
        if (index === 2) return [{ left: 10, bottom: 10 }, () => {}];
        if (index === 5) return [policy, () => {}];
        if (index === 6) return [{ enabled: true, t1: 25, t2: 45, t3: 70, stopNear: true }, () => {}];
        return [value, () => {}];
      },
      useEffect() {},
      useRef() { return { current: null }; },
    };
    const registered = [];
    loaded[0].factory(id => {
      if (id === 'react') return React;
      throw new Error('not provided: ' + id);
    }).apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { registered.push({ options, component }); return () => {}; },
      },
    });
    const tree = registered[0].component({ sessionId: 'session-1' });
    const inputs = [];
    const buttons = [];
    function walk(node) {
      if (node === null || node === undefined || typeof node === 'string') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.type === 'input') inputs.push(node);
      if (node.type === 'button') buttons.push(node);
      walk(node.children);
    }
    walk(tree);

    const tier1 = inputs.find(input => input.props.type === 'range'
      && input.props['aria-label'] === 'T1 auto cremate every new >');
    tier1.props.onChange({ target: { value: '60' } });
    assert.equal(timers.filter(Boolean).length, 1, 'the drag scheduled one save');

    const reset = buttons.find(button => button.children.includes('Reset'));
    reset.props.onClick();
    assert.equal(timers.filter(Boolean).length, 0, 'Reset cancelled the pending save');
    await flush();
    assert.deepEqual(puts, [{ reset: true }], 'nothing overwrites the reset');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('an overlapping poll that the next tick aborts keeps the last byte count', async () => {
  const savedFetch = globalThis.fetch;
  const polls = [];
  const requests = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setInterval(fn) { polls.push(fn); return polls.length; },
    clearInterval() {},
  };
  globalThis.fetch = (url, init) => {
    const request = deferred();
    if (init && init.signal) {
      init.signal.addEventListener('abort', () => request.reject(new Error('aborted')));
    }
    requests.push(request);
    return request.promise;
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?aborted-poll=1', hooks.React);
    hooks.render(component, 'session-1');
    assert.equal(requests.length, 1, 'the first poll was sent');
    requests[0].resolve(okJson({ netBytes: 1234, display: '1.2k B' }));
    await flush();
    assert.ok(hooks.calls.some((call) => call.index === 0
      && call.value && call.value.display === '1.2k B'));
    hooks.calls.length = 0;
    polls[0]();
    polls[0]();
    assert.equal(requests.length, 3, 'each tick issued its own poll');
    await flush();
    assert.deepEqual(hooks.calls, [],
      'the aborted poll rejection must not blank the counter');
    requests[2].resolve(okJson({ netBytes: 2048, display: '2k B' }));
    await flush();
    assert.deepEqual(hooks.calls.map((call) => call.value && call.value.display), ['2k B'],
      'the answered poll still updates the counter');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('a refused policy save is visible and restores the last server view', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve({
        ok: false,
        json: async () => ({ error: 'no durable storage root is configured for a session policy' }),
      });
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-save=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();
    hooks.calls.length = 0;
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    assert.equal(timers.filter(Boolean).length, 1, 'the drag scheduled one save');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6 }], 'the drag sent the moved ratio');
    const errorCall = hooks.calls.find((call) => call.index === 7);
    assert.ok(errorCall, 'the refusal set the visible error');
    assert.match(errorCall.value, /^Not saved: no durable storage root/);
    const draftCalls = hooks.calls.filter((call) => call.index === 6);
    assert.ok(draftCalls.length > 0, 'the refusal restored the draft');
    assert.deepEqual(draftCalls[draftCalls.length - 1].value, panelDraft(),
      'the draft is back at the last server view');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('the open popover shows a save refusal', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.resolve(okJson(policyPayload()));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?save-error-view=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    hooks.seed(7, 'Not saved: no durable storage root is configured');
    const tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(tree).includes('Not saved: no durable storage root is configured'),
      'the popover names the refusal');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('the menu marks the ratios stored for this session', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.resolve(okJson(policyPayload()));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?stored-marker=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ stored: { auto: false, t1: true, t2: false, t3: false } }));
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'a stored T1 is marked');
    assert.equal(treeTexts(findLabel(tree, "T2 queue a fold at the compaction point if post T1 total >")).some(text => text.includes('stored')), false,
      'a config T2 is not marked stored');
    assert.equal(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).some(text => text.includes('stored')), false,
      'a default T3 is not marked stored');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('one slider drag writes only the moved ratio and marks it stored', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({
        policy: { t1TriggerRatio: 0.6 },
        effective: {
          enabled: true, t1TriggerRatio: 0.6, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
        },
      })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?one-field=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();
    hooks.calls.length = 0;
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6 }],
      'the untouched T2/T3 ratios were not stored');
    const policyCall = hooks.calls.find((call) => call.index === 5 && call.value);
    assert.ok(policyCall, 'the save answer applied a view');
    assert.equal(policyCall.value.stored.t1, true, 'T1 is marked stored');
    assert.equal(policyCall.value.stored.t2, false, 'T2 is not marked stored');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1198: a tiered T1 drag above the T3 line stores its exact ratio', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        policy: { t1TriggerRatio: 0.67 },
        effective: {
          enabled: true, t1TriggerRatio: 0.67, t1Tokens: 134000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.67232,
          t3MaxPercent: 67, t3Tokens: 134464,
        },
      })));
    }
    return Promise.resolve(okJson(policyPayload({
      windowTokens: 200000,
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45,
        tierLineRatio: 0.67232, t3MaxPercent: 67, t3Tokens: 134464,
      },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?above-line=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ windowTokens: 200000, t3: 67, t3Max: 67 }));
    hooks.seed(6, panelDraft({ t3: 67 }));
    const tree = hooks.render(component, 'session-1');
    await flush();
    hooks.calls.length = 0;
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '80' } });
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.equal(draftCall.value.t1, 80, 'the T1 drag keeps its own 80%, independent of T3');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.8 }],
      'the stored policy holds the dragged ratio; no tier line rewrites it');
    const viewCall = hooks.calls.filter((call) => call.index === 5 && call.value).at(-1);
    assert.equal(viewCall.value.t1, 67, 'the stub server answer is shown unchanged');
    assert.equal(viewCall.value.t3, 67, 'T3 keeps its own independent 67%');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-998: a drag keeps the stable 10..99 track scale', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const payload200k = policyPayload({
    windowTokens: 200000,
    effective: {
      enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45,
      tierLineRatio: 0.67232, t3MaxPercent: 67, t3Tokens: 134464,
    },
  });
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
    }
    return Promise.resolve(okJson(payload200k));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?stable-slider-scale=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ windowTokens: 200000, t3: 67, t3Max: 67 }));
    hooks.seed(6, panelDraft({ t3: 67 }));
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(
      ['T1 auto cremate every new >', "T2 queue a fold at the compaction point if post T1 total >", "T3 compact if post T2 total >"].map((name) => {
        const range = findRange(tree, name);
        return [range.props.min, range.props.max];
      }),
      [['10', '99'], ['10', '99'], ['10', '99']],
      'all three tiers keep the independent 10..99 scale');
    assert.equal(findRange(tree, "T3 compact if post T2 total >").props.value, '67',
      'the T3 thumb sits at its stored 67%');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('67% (134k)'),
      'the T3 label names the effective line and its token count');

    hooks.calls.length = 0;
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '95' } });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '95',
      'a T1 drag above the T3 line keeps its own 95%');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.95 }],
      'the tiered drag stores its exact 0.95; T3 does not rewrite it');

    hooks.seed(5, panelView({ tiered: false }));
    hooks.seed(6, panelDraft());
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '95' } });
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts[1], { t1TriggerRatio: 0.95 },
      'single-tier mode still stores the full range');

    hooks.seed(5, panelView({ windowTokens: null }));
    hooks.seed(6, panelDraft());
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '95' } });
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts[2], { t1TriggerRatio: 0.95 },
      'a missing window leaves no tier line to derive');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-998: T1 and T2 drags each move and save only their own control', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(policyPayload({
        policy: body,
        effective: {
          enabled: true,
          t1TriggerRatio: body.t1TriggerRatio ?? 0.25,
          t2PostPassRatio: body.t2PostPassRatio ?? 0.45,
          tierLineRatio: body.tierLineRatio ?? 0.7,
        },
      })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?independent-sliders=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();
    hooks.calls.length = 0;
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    let draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.deepEqual(draftCall.value, { enabled: true, t1: 60, t2: 45, t3: 70, stopNear: true },
      'the T1 drag leaves T2 and T3 where they were');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6 }], 'only the moved ratio is saved');

    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '20' } });
    draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.deepEqual(draftCall.value, { enabled: true, t1: 60, t2: 20, t3: 70, stopNear: true },
      'the T2 drag leaves T1 and T3 where they were');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6 }, { t2PostPassRatio: 0.2 }],
      'each drag saved only its own ratio');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-998: single-tier mode saves the dragged T1 on its own 10..99 track', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({ tiered: false })));
    }
    return Promise.resolve(okJson(policyPayload({ tiered: false })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?single-tier-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ tiered: false }));
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '80' } });
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.8 }],
      'single-tier mode has no tier line to derive');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1033: a slider dragged back to the stored value still writes', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?drag-back=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first write is in flight');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '25' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the second write waits for the first answer');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the drag back is written after the answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.25 },
      'the server is returned to the value the panel shows');
    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1168: a tier line dragged below T1 leaves T1 untouched in display and save', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const loaded = policyPayload({
    windowTokens: 200000,
    policy: { t1TriggerRatio: 0.6, tierLineRatio: 0.6 },
    trigger: { hostPointTokens: 134464, rearmAt: null },
    effective: {
      enabled: true, t1TriggerRatio: 0.6, t1Tokens: 120000,
      t2PostPassRatio: 0.45, tierLineRatio: 0.6, t3MaxPercent: 67, t3Tokens: 120000,
    },
  });
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        policy: { t1TriggerRatio: 0.6, tierLineRatio: 0.3 },
        trigger: { hostPointTokens: 134464, rearmAt: null },
        effective: {
          enabled: true, t1TriggerRatio: 0.6, t1Tokens: 120000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.3, t3MaxPercent: 67, t3Tokens: 60000,
        },
      })));
    }
    return Promise.resolve(okJson(loaded));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?line-below-t1=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '60' },
      'the loaded T1 is the stored 60 on the stable 10..99 scale');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '60' },
      'the loaded tier line is 60');
    hooks.calls.length = 0;
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '30' } });
    tree = hooks.render(component, 'session-1');
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.deepEqual(draftCall.value, { enabled: true, t1: 60, t2: 45, t3: 30, stopNear: true },
      'the tier line drag changes only the T3 draft field');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ tierLineRatio: 0.3 }],
      'the tier line drag stores only the tier line, never T1');
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '60' },
      'the answered lower line leaves the stored T1 on screen');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (120k)'),
      'the T1 label names the stored 60% bar');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '30' },
      'the T3 control holds the dragged line');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1168: a stored T1 survives a lower tier line in the save answer', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const puts = [];
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const loaded = policyPayload({
    windowTokens: 200000,
    policy: { t1TriggerRatio: 0.6, tierLineRatio: 0.6 },
    trigger: { hostPointTokens: 134464, rearmAt: null },
    effective: {
      enabled: true, t1TriggerRatio: 0.6, t1Tokens: 120000,
      t2PostPassRatio: 0.45, tierLineRatio: 0.6, t3MaxPercent: 67, t3Tokens: 120000,
    },
  });
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        policy: { t1TriggerRatio: 0.6, tierLineRatio: 0.3 },
        trigger: { hostPointTokens: 134464, rearmAt: null },
        effective: {
          enabled: false, t1TriggerRatio: 0.6, t1Tokens: 120000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.3, t3MaxPercent: 67, t3Tokens: 60000,
        },
      })));
    }
    return Promise.resolve(okJson(loaded));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?stored-t1-survives=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    hooks.calls.length = 0;
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.deepEqual(puts, [{ enabled: false }],
      'the toggle write carries no tier-1 ratio');
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '60' },
      'the answer keeps the stored 60% T1, not the effective 30%');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (120k)'),
      'the stored T1 label re-derives 120k from the shown percent, not the effective 60k');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '30' },
      'the answered tier line is 30');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1168: a config-only T1 keeps its bar when the tier line drops', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const loaded = policyPayload({
    windowTokens: 200000,
    t1BarTokens: 100000,
    trigger: { hostPointTokens: 134464, rearmAt: null },
    effective: {
      enabled: true, t1TriggerRatio: 0.5, t1Tokens: 100000,
      t2PostPassRatio: 0.45, tierLineRatio: 0.67232, t3MaxPercent: 67, t3Tokens: 134464,
    },
  });
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        policy: { tierLineRatio: 0.4 },
        t1BarTokens: 100000,
        trigger: { hostPointTokens: 134464, rearmAt: null },
        effective: {
          enabled: true, t1TriggerRatio: 0.4, t1Tokens: 80000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.4, t3MaxPercent: 67, t3Tokens: 80000,
        },
      })));
    }
    return Promise.resolve(okJson(loaded));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?config-only-t1=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '50' },
      'the config-only tier-1 bar is the 50% of the 200k window');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('50% (100k)'),
      'the T1 label names the exact 100,000 bar');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '67' },
      'the loaded tier line is 67');
    hooks.calls.length = 0;
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '40' } });
    tree = hooks.render(component, 'session-1');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ tierLineRatio: 0.4 }],
      'the T3 drag stores only the tier line');
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '50' },
      'the answered lower line leaves the displayed T1 at its own 50%');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('50% (100k)'),
      'and the label keeps the exact 100,000 bar, not the route 80,000 line');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '40' },
      'the T3 control holds the dragged line');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1467: an earlier dsh point can trigger T1 before the growth target', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  try {
    for (const [source, point, reserve] of [
      ['host', 78464, 256000],
      ['documented-defaults', 78464, undefined],
      ['host', 246464, 88000],
    ]) {
      globalThis.fetch = (url) => Promise.resolve(okJson(
        String(url).startsWith('/cremator/cremated')
          ? { netBytes: 0, display: '0 B' }
          : policyPayload({ t1BarTokens: 100000, trigger: {
            hostPointSource: source, hostPointTokens: point, reservedCompletionTokens: reserve,
            rearmAt: 100000,
          } })));
      const hooks = hookHarness();
      const component = await loadCounterPlugin('?earlier-dsh=' + source + point, hooks.React);
      hooks.seed(1, true);
      hooks.seed(2, { left: 10, bottom: 10 });
      hooks.render(component, 'session-1');
      await flush();
      const text = treeTexts(hooks.render(component, 'session-1')).join(' ');
      if (point === 246464) {
        assert.ok(text.includes('Next T1 fire: 100,000 tokens'));
        assert.ok(!text.includes('dsh can trigger T1'));
      } else {
        assert.ok(text.includes('dsh can trigger T1 at 78,464 tokens'), 'show the earlier dsh point');
        assert.ok(text.includes('T1 growth target') && text.includes('100,000 tokens'));
        assert.ok(!text.includes('Next T1 fire'));
        assert.equal(text.includes('estimated'), source !== 'host');
        assert.equal(text.includes('256,000 tokens for replies'), reserve === 256000);
      }
    }
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0104: the next-fire line names the route target and the stop-line cap', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const grouped = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const answers = [
    { window: 200000, baseline: 40000, bar: 100000, host: 134464, target: 140000 },
    { window: 655360, baseline: 400000, bar: 100000, host: 458752, target: 458752 },
  ];
  try {
    for (const [index, answer] of answers.entries()) {
      globalThis.fetch = (url) => Promise.resolve(okJson(
        String(url).startsWith('/cremator/cremated')
          ? { netBytes: 0, display: '0 B' }
          : policyPayload({
            windowTokens: answer.window,
            policy: { t1TriggerRatio: answer.bar / answer.window },
            trigger: {
              rebuildBaseline: true, baselineTokens: answer.baseline,
              thresholdTokens: answer.bar,
              hostPointTokens: answer.host, rearmAt: answer.target, rearmCapped: true,
            },
            rearmAt: answer.target,
            effective: {
              enabled: true, t1TriggerRatio: answer.bar / answer.window,
              t1Tokens: answer.bar,
              t2PostPassRatio: 0.45, tierLineRatio: 0.67232, t3MaxPercent: 67,
              t3Tokens: Math.ceil(answer.window * 0.67232),
            },
          })));
      const hooks = hookHarness();
      const component = await loadCounterPlugin('?next-fire-stop=' + index, hooks.React);
      hooks.seed(1, true);
      hooks.seed(2, { left: 10, bottom: 10 });
      hooks.render(component, 'session-1');
      await flush();
      const tree = hooks.render(component, 'session-1');
      assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >'))
        .includes(Math.round(answer.bar / answer.window * 100) + '% ('
          + Math.round(answer.bar / 1000) + 'k)'),
      'window ' + answer.window + ': the T1 bar stays the stored bar');
      const texts = treeTexts(tree);
      const label = answer.host < answer.target ? 'T1 growth target · ' : 'Next T1 fire: ';
      assert.ok(texts.some((text) => text.includes(label + grouped(answer.target)
        + ' tokens') && text.includes('stop line')),
      'window ' + answer.window + ': the next-fire line is the route target with its reason');
      const fireTitles = treeTitles(tree).filter((title) => title.startsWith('Tier 1 target:'));
      assert.equal(fireTitles.length, 1,
        'one next-fire tooltip carries the target, not a second one on the slider');
      assert.ok(fireTitles[0].includes('Tier 1 target: ' + grouped(answer.target) + ' tokens')
        && fireTitles[0].includes('capped at the 70% stop line'),
      'the tooltip names the target and the cap');
      assert.equal(fireTitles[0].includes('host point')
        || fireTitles[0].includes('native compaction point'), false,
      'the cap is the stop line; the host point no longer caps the target (ADR-0126)');
      assert.equal(treeTexts(findLabel(tree, 'T1 auto cremate every new >'))
        .some((text) => text.includes(grouped(answer.target))), false,
      'the T1 bar label itself is not re-labeled with the target');
    }
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0104: a null target shows no next-fire line', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({
        windowTokens: 200000,
        policy: { t1TriggerRatio: 0.5 },
        trigger: { hostPointTokens: 134464, rearmAt: null },
        rearmAt: null,
        effective: {
          enabled: true, t1TriggerRatio: 0.5, t1Tokens: 100000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.67232, t3MaxPercent: 67, t3Tokens: 134464,
        },
      })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?next-fire-none=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('50% (100k)'),
      'the T1 bar still renders without a target');
    assert.equal(treeTexts(tree).some((text) => text.includes('Next T1 fire')), false,
      'no target means no next-fire line');
    assert.equal(treeTitles(tree).some((title) => title.startsWith('Tier 1 target:')), false,
      'no target means no next-fire tooltip');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0104: a host-compacted baseline shows the next fire with no rebuild mark', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({
        windowTokens: 400000,
        policy: { t1TriggerRatio: 0.25 },
        trigger: {
          rebuildBaseline: false, baselineTokens: 40000, thresholdTokens: 100000,
          hostPointTokens: 320000, rearmAt: 140000, rearmCapped: false,
        },
        rearmAt: 140000,
        effective: {
          enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: 280000,
        },
      })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?next-fire-unmarked=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const texts = treeTexts(tree);
    assert.ok(texts.some((text) => text.includes('Next T1 fire: 140,000 tokens')),
      'the line follows the numeric target although the rebuild mark is false');
    assert.equal(texts.some((text) => text.includes('host point')), false,
      'an uncapped target names no cap reason');
    assert.ok(treeTitles(tree).some((title) => title.includes('Tier 1 target: 140,000 tokens')
      && title.includes('; stored baseline 40,000 tokens')),
    'the tooltip names the stored baseline behind the target');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0104: the 200k cap target is 134,464, never baseline plus bar', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({
        windowTokens: 200000,
        policy: { t1TriggerRatio: 0.5 },
        trigger: {
          rebuildBaseline: true, baselineTokens: 40000, thresholdTokens: 100000,
          hostPointTokens: 134464, rearmAt: 134464, rearmCapped: true,
        },
        rearmAt: 134464,
        effective: {
          enabled: true, t1TriggerRatio: 0.5, t1Tokens: 100000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.67232, t3MaxPercent: 67, t3Tokens: 134464,
        },
      })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?next-fire-cap=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const shown = treeTexts(tree).concat(treeTitles(tree));
    assert.ok(treeTexts(tree).some((text) => text.includes('Next T1 fire: 134,464 tokens')),
      'the next-fire line shows the capped target, not the host cap tooltip alone');
    assert.equal(shown.some((text) => text.includes('140,000')), false,
      'the client never recomputes baseline plus bar');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1034: the T1 label states the server count, not the rounded percent', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.resolve(okJson({
    windowTokens: 300000,
    tiered: true,
    policy: { pruneThresholdTokens: 100000 },
    effective: {
      enabled: true, t1TriggerRatio: 100000 / 300000, t1Tokens: 100000,
      t2PostPassRatio: 0.45, t2Tokens: 135001, tierLineRatio: 0.7, t3Tokens: 210000,
    },
  }));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?exact-label=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ windowTokens: 300000 }));
    hooks.seed(6, panelDraft());
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(tree).includes('33% (100k)'),
      'the label names the bar the trigger fires at');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '70' },
      'a payload without t3MaxPercent falls back to the whole 10..99 domain (ADR-0106)');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1043: a save answer refreshes the draft from the server value', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const clampedView = {
    windowTokens: 400000,
    tiered: true,
    policy: { tierLineRatio: 0.5 },
    effective: {
      enabled: true, t1TriggerRatio: 0.5, t1Tokens: 200000,
      t2PostPassRatio: 0.45, t2Tokens: 180001, tierLineRatio: 0.5, t3Tokens: 200000,
    },
  };
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson({
        windowTokens: 400000,
        tiered: true,
        policy: { t1TriggerRatio: 0.6, tierLineRatio: 0.6 },
        effective: {
          enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
          t2PostPassRatio: 0.45, t2Tokens: 180001, tierLineRatio: 0.6, t3Tokens: 240000,
        },
      }));
    }
    return Promise.resolve(okJson(clampedView));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?clamped-draft=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    let tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('50% (200k)'),
      'the loaded view shows the server effective 50% tier 1');
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ tierLineRatio: 0.6 }], 'only the tier line was written');
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the answered save moves the tier 1 label to the answered 60%');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1043: a save answer leaves a drag that is still waiting', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?pending-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first write is in flight');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '50',
      'the answer does not clobber the drag that is still waiting');
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the waiting drag is written after the answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.5 },
      'the drag value, not the answer, is stored');
    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1033: a drag that ends on the stored value writes nothing', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') puts.push(JSON.parse(init.body));
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?drag-away-back=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();
    const tier1 = findRange(tree, 'T1 auto cremate every new >');
    tier1.props.onChange({ target: { value: '60' } });
    tier1.props.onChange({ target: { value: '25' } });
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [], 'a returned-to stored value is not written');
    const draftCalls = hooks.calls.filter((call) => call.index === 6);
    assert.equal(draftCalls[draftCalls.length - 1].value.t1, 25, 'the draft is back at 25');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1044: an unread count is not reported as no removals', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.reject(new Error('the host is down'));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?unknown-count=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const titles = [];
    (function walk(node) {
      if (node === null || node === undefined || typeof node === 'string') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.props && typeof node.props.title === 'string') titles.push(node.props.title);
      walk(node.children);
    })(tree);
    assert.ok(titles.some((title) => title.includes('No CREMATOR count available')),
      'the tooltip names the count unavailable');
    assert.equal(titles.some((title) => /bytes freed/.test(title)), false,
      'an unread count is stated neither as zero nor as a net figure');
    assert.ok(treeTexts(tree).includes('-'), 'the value stays unknown');
    assert.ok(treeTexts(tree).includes('Freed'), 'the label is Freed in the unknown state');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1044: a zero count keeps its exact byte text', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?zero-count=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const titles = [];
    (function walk(node) {
      if (node === null || node === undefined || typeof node === 'string') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.props && typeof node.props.title === 'string') titles.push(node.props.title);
      walk(node.children);
    })(tree);
    const texts = treeTexts(tree);
    assert.ok(texts.includes('Freed'), 'the row label is Freed');
    assert.ok(texts.includes('0 B'), 'a known zero keeps its display');
    assert.ok(titles.includes("0 bytes freed from this session's context"),
      'a read zero is stated exactly');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('a second write waits for the first answer', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?ordered-writes=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first write is in flight');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '70' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the second write waits for the first answer');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the second write is sent after the answer');
    assert.deepEqual(puts.map((put) => put.body),
      [{ t1TriggerRatio: 0.6 }, { t1TriggerRatio: 0.7 }]);
    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-967: a double toggle during an in-flight save sends both writes in order', async () => {
  const savedFetch = globalThis.fetch;
  const puts = [];
  const stored = { enabled: true };
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      const request = deferred();
      puts.push({ body, request });
      if (typeof body.enabled === 'boolean') stored.enabled = body.enabled;
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?double-toggle=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the first toggle is in flight');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the second toggle waits for the first answer');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the second toggle was not dropped');
    assert.deepEqual(puts.map((put) => put.body), [{ enabled: false }, { enabled: true }],
      'both writes were sent in the toggle order');
    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: true },
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(stored.enabled, true, 'the stored value ends as the second toggle');
    const policyCalls = hooks.calls.filter((call) => call.index === 5 && call.value);
    assert.equal(policyCalls[policyCalls.length - 1].value.enabled, true,
      'the panel shows the stored second value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('Reset is sent only after the write already in flight answers', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?ordered-reset=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'Reset waits for the write in flight');
    puts[0].request.resolve(okJson(policyPayload()));
    await flush();
    assert.equal(puts.length, 2, 'Reset is sent after the answer');
    assert.deepEqual(puts[1].body, { reset: true }, 'Reset is the last write');
    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

async function landedSaveThenRefusedReset(hooks, component, timers, puts) {
  hooks.seed(1, true);
  hooks.seed(2, { left: 10, bottom: 10 });
  hooks.seed(5, panelView());
  hooks.seed(6, panelDraft());
  let tree = hooks.render(component, 'session-1');
  await flush();
  findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
  runLatestTimer(timers);
  await flush();
  assert.equal(puts.length, 1, 'the slider write is in flight');
  findButton(tree, 'Reset').props.onClick();
  await flush();
  assert.equal(puts.length, 1, 'Reset waits for the write in flight');
  puts[0].request.resolve(okJson(policyPayload({
    policy: { t1TriggerRatio: 0.6 },
    effective: {
      enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
      t2PostPassRatio: 0.45, tierLineRatio: 0.7,
    },
  })));
  await flush();
  assert.equal(puts.length, 2, 'Reset is sent after the landed answer');
  assert.deepEqual(puts[1].body, { reset: true }, 'the queued write is the reset');
  puts[1].request.resolve({
    ok: false,
    json: async () => ({ error: 'no durable storage root is configured for a session policy' }),
  });
  await flush();
  return hooks.render(component, 'session-1');
}

test('ISSUE-1075: a refused queued reset restores the save that landed', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?landed-then-refused=1', hooks.React);
    const tree = await landedSaveThenRefusedReset(hooks, component, timers, puts);
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('60% (240k)'),
      'the landed save, not the pre-save view, is restored');
    assert.ok(treeTexts(label).some(text => text.includes('stored')),
      'the restored view carries the landed stored marker');
    const errorCall = hooks.calls.filter((call) => call.index === 7 && call.value).at(-1);
    assert.match(errorCall.value, /^Not saved: no durable storage root/);
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.deepEqual(draftCall.value, { enabled: true, t1: 60, t2: 45, t3: 70, stopNear: true },
      'the restored draft carries the landed value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1075: returning the slider to the restored value writes nothing', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?landed-skip=1', hooks.React);
    const tree = await landedSaveThenRefusedReset(hooks, component, timers, puts);
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '30' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2,
      'the panel shows the landed value, which the server already holds');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1078: a failed reload keeps the view a closed-popover save confirmed', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?failed-reload=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the loaded view is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first drag is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '70' } });
    assert.equal(timers.length, 2, 'the second drag waits in the debounce');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    const landed = hooks.calls.filter((call) => call.index === 5 && call.value).at(-1);
    assert.equal(landed.value.t1, 60, 'the landed save confirmed 60 while closed');

    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve({ ok: false, json: async () => ({ error: 'no' }) });
    await flush();

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the waiting drag was written');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.7 });
    puts[1].request.resolve({
      ok: false,
      json: async () => ({ error: 'no durable storage root is configured for a session policy' }),
    });
    await flush();

    tree = hooks.render(component, 'session-1');
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('60% (240k)'),
      'the refusal restores the landed save, not the drag view');
    assert.ok(treeTexts(label).some(text => text.includes('stored')),
      'the restored view carries the landed stored marker');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '30' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the panel shows the value the server already holds');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1078: a late reload answer does not clobber the newer confirmed save', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?late-reload=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen load is held');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    loads[1].resolve(okJson(policyPayload()));
    await flush();

    tree = hooks.render(component, 'session-1');
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('60% (240k)'),
      'the stale snapshot does not replace the newer confirmed view');
    assert.ok(treeTexts(label).some(text => text.includes('stored')),
      'the confirmed view keeps its stored marker');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1086: a same-session close keeps a queued slider drag back', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?close-drag-back=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the loaded view is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '25' } });
    assert.equal(timers.length, 2, 'the drag back waits in the debounce');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the second write waits for the first answer');

    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the drag back is written after the answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.25 },
      'the server is returned to the value the panel shows');
    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    loads[1].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the panel shows the dragged-back value after the writes settle');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1086: the drag back writes without the close (control)', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?open-drag-back=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first write is in flight');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '25' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the second write waits for the first answer');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the drag back is written after the answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.25 });
    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the panel shows the dragged-back value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('a session change cancels a debounced save that was never written', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload()));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?session-timer=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const first = hooks.render(component, 'session-1');
    await flush();
    findRange(first, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    assert.equal(timers.filter(Boolean).length, 1, 'the drag scheduled one save');
    hooks.render(component, 'session-2');
    assert.equal(timers.filter(Boolean).length, 0,
      'the session change cancelled the pending save');
    await flush();
    assert.equal(puts.length, 0, 'the cancelled save never reached the host');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('a save answer that arrives after the session changed is ignored', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?session-response=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const first = hooks.render(component, 'session-1');
    await flush();
    findRange(first, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first session write is in flight');
    hooks.render(component, 'session-2');
    await flush();
    hooks.calls.length = 0;
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.9 },
      effective: {
        enabled: true, t1TriggerRatio: 0.9, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.deepEqual(hooks.calls, [],
      'no state from the first session is applied to the second');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1089: a queued reset does not let a stale slider value skip a drag', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?queued-reset-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset waits behind the write in flight');

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag waits behind the reset');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the reset is sent after the drag answer');
    assert.deepEqual(puts[1].body, { reset: true });

    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    assert.equal(puts.length, 3,
      'the drag back to 60 is written after the reset answers');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 },
      'the drag value, not the reset default, is stored');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the panel ends at the value the user dragged');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1089: an in-flight reset makes the slider skip baseline unknown', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?inflight-reset-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset waits behind the write in flight');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the reset is sent after the drag answer');
    assert.deepEqual(puts[1].body, { reset: true });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the drag waits behind the reset in flight');

    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    assert.equal(puts.length, 3,
      'the drag back to 60 is written after the reset answers');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the panel ends at the value the user dragged');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1089: a refused slider write behind a newer switch write does not skip a later drag', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the slider write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    assert.equal(puts.length, 1, 'the switch write waits behind the slider write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the switch write is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the drag waits behind the switch write');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 3,
      'the drag back to the refused value is written after the newer answer');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the panel shows the value the user dragged');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1089: a drag back to the in-flight value is still skipped (control)', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?inflight-drag-back=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1,
      'the in-flight write is the value the server will hold, so the drag is skipped');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 1, 'no duplicate write follows the answer');
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the panel shows the in-flight value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1090: a reset answer does not overwrite a drag begun after the click', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reset-then-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset is in flight');
    assert.deepEqual(puts[0].body, { reset: true });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    assert.equal(findRange(hooks.render(component, 'session-1'), 'T1 auto cremate every new >').props.value, '60',
      'the drag is on screen before the reset answers');

    puts[0].request.resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the reset answer does not overwrite the drag that is still waiting');

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the drag is written after the reset answers');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 },
      'the drag value, not the reset default, is stored');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row shows the drag value after its own answer');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1090: a reset answer adopts the view with no waiting drag (control)', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reset-no-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60 }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    await flush();
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the loaded view is shown');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset is in flight');
    puts[0].request.resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the reset answer adopts the returned default view');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the row shows the reset default');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1091: a refused overtaken toggle does not skip a later toggle', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-toggle=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle write is in flight');
    assert.deepEqual(puts[0].body, { enabled: false });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the slider write waits behind the toggle');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the queued slider write is sent after the refusal');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });

    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, true,
      'the server value is on screen before the second toggle');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 2, 'the second toggle waits behind the slider write');

    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the newer slider answer does not snap the switch back');
    assert.equal(puts.length, 3, 'the second toggle is written');
    assert.deepEqual(puts[2].body, { enabled: false });
    puts[2].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch ends off');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1091: a refused newest toggle restores the confirmed switch value', async () => {
  const savedFetch = globalThis.fetch;
  const puts = [];
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-toggle-newest=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle write is in flight');
    assert.deepEqual(puts[0].body, { enabled: false });

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, true,
      'the confirmed switch value is restored');
    assert.ok(treeTexts(tree).includes('Not saved: the policy write was refused'),
      'the refusal is named');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 2, 'the next toggle is written');
    assert.deepEqual(puts[1].body, { enabled: false });
    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the retried toggle ends off');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1092: a refusal does not clobber a drag still inside the debounce', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-waiting-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first drag is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '50',
      'the refusal leaves the waiting drag on screen');
    const errorCall = hooks.calls.filter((call) => call.index === 7 && call.value).at(-1);
    assert.match(errorCall.value, /^Not saved: the policy write was refused/,
      'the refusal still names itself');

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the waiting drag is written');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.5 });
    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.5 },
      effective: {
        enabled: true, t1TriggerRatio: 0.5, t1Tokens: 200000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('50% (200k)'),
      'the row ends at the drag value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1096: a T1 drag and a T2 drag in one window send both fields', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(policyPayload({
        policy: body,
        effective: {
          enabled: true,
          t1TriggerRatio: body.t1TriggerRatio ?? 0.25,
          t2PostPassRatio: body.t2PostPassRatio ?? 0.45,
          tierLineRatio: body.tierLineRatio ?? 0.7,
        },
      })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?two-sliders=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '20' } });
    assert.equal(timers.filter(Boolean).length, 1,
      'both drags still share the one debounce timer');

    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6, t2PostPassRatio: 0.2 }],
      'the window\'s one write carries both moved fields');

    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the T1 drag stays after the answer');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '20',
      'the T2 drag stays after the answer');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1096: a T2 drag and a T3 drag in one window send both fields', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(policyPayload({
        policy: body,
        effective: {
          enabled: true,
          t1TriggerRatio: body.t1TriggerRatio ?? 0.25,
          t2PostPassRatio: body.t2PostPassRatio ?? 0.45,
          tierLineRatio: body.tierLineRatio ?? 0.7,
        },
      })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?t2-then-t3=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '20' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '65' } });
    assert.equal(timers.filter(Boolean).length, 1,
      'both drags still share the one debounce timer');

    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t2PostPassRatio: 0.2, tierLineRatio: 0.65 }],
      'the window\'s one write carries both moved fields');

    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '20',
      'the T2 drag stays after the answer');
    assert.equal(findRange(tree, "T3 compact if post T2 total >").props.value, '65',
      'the T3 drag stays after the answer');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1096: two drags on one slider in one window send one write (control)', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(policyPayload({
        policy: body,
        effective: {
          enabled: true,
          t1TriggerRatio: body.t1TriggerRatio ?? 0.25,
          t2PostPassRatio: body.t2PostPassRatio ?? 0.45,
          tierLineRatio: body.tierLineRatio ?? 0.7,
        },
      })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?one-slider-twice=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '40' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    assert.equal(timers.filter(Boolean).length, 1,
      'the second drag replaced the one timer');

    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6 }],
      'one write carries the final value of the one moved field');

    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the final drag value stays after the answer');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1102: a skipped drag is written after the write it compared against is refused', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?skipped-refused-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the first drag is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the wiggle is skipped against the in-flight write');
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the draft keeps the dragged value');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 2,
      'the refusal re-sends the skipped field the restored view no longer holds');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the corrective write keeps the dragged value on screen');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the panel and the server agree at the drag value');
    assert.equal(puts.length, 2, 'the corrective write is the last write');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1104: a refused slider write is not re-sent past a queued Reset', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-past-reset=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    const tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'Reset waits behind the write in flight');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the refusal sends the reset and no re-send');
    assert.deepEqual(puts[1].body, { reset: true });

    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    assert.equal(puts.length, 2,
      'the refused slider field is discarded past the queued reset');

    const after = hooks.render(component, 'session-1');
    const label = findLabel(after, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('25% (100k)'),
      'the panel ends at the value the reset restored');
    assert.equal(treeTexts(label).some(text => text.includes('stored')), false,
      'a Reset leaves no stored T1 override behind');
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.deepEqual(draftCall.value, panelDraft(),
      'the draft ends at the reset truth');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1107: a re-send answer does not replace a newer drag in another field', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?resent-cross-field=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 drag is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    const scheduled = timers.length;
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    assert.equal(timers.length, scheduled + 1, 'the T2 drag waits in the debounce');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the refusal re-sends the T1 value');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 },
      'the re-send does not carry the field its own debounce still owns');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '60',
      'the newer T2 drag stays on screen over the re-sent answer\'s view');
    assert.ok(treeTexts(findLabel(tree, "T2 queue a fold at the compaction point if post T1 total >")).includes('60% (240k)'),
      'the T2 row reads the drag value');
    assert.equal(puts.length, 2, 'no T2 write was sent before its timer');

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 3, 'the newer drag is written after the re-send');
    assert.deepEqual(puts[2].body, { t2PostPassRatio: 0.6 });
    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6, t2PostPassRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.6, t2Tokens: 240000, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '60',
      'the row ends at the drag value the server now holds');
    assert.equal(puts.length, 3, 'the newer drag\'s write is the last write');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1108: a switch away and back writes the wiggle past a held write and a queued reset', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?switch-back-reset=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60, stored: { auto: false, t1: true, t2: false, t3: false } }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.5 });

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'Reset waits behind the write in flight');

    hooks.render(component, 'session-2');
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 3, 'the return issued its own policy load');
    loads[2].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();

    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the return load is shown');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the wiggle waits behind the writes already queued');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.5 },
      effective: {
        enabled: true, t1TriggerRatio: 0.5, t1Tokens: 200000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the reset is sent after the held write answers');
    assert.deepEqual(puts[1].body, { reset: true });

    puts[1].request.resolve(okJson(policyPayload()));
    await flush();
    assert.equal(puts.length, 3, 'the wiggle is written after the reset answers');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('60% (240k)'),
      'the panel ends at the value the server holds');
    assert.ok(treeTexts(label).some(text => text.includes('stored')), 'the last write stores the override');
    assert.equal(puts.length, 3, 'no other write follows');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1108: a switch away and back does not skip a wiggle past the held write', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?switch-back-plain=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60, stored: { auto: false, t1: true, t2: false, t3: false } }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.5 });

    hooks.render(component, 'session-2');
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 3, 'the return issued its own policy load');
    loads[2].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the wiggle waits behind the write in flight');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.5 },
      effective: {
        enabled: true, t1TriggerRatio: 0.5, t1Tokens: 200000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2,
      'the wiggle is not skipped past a write the queue still sends');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });

    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('60% (240k)'),
      'the panel ends at the value the server holds');
    assert.ok(treeTexts(label).some(text => text.includes('stored')), 'the wiggle stores the override');
    assert.equal(puts.length, 2, 'no other write follows');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1110: a kept write answers into its session after another session drag', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?kept-answer-own-session=1', hooks.React);
    const storedT1 = (percent, tokens) => policyPayload({
      policy: { t1TriggerRatio: percent / 100 },
      effective: {
        enabled: true, t1TriggerRatio: percent / 100, t1Tokens: tokens,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    });
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60, stored: { auto: false, t1: true, t2: false, t3: false } }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(storedT1(60, 240000)));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 write is in flight');
    assert.deepEqual(puts[0].body, { t2PostPassRatio: 0.5 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '65' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 65 write waits behind the held write');

    hooks.render(component, 'session-2');
    assert.equal(loads.length, 2, 'the open popover loaded session 2');
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-2');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the session-2 write waits behind the held write');

    hooks.render(component, 'session-1');
    assert.equal(loads.length, 3, 'the return issued its own policy load');
    loads[2].resolve(okJson(storedT1(60, 240000)));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the return load is shown');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6, t2PostPassRatio: 0.5 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.5, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the kept T1 65 write is sent after the held answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.65 });

    puts[1].request.resolve(okJson(storedT1(65, 260000)));
    await flush();
    tree = hooks.render(component, 'session-1');
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('65% (260k)'),
      'the kept answer reaches the panel it belongs to');
    assert.ok(treeTexts(label).some(text => text.includes('stored')), 'the kept answer stores the override');
    assert.equal(puts.length, 2, 'the session-2 write never lands');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1110: a kept write answers over a server change made while away', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?kept-answer-away-change=1', hooks.React);
    const viewPayload = (percent, tokens) => policyPayload({
      policy: { t1TriggerRatio: percent / 100 },
      effective: {
        enabled: true, t1TriggerRatio: percent / 100, t1Tokens: tokens,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    });
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60, stored: { auto: false, t1: true, t2: false, t3: false } }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(viewPayload(60, 240000)));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 write is in flight');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 50 write waits behind the held write');

    hooks.render(component, 'session-2');
    assert.equal(loads.length, 2, 'the open popover loaded session 2');
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-2');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the session-2 write waits behind the held write');

    hooks.render(component, 'session-1');
    assert.equal(loads.length, 3, 'the return issued its own policy load');
    loads[2].resolve(okJson(viewPayload(30, 120000)));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('30% (120k)'),
      'the return load shows the away change');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.3, t2PostPassRatio: 0.5 },
      effective: {
        enabled: true, t1TriggerRatio: 0.3, t1Tokens: 120000,
        t2PostPassRatio: 0.5, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the kept T1 50 write is sent after the held answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.5 });

    puts[1].request.resolve(okJson(viewPayload(50, 200000)));
    await flush();
    tree = hooks.render(component, 'session-1');
    const label = findLabel(tree, 'T1 auto cremate every new >');
    assert.ok(treeTexts(label).includes('50% (200k)'),
      'the kept answer replaces the away change on the panel');
    assert.ok(treeTexts(label).some(text => text.includes('stored')), 'the kept answer stores the override');
    assert.equal(puts.length, 2, 'the session-2 write never lands');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1111: a toggle answer leaves a slider drag still inside the debounce', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?toggle-over-waiting-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60 }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '65' } });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '65', 'the drag is on screen');
    assert.equal(puts.length, 0, 'the drag waits inside the debounce');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle is written at once');
    assert.deepEqual(puts[0].body, { enabled: false });

    puts[0].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '65',
      'the toggle answer does not clobber the drag still inside the debounce');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('65% (260k)'),
      'the row keeps the drag value its timer will write');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the toggle itself is shown');
    assert.equal(puts.length, 1, 'no slider write exists while the timer waits');

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the waiting drag is written after the toggle answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.65 },
      'the drag value, not the toggle answer, is stored');
    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.65, enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.65, t1Tokens: 260000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '65',
      'the row ends at the drag value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('65% (260k)'),
      'the row shows the stored drag value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the drag answer stores the override');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch stays off');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1111: a toggle answer adopts the view with no waiting drag (control)', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?toggle-no-waiting-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle is written at once');
    assert.deepEqual(puts[0].body, { enabled: false });

    puts[0].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the toggle answer adopts the switch');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the toggle answer adopts the server numbers');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row shows the adopted server view');
    assert.equal(timers.length, 0, 'no slider timer was pending');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1114: a reopen load answer leaves a slider drag still inside the debounce', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reopen-waiting-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60 }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '65' } });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '65', 'the drag is on screen');
    assert.equal(puts.length, 0, 'the drag waits inside the debounce');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    assert.ok(puts.length === 0, 'the drag is still unwritten when the load is issued');

    loads[1].resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    const reopened = findRange(tree, 'T1 auto cremate every new >');
    assert.ok(reopened === null || reopened.props.value === '65',
      'the load answer does not put the pre-drag 60 on screen while the drag waits');
    assert.equal(puts.length, 0, 'no slider write exists while the timer waits');

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the waiting drag is written after the load answer');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.65 },
      'the drag value, not the load answer, is stored');
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.65 },
      effective: {
        enabled: true, t1TriggerRatio: 0.65, t1Tokens: 260000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '65',
      'the row ends at the drag value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('65% (260k)'),
      'the row shows the stored drag value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the drag answer stores the override');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1114: a reopen load adopts the view with no waiting drag (control)', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') return Promise.resolve(okJson(policyPayload()));
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reopen-no-waiting-drag=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60 }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    assert.equal(timers.length, 0, 'no slider drag was pending');

    loads[1].resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.55, t1Tokens: 220000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '55',
      'the reopen load adopts the returned view into the draft');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('55% (220k)'),
      'the row shows the loaded view');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1116: a skipped timer restores the settings block a reopen held back', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?skipped-timer-reopen=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 65 }));
    hooks.seed(6, panelDraft({ t1: 65 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.65, t1Tokens: 260000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('65% (260k)'),
      'the stored 65 is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '65' } });
    assert.equal(puts.length, 0, 'the drag waits inside the debounce');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');

    loads[1].resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.65, t1Tokens: 260000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null,
      'the load adoption is held while the drag waits');

    runLatestTimer(timers);
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 0, 'the drag back to the confirmed value is still skipped');
    const restored = findRange(tree, 'T1 auto cremate every new >');
    assert.ok(restored, 'the settings block is restored from the held load view');
    assert.equal(restored.props.value, '65', 'the row shows the held server value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('65% (260k)'),
      'the row shows the server count');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1116: a skipped timer applies the save answer it held back', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.65, t1Tokens: 260000,
        t2PostPassRatio: 0.45, t2Tokens: 180000, tierLineRatio: 0.7,
      },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?skipped-timer-save-answer=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 65, t2: 45 }));
    hooks.seed(6, panelDraft({ t1: 65, t2: 45 }));
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, "T2 queue a fold at the compaction point if post T1 total >")).includes('45% (180k)'),
      'the stored 45 is shown');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '65' } });
    assert.equal(puts.length, 0, 'the drag waits inside the debounce');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle is written at once');
    assert.deepEqual(puts[0].body, { enabled: false });
    puts[0].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.65, t1Tokens: 260000,
        t2PostPassRatio: 0.5, t2Tokens: 200000, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45',
      'the toggle answer is still held while the timer waits');

    runLatestTimer(timers);
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 1, 'the drag back to the confirmed value is still skipped');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '50',
      'the held answer lands after the skip');
    assert.ok(treeTexts(findLabel(tree, "T2 queue a fold at the compaction point if post T1 total >")).includes('50% (200k)'),
      'the row ends at the server value');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '65',
      'the skipped drag leaves its own field at the projection value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1121: a refused corrective write does not re-send itself', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-corrective=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the wiggle is skipped against the in-flight write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'no durable storage root is configured for a session policy' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the refusal sends the corrective write');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });

    puts[1].request.resolve({
      ok: false,
      json: async () => ({ error: 'no durable storage root is configured for a session policy' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 2, 'a refused corrective write is not answered by another');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved: no durable storage root')),
      'the refusal stays on screen');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the draft keeps the refused value');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '55' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 3, 'a later interaction writes normally');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.55 });
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1121: a skipped toggle leaves one corrective write', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?skipped-toggle-corrective=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle is written at once');
    assert.deepEqual(puts[0].body, { enabled: false });
    puts[0].request.resolve(okJson(policyPayload()));
    await flush();

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the waiting drag is written after the toggle answer');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the clicked-off switch is on screen');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 2, 'the toggle whose value the server already holds writes nothing');

    puts[1].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 3, 'the refusal sends one corrective write');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    puts[2].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 3, 'the corrective write is not re-sent');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the draft keeps the refused value');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the refusal stays on screen');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1122: a toggle answer leaves a slider a queued re-send carries', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?toggle-queued-resend=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the drag write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 3, 'the queued corrective write is sent after the toggle answer');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the toggle answer leaves the slider the queued write carries');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row keeps the queued value');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the row still shows the stored value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the stored count');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the stored marker returns');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch stays off');
    assert.equal(puts.length, 3, 'no further write is needed');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1123 shape A: a reopen load answer leaves a slider a queued corrective carries', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reopen-queued-corrective=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the drag write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 3, 'the queued corrective write is sent after the toggle answer');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the toggle answer keeps the value the queued corrective carries');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60', 'the row stays at 60');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the stored count');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the stored marker returns');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false, 'the switch stays off');
    assert.equal(puts.length, 3, 'no further write is needed');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1123 shape B: a held adoption leaves a slider a queued corrective carries', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?held-queued-corrective=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '45' } });
    assert.equal(puts.length, 1, 'the T2 drag waits inside the debounce');

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the drag write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 3, 'the queued corrective write is sent after the toggle answer');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    runLatestTimer(timers);
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 3, 'the skipped T2 drag sends no write');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the held adoption keeps the value the queued corrective carries');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row shows the queued value, not the held view');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the held adoption still applies the toggle it carried');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60', 'the row stays at 60');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the stored count');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the stored marker returns');
    assert.equal(puts.length, 3, 'no further write is needed');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1124: a landed corrective rebuilds the draft the reopen cleared', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?landed-corrective-strands=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the drag write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 3, 'the corrective write is sent after the toggle answer');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null,
      'the reopen cleared the draft');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(findRange(tree, 'T1 auto cremate every new >'), 'the settings block is rebuilt');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the row shows the corrective\'s value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the stored count');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the stored marker returns');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch stays off');
    assert.equal(puts.length, 3, 'no further write is needed');

    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the stale load does not replace the corrective value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the stored marker stays');
    assert.equal(puts.length, 3, 'the load sends no write');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1129 shape A: a landed reset supersedes the held pre-reset load', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reset-held-pre-reset-load=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60 }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset is sent');
    assert.deepEqual(puts[0].body, { reset: true });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '25' } });
    assert.equal(puts.length, 1, 'the drag waits inside the debounce');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');

    loads[1].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null,
      'the reopen cleared the draft and the load adoption is held');

    puts[0].request.resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null,
      'the reset answer cannot adopt while the drag waits');

    runLatestTimer(timers);
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 1, 'the skipped drag sends no write');
    const t1 = findRange(tree, 'T1 auto cremate every new >');
    assert.ok(t1, 'the settings block is present after the skip');
    assert.equal(t1.props.value, '25', 'the post-reset value stands, not the held 60');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the row shows the reset view');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1129 shape B: a landed reset rebuilds the draft the reopen cleared', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reset-stamped-load=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60 }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset is sent');
    assert.deepEqual(puts[0].body, { reset: true });
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '25' } });
    assert.equal(puts.length, 1, 'the drag waits inside the debounce');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');

    puts[0].request.resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null,
      'the reset answer cannot adopt while the drag waits');

    loads[1].resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null,
      'the stamped load leaves the draft cleared');

    runLatestTimer(timers);
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(puts.map((put) => put.body), [{ reset: true }],
      'the skipped drag sends no write');
    const t1 = findRange(tree, 'T1 auto cremate every new >');
    assert.ok(t1, 'the settings block is present after the skip');
    assert.equal(t1.props.value, '25', 'the row shows the post-reset value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the row shows the reset view');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1131: a reopen load keeps the value a queued corrective carries', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?reopen-load-queued-corrective=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the drag write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the drag write');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 3, 'the queued corrective write is sent after the toggle answer');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve(okJson(policyPayload({
      policy: { enabled: false },
      effective: {
        enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the reopen load keeps the value the queued corrective carries');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row shows the queued value, not the load view');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60', 'the row stays at 60');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the stored count');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).some(text => text.includes('stored')),
      'the stored marker returns');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false, 'the switch stays off');
    assert.deepEqual(puts.map((put) => put.body),
      [{ t1TriggerRatio: 0.6 }, { enabled: false }, { t1TriggerRatio: 0.6 }],
      'the PUT bodies are the probe shape');
    assert.equal(puts.length, 3, 'no further write is needed');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1134 shape A: a skipped T2 drag does not bar the T1 answer that settles T1', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?skipped-other-field-answer-a=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the load keeps the loaded value for the field the pending write carries');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the T1 write');

    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '45' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 wiggle is skipped against the projection');

    puts[0].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the T1 answer settles T1 over the skipped T2 drag');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the landed value');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the T1 row and the last answered view agree at rest');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the row names the landed count');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false, 'the switch is off');
    assert.deepEqual(puts.map((put) => put.body),
      [{ t1TriggerRatio: 0.6 }, { enabled: false }], 'the PUT bodies are the probe shape');
    assert.equal(puts.length, 2, 'no further write is needed');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1134 shape B: skipped drags do not bar the reset truth', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?skipped-other-field-answer-b=1', hooks.React);
    const stored60 = policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    });
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ t1: 60, stored: { auto: false, t1: true, t2: false, t3: false } }));
    hooks.seed(6, panelDraft({ t1: 60 }));
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(stored60));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('60% (240k)'),
      'the stored 60 is shown');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset is in flight');
    assert.deepEqual(puts[0].body, { reset: true });

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve(okJson(stored60));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the reopen load adopts the pre-reset value');

    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 write waits behind the reset');

    puts[0].request.resolve(okJson(policyPayload({
      policy: {},
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    assert.equal(puts.length, 2, 'the T2 write is sent after the reset answer');
    assert.deepEqual(puts[1].body, { t2PostPassRatio: 0.6 });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the reset answer settles T1 over the queued T2 write');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the row names the reset truth');

    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '65' } });
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '70' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the T3 wiggle is skipped against the projection');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { t2PostPassRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.6, t2Tokens: 240000, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the row and the file agree on the reset truth at rest');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (100k)'),
      'the row names the landed reset count');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '60', 'the T2 value stands');
    assert.deepEqual(puts.map((put) => put.body),
      [{ reset: true }, { t2PostPassRatio: 0.6 }], 'the PUT bodies are the probe shape');
    assert.equal(puts.length, 2, 'no further write is needed');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1135: a corrective success keeps a refused toggle\'s message until the toggle lands', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?corrective-over-refused-toggle=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 1, 'the toggle waits behind the T1 write');

    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '45' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 wiggle is skipped against the projection');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the refusal');
    assert.deepEqual(puts[1].body, { enabled: false });

    puts[1].request.resolve({
      ok: false,
      json: async () => ({ error: 'the policy write was refused' }),
    });
    await flush();
    assert.equal(puts.length, 3, 'the corrective write is sent after the toggle refusal');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the toggle refusal keeps the user\'s off value on screen');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the toggle refusal is named');

    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the corrective success keeps the refused toggle message');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch still shows the unsaved value');
    assert.equal(puts.length, 4, 'the refused toggle is re-sent');
    assert.deepEqual(puts[3].body, { enabled: false });

    puts[3].request.resolve(okJson(policyPayload({
      policy: { enabled: false, t1TriggerRatio: 0.6 },
      effective: {
        enabled: false, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch and the file agree off');
    assert.equal(treeTexts(tree).some((text) => text.startsWith('Not saved:')), false,
      'the message clears when the toggle lands');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the T1 row keeps the corrective value');
    assert.deepEqual(puts.map((put) => put.body), [
      { t1TriggerRatio: 0.6 }, { enabled: false },
      { t1TriggerRatio: 0.6 }, { enabled: false },
    ], 'the PUT bodies are the probe shape plus the re-sent toggle');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1140: an unreadable 2xx policy answer is named, not dropped', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?unreadable-policy-answer=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 drag is sent');
    assert.deepEqual(puts[0].body, { t2PostPassRatio: 0.6 });
    puts[0].request.resolve(okJson(policyPayload({
      policy: { t2PostPassRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.6,
        tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '60',
      'the saved 60 is on screen');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 2, 'the reset is sent');
    assert.deepEqual(puts[1].body, { reset: true });
    puts[1].request.resolve(okJson({ nonsense: true }));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 2, 'the unreadable answer spawns no write');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the unreadable answer is named in the error row');
    assert.equal(treeTexts(tree).some((text) => text.includes('did not answer')), false,
      'a 2xx is not reported as a host that stayed away');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45',
      'the reopen load settles the draft on the post-reset file');
    assert.deepEqual(puts.map((put) => put.body),
      [{ t2PostPassRatio: 0.6 }, { reset: true }],
      'no write was added after the unreadable answer');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1140: a non-JSON 2xx policy answer is not reported as an absent host', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?unreadable-policy-answer-nonjson=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset is sent');
    assert.deepEqual(puts[0].body, { reset: true });
    puts[0].request.resolve({
      ok: true,
      json: async () => { throw new Error('not JSON'); },
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 1, 'the unreadable answer spawns no write');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the unreadable answer is named in the error row');
    assert.equal(treeTexts(tree).some((text) => text.includes('did not answer')), false,
      'the route answered 200, so the row does not claim silence');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1143: a stale reopen load does not land the view before an unreadable 2xx', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (typeof body.enabled === 'boolean') file.enabled = body.enabled;
      if (typeof body.t1TriggerRatio === 'number') file.t1 = body.t1TriggerRatio;
      if (typeof body.t2PostPassRatio === 'number') file.t2 = body.t2PostPassRatio;
      if (typeof body.tierLineRatio === 'number') file.t3 = body.tierLineRatio;
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?stale-reopen-load=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued a fresh policy load');

    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the pending drag is written after the reopen');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });
    assert.equal(file.t1, 0.6, 'the route applied the write before answering');
    puts[0].request.resolve({
      ok: true,
      json: async () => { throw new Error('not JSON'); },
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the unreadable answer is named before the load answers');

    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    const t1 = findRange(tree, 'T1 auto cremate every new >').props.value;
    const named = treeTexts(tree).some((text) => text.startsWith('Not saved:'));
    assert.ok(t1 === '60' || named,
      'the stale load did not land T1 25 over a file holding 60 with an empty row');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1144: a later refusal does not replace a still-unsaved field row', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (typeof body.enabled === 'boolean') file.enabled = body.enabled;
      if (typeof body.t1TriggerRatio === 'number') file.t1 = body.t1TriggerRatio;
      if (typeof body.t2PostPassRatio === 'number') file.t2 = body.t2PostPassRatio;
      if (typeof body.tierLineRatio === 'number') file.t3 = body.tierLineRatio;
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?later-refusal-row=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 drag is sent');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });
    assert.equal(file.t1, 0.6, 'the route applied the write before answering');
    puts[0].request.resolve({
      ok: true,
      json: async () => { throw new Error('not JSON'); },
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the unreadable answer is named');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 2, 'the toggle is sent after the answered write');
    assert.deepEqual(puts[1].body, { enabled: false });
    puts[1].request.resolve({
      ok: false,
      json: async () => ({
        error: "refusing to write policy.json without the backup's cross-process lock: busy",
      }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');

    const t1 = findRange(tree, 'T1 auto cremate every new >').props.value;
    const row = treeTexts(tree).find((text) => text.startsWith('Not saved:')) || '';
    assert.ok(t1 === String(Math.round(file.t1 * 100)) || row.includes('could not read'),
      'the later refusal did not drop the row naming the unsettled T1');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, true,
      'the refused toggle rolled back to the served value');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1144: two plain refusals keep both unsaved fields named', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?two-plain-refusals=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 drag is sent');
    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '50' } });
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the wiggle is skipped behind the in-flight 60');
    tree = hooks.render(component, 'session-1');
    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the T1 write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the newer drag keeps T1 on screen after the refusal');
    assert.equal(puts.length, 2, 'the refusal earns its one corrective');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });

    puts[1].request.resolve({
      ok: false,
      json: async () => ({ error: 'the corrective write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(puts.length, 2, 'a refused corrective spawns no write');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the T1 value stays on screen');

    findRange(tree, 'Auto cremate').props.onChange();
    await flush();
    assert.equal(puts.length, 3, 'the toggle is sent after the corrective');
    assert.deepEqual(puts[2].body, { enabled: false });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '60' } });
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '45' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 3, 'the T2 wiggle is skipped');
    tree = hooks.render(component, 'session-1');
    puts[2].request.resolve({
      ok: false,
      json: async () => ({ error: 'the toggle was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');

    const row = treeTexts(tree).find((text) => text.startsWith('Not saved:')) || '';
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'T1 is still unsaved');
    assert.equal(findRange(tree, 'Auto cremate').props.checked, false,
      'the switch is still unsaved');
    assert.equal(file.t1, 0.25, 'no refused T1 body reached the file');
    assert.equal(file.enabled, true, 'no refused toggle reached the file');
    assert.ok(row.includes('the T1 write was refused'),
      'the row still names the unsettled T1 write');
    assert.ok(row.includes('the toggle was refused'),
      'the row adds the later refused toggle');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1146: a multi-field refused row clears once its other field is back at the served value', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?multifield-refused-row=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'one debounce window sends one write');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6, t2PostPassRatio: 0.5 });

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the two-field write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the refusal rolls T1 back to the served value');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45',
      'the refusal rolls T2 back to the served value');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the refusal is named');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the T1-only drag is written');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });
    file.t1 = 0.6;
    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45');
    assert.equal(file.t1, 0.6, 'the T1 write reached the file');
    assert.equal(file.t2, 0.45, 'the refused T2 body never reached the file');
    assert.deepEqual(treeTexts(tree).filter((text) => text.startsWith('Not saved:')), [],
      'the row clears once no named field is unsaved');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1146: a multi-field entry stays named while its other field is still unsaved', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?multifield-row-kept=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the two-field write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6, t2PostPassRatio: 0.5 });
    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the two-field write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the T1-only write is in flight');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });

    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    tree = hooks.render(component, 'session-1');
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the T2 write waits behind the T1 write');

    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60',
      'the T1 success reaches the row');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '50',
      'the newer T2 drag stays on screen');
    const row = treeTexts(tree).find((text) => text.startsWith('Not saved:')) || '';
    assert.ok(row.includes('the two-field write was refused'),
      'the entry still names the unsettled T2 field');
    assert.equal(puts.length, 3, 'the queued T2 write is sent after the T1 answer');
    assert.deepEqual(puts[2].body, { t2PostPassRatio: 0.5 });
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1146: a refused reset entry clears once no field it named is unsaved', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refused-reset-row=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findButton(tree, 'Reset').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'Reset is written');
    assert.deepEqual(puts[0].body, { reset: true });
    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the reset was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the refused reset rolls T1 back');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'the refused reset is named');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the T1-only drag is written');
    assert.deepEqual(puts[1].body, { t1TriggerRatio: 0.6 });
    file.t1 = 0.6;
    puts[1].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.equal(findRange(tree, 'Auto cremate').props.checked, true);
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45');
    assert.equal(findRange(tree, "T3 compact if post T2 total >").props.value, '70');
    assert.deepEqual(treeTexts(tree).filter((text) => text.startsWith('Not saved:')), [],
      'the refused reset row clears once no named field is unsaved');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1147: an unreadable 2xx advances the save count after a switch dropped the record', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?switch-unreadable-advance=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 write is in flight');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6 });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T2 write waits behind the T1 write');

    hooks.render(component, 'session-2');
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 3, 'the switch back issued its own policy load');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'PUT1 refused' }),
    });
    await flush();
    assert.equal(puts.length, 2, 'the queued T2 write is sent after the refusal');
    assert.deepEqual(puts[1].body, { t2PostPassRatio: 0.5 });

    file.t2 = 0.5;
    puts[1].request.resolve({
      ok: true,
      json: async () => { throw new Error('not JSON'); },
    });
    await flush();

    loads[2].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.equal(file.t2, 0.5, 'the route applied the unreadable write');
    const t2 = findRange(tree, "T2 queue a fold at the compaction point if post T1 total >");
    const named = treeTexts(tree).some((text) => text.startsWith('Not saved:'));
    assert.ok(!t2 || t2.props.value !== '45' || named,
      'the switch-back load landed T2 45 over a file holding 0.50 with an empty row');
    assert.deepEqual(puts.map((put) => put.body), [
      { t1TriggerRatio: 0.6 }, { t2PostPassRatio: 0.5 },
    ], 'the two writes are in order');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1147: a plain refusal still does not advance the save count', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?refusal-load-applies=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'the T1 write is in flight');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'the reopen issued its own policy load');

    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the T1 write was refused' }),
    });
    await flush();
    loads[1].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the load issued before a plain refusal applies as today');
    assert.deepEqual(treeTexts(tree).filter((text) => text.startsWith('Not saved:')), [],
      'the applied load clears the row');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1149: a success settles a named field the answered view adopts', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  const loads = [];
  const file = { enabled: true, t1: 0.25, t2: 0.45, t3: 0.7 };
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (typeof body.enabled === 'boolean') file.enabled = body.enabled;
      if (typeof body.t1TriggerRatio === 'number') file.t1 = body.t1TriggerRatio;
      if (typeof body.t2PostPassRatio === 'number') file.t2 = body.t2PostPassRatio;
      if (typeof body.tierLineRatio === 'number') file.t3 = body.tierLineRatio;
      const request = deferred();
      puts.push({ body, request });
      return request.promise;
    }
    if (String(url).startsWith('/cremator/policy?')) {
      const request = deferred();
      loads.push(request);
      return request.promise;
    }
    return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?pre-adoption-settle=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView());
    hooks.seed(6, panelDraft());
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'the open popover loaded its policy');
    loads[0].resolve(okJson(policyPayload()));
    await flush();
    tree = hooks.render(component, 'session-1');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'one debounce window sends one write');
    assert.deepEqual(puts[0].body, { t1TriggerRatio: 0.6, t2PostPassRatio: 0.5 });
    puts[0].request.resolve({
      ok: false,
      json: async () => ({ error: 'the two-field write was refused' }),
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '25',
      'the refusal rolls T1 back to the served value');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45',
      'the refusal rolls T2 back to the served value');

    tree = hooks.render(component, 'session-1');
    findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.onChange({ target: { value: '50' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the T2-only drag is written');
    assert.deepEqual(puts[1].body, { t2PostPassRatio: 0.5 });
    assert.equal(file.t2, 0.5, 'the route applied the write before answering');
    puts[1].request.resolve({
      ok: true,
      json: async () => { throw new Error('not JSON'); },
    });
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '45',
      'the unreadable answer rolls the draft back to 45');
    assert.ok(treeTexts(tree).some((text) => text.startsWith('Not saved:')),
      'both refusals are named');

    tree = hooks.render(component, 'session-1');
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 3, 'the T1-only drag is written');
    assert.deepEqual(puts[2].body, { t1TriggerRatio: 0.6 });
    assert.equal(file.t1, 0.6, 'the route applied the T1 write');
    assert.equal(file.t2, 0.5, 'the earlier unreadable write reached the file');
    puts[2].request.resolve(okJson(policyPayload({
      policy: { t1TriggerRatio: 0.6 },
      effective: {
        enabled: true, t1TriggerRatio: 0.6, t1Tokens: 240000,
        t2PostPassRatio: 0.5, tierLineRatio: 0.7,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.equal(findRange(tree, 'T1 auto cremate every new >').props.value, '60');
    assert.equal(findRange(tree, "T2 queue a fold at the compaction point if post T1 total >").props.value, '50');
    assert.deepEqual(file, { enabled: true, t1: 0.6, t2: 0.5, t3: 0.7 },
      'the panel and the file agree on both fields');
    assert.deepEqual(treeTexts(tree).filter((text) => text.startsWith('Not saved:')), [],
      'a field the answered view adopts no longer keeps its refused entry');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1168 case A: a T3 drag does not rescale the T1 slider', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        policy: body,
        trigger: { hostPointTokens: 134464, rearmAt: null },
        effective: {
          enabled: true,
          t1TriggerRatio: typeof body.t1TriggerRatio === 'number' ? body.t1TriggerRatio : 0.22,
          t1Tokens: 44000,
          t2PostPassRatio: 0.45,
          tierLineRatio: typeof body.tierLineRatio === 'number' ? body.tierLineRatio : 0.67232,
          t3MaxPercent: 67,
          t3Tokens: typeof body.tierLineRatio === 'number' ? body.tierLineRatio * 200000 : 134464,
        },
      })));
    }
    if (url.startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    return Promise.resolve(okJson(policyPayload({
      windowTokens: 200000,
      policy: { t1TriggerRatio: 0.22 },
      trigger: { hostPointTokens: 134464, rearmAt: null },
      effective: {
        enabled: true, t1TriggerRatio: 0.22, t1Tokens: 44000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.67232,
        t3MaxPercent: 67, t3Tokens: 134464,
      },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?t3-t1-a=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '22' },
      'the T1 control opens on the stable 10..99 scale');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('22% (44k)'),
      'the T1 label states the 200k count');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '67' },
      'the T3 control opens at its 67% value on the independent 10..99 track');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('67% (134k)'),
      'the T3 label states the 67% line and its count');
    assert.ok(treeTitles(tree).some((title) => title.includes('Harness\' native compaction point: 134,464 tokens')),
      'the T3 tooltip names the 200k host point, never the 400k default');

    hooks.calls.length = 0;
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '90' } });
    tree = hooks.render(component, 'session-1');
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.equal(draftCall.value.t3, 90, 'a T3 drag above the host point keeps its 90%');
    assert.equal(rangeProps(tree, "T3 compact if post T2 total >").value, '90',
      'the T3 control keeps the dragged value above the host point');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '22' },
      'moving T3 67 -> 90 leaves the T1 range props untouched');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('22% (44k)'),
      'moving T3 leaves the T1 label untouched');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ tierLineRatio: 0.9 }],
      'a T3 drag above the host point writes its own independent 90%');

    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '60' } });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T3 compact if post T2 total >").props.value, '60',
      'an in-range T3 drag moves the control');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '22' },
      'an in-range T3 drag leaves T1 alone');

    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ tierLineRatio: 0.9 }, { tierLineRatio: 0.6 }],
      'the T3 drag saves its own two steps on the tier line, never T1');
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '22' },
      'the T3 answer leaves the T1 control untouched');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('22% (44k)'),
      'the T3 answer leaves the T1 label untouched');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '60' },
      'the T3 answer keeps its 60% value on the independent 10..99 track');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('60% (120k)'),
      'the answered 60% line is labeled with its own 200k count');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1168 case B: a T1 drag moves only T1 after the tier line moved', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        policy: body,
        effective: {
          enabled: true,
          t1TriggerRatio: typeof body.t1TriggerRatio === 'number' ? body.t1TriggerRatio : 0.22,
          t1Tokens: 44000,
          t2PostPassRatio: 0.45,
          tierLineRatio: 0.67232,
          t3MaxPercent: 67,
          t3Tokens: 134464,
        },
      })));
    }
    if (url.startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    return Promise.resolve(okJson(policyPayload({
      windowTokens: 200000,
      policy: { t1TriggerRatio: 0.22, tierLineRatio: 0.9 },
      effective: {
        enabled: true, t1TriggerRatio: 0.22, t1Tokens: 44000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.67232,
        t3MaxPercent: 67, t3Tokens: 134464,
      },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?t3-t1-b=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');

    const t2Props = rangeProps(tree, "T2 queue a fold at the compaction point if post T1 total >");
    const t3Props = rangeProps(tree, "T3 compact if post T2 total >");
    assert.deepEqual(t3Props, { min: '10', max: '99', value: '90' },
      'the loaded T3 draft is the stored 90% and the track maximum is 99');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('90% (180k)'),
      'the stored 90% is the T3 value, not a host-point clamp');
    hooks.calls.length = 0;
    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '30' } });
    tree = hooks.render(component, 'session-1');
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.deepEqual(draftCall.value, { enabled: true, t1: 30, t2: 45, t3: 90, stopNear: true },
      'the T1 drag changes only the T1 draft field');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '30' },
      'the T1 control shows the new value');
    assert.deepEqual(rangeProps(tree, "T2 queue a fold at the compaction point if post T1 total >"), t2Props,
      'the T1 drag leaves the T2 props unchanged');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), t3Props,
      'the T1 drag leaves the T3 props unchanged');

    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.3 }],
      'the T1 drag saves only the T1 ratio');
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, "T2 queue a fold at the compaction point if post T1 total >"), t2Props,
      'the T1 answer leaves the T2 props unchanged');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"),
      { min: '10', max: '99', value: '67' },
      'the T1 answer shows the stub server T3 answer, with no UI clamp');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1168 case C: a window change moves the T1 token label and the T3 value', async () => {
  const savedFetch = globalThis.fetch;
  const loads = [];
  const puts = [];
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({ windowTokens: 200000 })));
    }
    if (url.startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    const next = deferred();
    loads.push(next);
    return next.promise;
  };
  const stored = (windowTokens, tierLineRatio, t3MaxPercent, t3Tokens) => policyPayload({
    windowTokens,
    policy: { t1TriggerRatio: 0.22, tierLineRatio: 0.9 },
    effective: {
      enabled: true, t1TriggerRatio: 0.22,
      t1Tokens: Math.round(windowTokens * 0.22),
      t2PostPassRatio: 0.45, tierLineRatio,
      t3MaxPercent, t3Tokens,
    },
  });
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?t3-t1-c=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'opening the dock issues one policy GET');
    loads[0].resolve(okJson(stored(200000, 0.67232, 67, 134464)));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '22' },
      'the 200k view keeps T1 on the stable scale');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('22% (44k)'),
      'the 200k window labels the same 22% ratio as 44k');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'the 200k view shows the stored 90% on the independent T3 track');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('90% (180k)'),
      'the 200k T3 label names the stored 90% line and its live count');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('stored 90%'),
      'the stored 90% stays active after the window change');

    hooks.seed(1, false);
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, 'T1 auto cremate every new >'), null, 'closing drops the settings block');
    hooks.seed(1, true);
    tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'reopening the dock issues a second policy GET');
    loads[1].resolve(okJson(stored(400000, 0.7, 70, 280000)));
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.deepEqual(rangeProps(tree, 'T1 auto cremate every new >'), { min: '10', max: '99', value: '22' },
      'the 400k reopen keeps T1 on the stable scale and the same value');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('22% (88k)'),
      'the T1 token label follows the window, 44k -> 88k');
    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'the 400k view keeps the stored 90% on the independent T3 track');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('90% (360k)'),
      'the 400k T3 label names the stored 90% line and its live count');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >")).includes('stored 90%'),
      'the stored 90% is the active T3 value after the window change');
    assert.deepEqual(puts, [], 'neither open writes a ratio');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0112: a stored 90% line stays the active 200k-line setting', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const loads = [];
  const puts = [];
  const timers = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({
        windowTokens: 200000,
        trigger: { hostPointTokens: 134464, rearmAt: null },
      })));
    }
    if (url.startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    const next = deferred();
    loads.push(next);
    return next.promise;
  };
  const stored = (windowTokens, tierLineRatio, t3MaxPercent, t3Tokens) => policyPayload({
    windowTokens,
    trigger: {
      hostPointTokens: windowTokens === 200000 ? 134464 : 320000,
      rearmAt: null,
    },
    policy: { t1TriggerRatio: 0.3, tierLineRatio: 0.9 },
    effective: {
      enabled: true, t1TriggerRatio: 0.3,
      t1Tokens: Math.round(windowTokens * 0.3),
      t2PostPassRatio: 0.45, tierLineRatio,
      t3MaxPercent, t3Tokens,
    },
  });
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?cap-only=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'opening the dock issues one policy GET');
    loads[0].resolve(okJson(stored(200000, 0.67232, 67, 134464)));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'the stored 90% line is the active T3 value on the 200k window');
    const label200 = treeTexts(findLabel(tree, "T3 compact if post T2 total >"));
    assert.ok(label200.includes('90% (180k)'),
      'the T3 label names the stored 90% line and its 180k token count');
    assert.equal(label200.some(text => text.includes('67% (134k)')), false,
      'the host point is not the active T3 value');
    assert.ok(label200.includes('stored 90%'),
      'the stored 90% remains the active value beside its marker');
    assert.ok(treeTitles(tree).some((title) => title.includes('Harness\' native compaction point: 134,464 tokens')),
      'the T3 tooltip names the 200k host point');

    hooks.calls.length = 0;
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '90' } });
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T3 compact if post T2 total >").props.value, '90',
      'dragging to 90 keeps the control on the independent T3 track');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [], 'a T3 drag to the active value does not rewrite the stored 0.9');

    hooks.seed(1, false);
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T3 compact if post T2 total >"), null, 'closing drops the settings block');
    hooks.seed(1, true);
    tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'reopening the dock issues a second policy GET');
    loads[1].resolve(okJson(stored(400000, 0.7, 70, 280000)));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'the 400k payload keeps the stored 90% on the independent T3 track');
    const label400 = treeTexts(findLabel(tree, "T3 compact if post T2 total >"));
    assert.ok(label400.includes('90% (360k)'),
      'the 400k T3 label names the stored 90% line and its 360k token count');
    assert.ok(label400.includes('stored 90%'),
      'the stored 90% remains the active value after the window change');
    assert.ok(treeTitles(tree).some((title) => title.includes('Harness\' native compaction point: 320,000 tokens')),
      'the 400k reload restores the 400k host point, not the 200k one');
    assert.deepEqual(puts, [], 'neither window rewrote the stored ratio');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ISSUE-1198: an effective line above the host point reads as the stored value', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const payload = policyPayload({
    windowTokens: 200000,
    policy: { t1TriggerRatio: 0.3, tierLineRatio: 0.9 },
    trigger: { hostPointTokens: 134464, rearmAt: null },
    effective: {
      enabled: true, t1TriggerRatio: 0.3, t1Tokens: 60000,
      t2PostPassRatio: 0.45, tierLineRatio: 0.9,
      t3MaxPercent: 67, t3Tokens: 180000,
    },
  });
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(payload));
    }
    if (url.startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    return Promise.resolve(okJson(payload));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?above-cap=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'the stored 90% line is the active T3 value above the 67% host point');
    const label = treeTexts(findLabel(tree, "T3 compact if post T2 total >"));
    assert.ok(label.includes('90% (180k)'),
      'the T3 label names the stored 90% line and its token count');
    assert.equal(label.some((text) => text.includes('67% (134k)')), false,
      'the host point is not the active T3 value');
    assert.ok(label.includes('stored 90%'),
      'the stored 90% remains the active value beside its marker');
    assert.ok(treeTitles(tree).some((title) => title.includes('Harness\' native compaction point: 134,464 tokens')),
      'the T3 tooltip names the 200k host point');

    hooks.calls.length = 0;
    findRange(tree, "T3 compact if post T2 total >").props.onChange({ target: { value: '90' } });
    tree = hooks.render(component, 'session-1');
    const draftCall = hooks.calls.filter((call) => call.index === 6).at(-1);
    assert.equal(draftCall.value.t3, 90, 'a drag to 90 keeps its own independent 90%');
    assert.equal(findRange(tree, "T3 compact if post T2 total >").props.value, '90',
      'the control stays at the active 90 after the drag');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [],
      'a T3 drag to the active 90% writes nothing; the stored 90% is not rewritten');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ADR-0112: a null t3Max and an unknown window keep the T3 domain at 99', async () => {
  const savedFetch = globalThis.fetch;
  const loads = [];
  const puts = [];
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Promise.resolve(okJson(policyPayload({ windowTokens: null })));
    }
    if (url.startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    const next = deferred();
    loads.push(next);
    return next.promise;
  };
  const unknownWindow = (withCapKey, t3MaxPercent, tierLineRatio) => {
    const effective = {
      enabled: true,
      t1TriggerRatio: 0.25, t1Tokens: null,
      t2PostPassRatio: 0.45, t2Tokens: null,
      tierLineRatio, t3Tokens: null,
    };
    if (withCapKey) effective.t3MaxPercent = t3MaxPercent;
    return policyPayload({
      windowTokens: null,
      policy: { tierLineRatio: 0.9 },
      trigger: { hostPointTokens: null, rearmAt: null },
      effective,
    });
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?unknown-window=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    let tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'opening the dock issues one policy GET');
    loads[0].resolve(okJson(unknownWindow(false, null, 0.9)));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'without t3MaxPercent the T3 track falls back to the whole 10..99 domain');
    const labelWithoutCap = treeTexts(findLabel(tree, "T3 compact if post T2 total >"));
    assert.ok(labelWithoutCap.filter((text) => !text.startsWith('stored ')).includes('90%'),
      'the label uses the effective 90% ratio');
    assert.equal(labelWithoutCap.some((text) => text.includes('90% (')),
      false, 'an unknown window has no token count to append');
    assert.deepEqual(rangeProps(tree, "T2 queue a fold at the compaction point if post T1 total >"), { min: '10', max: '99', value: '45' },
      'T2 keeps the 10..99 domain; the missing t3Max does not leak into it');

    hooks.seed(1, false);
    tree = hooks.render(component, 'session-1');
    assert.equal(findRange(tree, "T3 compact if post T2 total >"), null, 'closing drops the settings block');
    hooks.seed(1, true);
    tree = hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'reopening the dock issues a second policy GET');
    loads[1].resolve(okJson(unknownWindow(true, null, 1.2)));
    await flush();
    tree = hooks.render(component, 'session-1');

    assert.deepEqual(rangeProps(tree, "T3 compact if post T2 total >"), { min: '10', max: '99', value: '90' },
      'a null t3MaxPercent keeps the stored 90% on the independent track');
    assert.ok(treeTexts(findLabel(tree, "T3 compact if post T2 total >"))
      .filter((text) => !text.startsWith('stored ')).includes('90%'),
      'the label uses the stored ratio on the whole 10..99 domain');
    assert.deepEqual(rangeProps(tree, "T2 queue a fold at the compaction point if post T1 total >"), { min: '10', max: '99', value: '45' },
      'T2 still renders its 10..99 domain after the null t3Max');
    assert.deepEqual(puts, [], 'neither unknown-window view wrote a ratio');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0107: the dock shows the route net figure under the Freed label', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const payload = {
    netBytes: 1536,
    display: '1.5 KB',
    removedBytes: 1700,
    t1: { removedBytes: 1700, generatedBytes: 200 },
    t2: { shadowed: 48, replacement: 8, superseded: 0, removals: 3 },
    t3: { shadowed: 24, replacement: 6, superseded: 8, removals: 2 },
  };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated') ? payload : policyPayload()));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?adr-0107-known=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const texts = treeTexts(tree);
    assert.ok(texts.includes('Freed'), 'the row label is Freed');
    assert.ok(texts.includes('1.5 KB'), 'the value is the route display');
    assert.equal(texts.includes('1536 B'), false, 'the client does not format the bytes itself');
    assert.ok(treeTitles(tree).includes("1536 bytes freed from this session's context"),
      'the tooltip states the exact net count as freed');
    const button = dockButton(tree);
    assert.equal(button.props['aria-label'], 'Bytes freed by CREMATOR this session',
      'the control names the bytes freed');
    assert.equal(button.props.title, 'Context freed by CREMATOR this session',
      'the button tooltip says freed, not removed');
    const strings = dockStrings(tree);
    assert.equal(strings.some((text) => /cremated/i.test(text)), false,
      'no Cremated wording is left in the dock');
    assert.equal(strings.some((text) => /removed|removals/i.test(text)), false,
      'no removed wording is left in the dock');
    const lastData = hooks.calls.filter((call) => call.index === 0).pop().value;
    assert.deepEqual(lastData, { bytes: 1536, display: '1.5 KB' },
      'the client stores the route net figure and computes nothing itself');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0107: a known negative net is a signed result, not unknown', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const payload = {
    netBytes: -193,
    display: '-193 B',
    partial: false,
    removedBytes: 77,
    t1: { removedBytes: 77, generatedBytes: 270, netBytes: -193 },
  };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated') ? payload : policyPayload()));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?adr-0107-deficit=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const texts = treeTexts(tree);
    assert.ok(texts.includes('Freed'), 'the row label is Freed');
    assert.ok(texts.includes('-193 B'), 'a known deficit keeps its signed display');
    assert.equal(texts.includes('-'), false, 'a known deficit is not the unknown state');
    assert.ok(treeTitles(tree).includes("-193 bytes freed from this session's context"),
      'the tooltip states the exact signed net count');
    const lastData = hooks.calls.filter((call) => call.index === 0).pop().value;
    assert.deepEqual(lastData, { bytes: -193, display: '-193 B' },
      'the client stores the signed route figure rather than rejecting it');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ADR-0107: an unknown, partial or gross-only payload shows -', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const variants = [
    { query: '?adr-0107-unknown=1', payload: {}, why: 'an empty answer' },
    { query: '?adr-0107-null=1', payload: { netBytes: null, display: null },
      why: 'a null net figure' },
    { query: '?adr-0107-partial=1',
      payload: { netBytes: 880, display: '880 B', partial: true },
      why: 'a partial sum is never shown as a number' },
    {
      query: '?adr-0107-legacy=1',
      payload: {
        removedBytes: 1536,
        display: '1.5 KB',
        t1: { removedBytes: 999, generatedBytes: 50 },
        t2: { shadowed: 48, replacement: 8, superseded: 0, removals: 3 },
        t3: { shadowed: 24, replacement: 6, superseded: 8, removals: 2 },
      },
      why: 'a gross-only payload has no fallback',
    },
  ];
  try {
    for (const variant of variants) {
      globalThis.fetch = (url) => Promise.resolve(okJson(
        String(url).startsWith('/cremator/cremated') ? variant.payload : policyPayload()));
      const hooks = hookHarness();
      const component = await loadCounterPlugin(variant.query, hooks.React);
      hooks.seed(1, true);
      hooks.seed(2, { left: 10, bottom: 10 });
      hooks.render(component, 'session-1');
      await flush();
      const tree = hooks.render(component, 'session-1');
      const texts = treeTexts(tree);
      const titles = treeTitles(tree);
      assert.ok(texts.includes('-'), `${variant.why} shows -`);
      assert.ok(texts.includes('Freed'), `${variant.why} keeps the Freed label`);
      assert.ok(titles.includes('No CREMATOR count available for this session'),
        `${variant.why} names the count unavailable`);
      assert.equal(titles.some((title) => title.includes('bytes freed')), false,
        `${variant.why} states no net figure`);
      assert.equal(texts.includes('880 B') || texts.includes('1.5 KB'), false,
        `${variant.why} shows no payload display`);
      const lastData = hooks.calls.filter((call) => call.index === 0).pop().value;
      assert.equal(lastData, null, `${variant.why} stores no figure`);
    }
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

function noteNodes(tree) {
  const notes = [];
  (function walk(node) {
    if (!node || typeof node === 'string') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props && node.props.role === 'note') notes.push(node);
    walk(node.children);
  })(tree);
  return notes;
}

test('ISSUE-1198 P2-A: readPolicyPayload keeps server counts on a rounded 0.675 bar', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = () => Promise.resolve(okJson(policyPayload({
    windowTokens: 200000,
    policy: { t1TriggerRatio: 0.675, t2PostPassRatio: 0.675, tierLineRatio: 0.675 },
    effective: {
      enabled: true,
      t1TriggerRatio: 0.675,
      t2PostPassRatio: 0.675,
      tierLineRatio: 0.675,
      t1Tokens: 135000,
      t2Tokens: 135001,
      t3Tokens: 135000,
    },
    t1BarTokens: 135000,
  })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?exact-tokens=payload', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const t1 = findRange(tree, 'T1 auto cremate every new >');
    const t2 = findRange(tree, 'T2 queue a fold at the compaction point if post T1 total >');
    const t3 = findRange(tree, 'T3 compact if post T2 total >');
    assert.equal(t1.props.value, '68');
    assert.equal(t2.props.value, '68');
    assert.equal(t3.props.value, '68');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('68% (135k)'),
      'stored T1 shows the server 135,000 count, not a rounded 68% of the window');
    assert.ok(treeTexts(findLabel(tree, 'T2 queue a fold at the compaction point if post T1 total >')).includes('68% (135k)'),
      'T2 keeps the server 135,001 count at the rounded bar');
    assert.ok(treeTexts(findLabel(tree, 'T3 compact if post T2 total >')).includes('68% (135k)'),
      'T3 shows the server 135,000 line, not a rounded 68% of the window');
    const titles = treeTitles(tree);
    assert.ok(titles.includes('T1 auto cremate every new > 68% (135,000 tokens)'));
    assert.ok(titles.includes('T2 queue a fold at the compaction point if post T1 total > 68% (135,001 tokens)'));
    assert.ok(titles.some(title => title.includes('T3 compact if post T2 total > 68% (135,000 tokens)')));
  } finally {
    globalThis.fetch = savedFetch;
    delete globalThis.window;
  }
});

test('ISSUE-1198: the dock renders the Chinese tier set when navigator.language starts with zh', async () => {
  globalThis.window = { navigator: { language: 'zh-CN' } };
  const hooks = hookHarness();
  const component = await loadCounterPlugin('?locale=zh', hooks.React);
  hooks.seed(1, true);
  hooks.seed(2, { left: 10, bottom: 10 });
  hooks.seed(5, panelView());
  hooks.seed(6, panelDraft());
  const tree = hooks.render(component, 'session-1');
  try {
    const t1 = treeTexts(findLabel(tree, '增量每 >'));
    assert.deepEqual(t1.slice(0, 3), ['增量每 >', '25% (100k)', '时触发 T1 自动焚化']);
    assert.equal(`${t1[0]} ${t1[1]}${t1[2]}`, '增量每 > 25% (100k)时触发 T1 自动焚化');
    const texts = treeTexts(tree);
    assert.ok(texts.includes('当T1结果 >'));
    assert.ok(texts.includes('时排队，到压缩点再折叠古早内容'));
    assert.ok(texts.includes('当T2结果 >'));
    assert.ok(texts.includes('时触发 T3 压缩古早内容'));
  } finally {
    delete globalThis.window;
  }
});

test('ISSUE-1198: one note node per tier survives repeated T2 warning steps', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = {
    __ModuleLoader__: { load() {} },
  };
  globalThis.fetch = () => Promise.resolve(okJson(policyPayload()));
  const hooks = hookHarness();
  const component = await loadCounterPlugin('?warning=steps', hooks.React);
  hooks.seed(1, true);
  hooks.seed(2, { left: 10, bottom: 10 });
  hooks.seed(5, panelView({ t2: 45, t3: 45 }));
  hooks.seed(6, panelDraft({ t2: 45, t3: 45 }));
  let tree = hooks.render(component, 'session-1');
  try {
    const notes = noteNodes(tree);
    assert.equal(notes.length, 3, 'one note node per tier, mounted once');
    for (const note of notes) {
      assert.equal(note.props.key, 'warning');
      assert.equal(note.props.role, 'note');
    }
    assert.equal(notes[0].props.hidden, true, 'T1 has no warning above 40');
    assert.equal(treeTexts(notes[0]).join(''), '');
    assert.equal(notes[1].props.hidden, false, 'T2 warning visible above 40');
    assert.equal(notes[2].props.hidden, false, 'T3 warning visible above 40');
    const t2Warning = treeTexts(notes[1]).join('');
    const t3Warning = treeTexts(notes[2]).join('');
    assert.match(t2Warning, /^Setting T2 bar too high/u);
    assert.match(t3Warning, /^T3 will still try to hijack compaction/u);

    for (const value of [41, 42, 43]) {
      hooks.seed(5, panelView({ t2: value, t3: value }));
      hooks.seed(6, panelDraft({ t2: value, t3: value }));
      tree = hooks.render(component, 'session-1');
      const stepped = noteNodes(tree);
      assert.equal(stepped.length, 3, 'a warning step does not mount another note node');
      for (const note of stepped) {
        assert.equal(note.props.key, 'warning', 'the same keyed warning node for every tier');
        assert.equal(note.props.role, 'note');
      }
      assert.equal(stepped[0].props.hidden, true, 'T1 stays hidden');
      assert.equal(treeTexts(stepped[0]).join(''), '', 'T1 text stays empty');
      assert.equal(stepped[1].props.hidden, false, 'T2 warning stays visible above 40');
      assert.equal(stepped[2].props.hidden, false, 'T3 warning stays visible above 40');
      assert.equal(treeTexts(stepped[1]).join(''), t2Warning, 'T2 warning text is unchanged');
      assert.equal(treeTexts(stepped[2]).join(''), t3Warning, 'T3 warning text is unchanged');
      assert.equal(findRange(tree, 'T2 queue a fold at the compaction point if post T1 total >').props.value, String(value));
      assert.equal(findRange(tree, 'T3 compact if post T2 total >').props.value, String(value));
    }

    hooks.seed(5, panelView({ t2: 40, t3: 40 }));
    hooks.seed(6, panelDraft({ t2: 40, t3: 40 }));
    tree = hooks.render(component, 'session-1');
    const calm = noteNodes(tree);
    assert.equal(calm.length, 3, 'all three note nodes survive at 40');
    for (const note of calm) {
      assert.equal(note.props.key, 'warning');
      assert.equal(note.props.role, 'note');
      assert.equal(note.props.hidden, true, 'at exactly 40 every warning hides');
      assert.equal(treeTexts(note).join(''), '');
    }

    hooks.seed(5, panelView({ t2: 5, t3: 5 }));
    hooks.seed(6, panelDraft({ t2: 5, t3: 5 }));
    tree = hooks.render(component, 'session-1');
    const cold = noteNodes(tree);
    assert.equal(cold.length, 3, 'all three note nodes survive below 40');
    for (const note of cold) {
      assert.equal(note.props.key, 'warning');
      assert.equal(note.props.role, 'note');
      assert.equal(note.props.hidden, true, 'below 40 every warning stays hidden');
    }
  } finally {
    globalThis.fetch = savedFetch;
    delete globalThis.window;
  }
});

function pairHarness() {
  const stores = new Map();
  let owner = null;
  const storeOf = (component) => {
    let store = stores.get(component);
    if (store === undefined) {
      store = { states: [], refs: [], effects: [], stateAt: 0, refAt: 0, effectAt: 0 };
      stores.set(component, store);
    }
    return store;
  };
  const React = {
    createElement(type, props) {
      return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) };
    },
    useState(initial) {
      const store = storeOf(owner);
      const at = store.stateAt++;
      if (!(at in store.states)) store.states[at] = initial;
      return [store.states[at], (next) => {
        store.states[at] = typeof next === 'function' ? next(store.states[at]) : next;
      }];
    },
    useEffect(run, deps) {
      const store = storeOf(owner);
      const at = store.effectAt++;
      const previous = store.effects[at];
      const changed = previous === undefined || !deps || previous.deps === null
        || deps.length !== previous.deps.length
        || deps.some((value, index) => value !== previous.deps[index]);
      if (changed && previous && typeof previous.cleanup === 'function') previous.cleanup();
      if (changed) store.effects[at] = { deps: deps ? Array.from(deps) : null, cleanup: run() };
    },
    useRef(initial) {
      const store = storeOf(owner);
      const at = store.refAt++;
      if (!(at in store.refs)) store.refs[at] = { current: initial };
      return store.refs[at];
    },
  };
  return {
    React,
    seed(component, at, value) { storeOf(component).states[at] = value; },
    render(component, props) {
      const store = storeOf(component);
      store.stateAt = 0;
      store.refAt = 0;
      store.effectAt = 0;
      const previous = owner;
      owner = component;
      try { return component(props); } finally { owner = previous; }
    },
  };
}

test('ISSUE-1264: a save in flight refuses a page reset, and the page shows the write that landed', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  let pageReads = 0;
  const defaultsAnswer = (record) => ({
    windowTokens: 400000, tiered: true, policy: {}, defaults: {},
    allSessions: record,
    effective: {
      enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
      t2PostPassRatio: 0.6, t2Tokens: 240000, tierLineRatio: 0.4, t3Tokens: 160000,
    },
  });
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    navigator: { language: 'en' },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).includes('defaults=1')) {
      pageReads += 1;
      return Promise.resolve(okJson(defaultsAnswer(pageReads === 1
        ? { t1Percent: 60, t2Percent: 60, t3Percent: 40 }
        : { t1Percent: 37, t2Percent: 44, t3Percent: 40 })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = pairHarness();
    const loaded = [];
    globalThis.window.__ModuleLoader__ = { load(entry) { loaded.push(entry); } };
    await import('../dist/client.js?defaults-gate=one');
    const plugin = loaded[0].factory((id) => {
      if (id === 'react') return hooks.React;
      throw new Error('not provided: ' + id);
    });
    const components = [];
    plugin.apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { components.push({ options, component }); return () => {}; },
      },
    });
    const dockEntry = components.find((entry) => entry.options.name === 'conversation.composer.dock');
    const pageEntry = components.find((entry) => entry.options.name === 'plugins.row.config');
    assert.ok(dockEntry, 'the popover registered');
    assert.ok(pageEntry, 'the page registered');
    const dock = dockEntry.component;
    const page = pageEntry.component;

    hooks.seed(dock, 1, true);
    hooks.seed(dock, 2, { left: 10, bottom: 10 });
    hooks.seed(dock, 5, panelView());
    hooks.seed(dock, 6, panelDraft());
    const dockTree = hooks.render(dock, { sessionId: 'session-1' });
    await flush();
    findButton(dockTree, 'Save current settings as all sessions default').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the save is the one write in flight');
    assert.deepEqual(puts[0].body, { saveAsDefault: true });

    const form = {
      state: {
        status: 'ready',
        value: { sessionDefaults: { t1Percent: 60, t2Percent: 60, t3Percent: 40 } },
        revision: 4,
      },
      mutate: async () => true,
    };
    const pageProps = { view: 'page', form };
    const pageTree = hooks.render(page, pageProps);
    await flush();
    assert.equal(pageReads, 1, 'the page read the values on open');
    assert.ok(treeTexts(pageTree).includes('60%'), 'the page draws the row it was handed');
    findButton(pageTree, 'Reset to default').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the reset starts no second write: one defaults write at a time');
    assert.ok(treeTexts(hooks.render(page, pageProps))
      .some((text) => typeof text === 'string' && /another defaults write is still in flight/u.test(text)),
    'the page says why it did not write');

    puts[0].request.resolve(okJson({
      ...policyPayload(),
      savedAsDefault: { enabled: true, t1Percent: 37, t2Percent: 60, t3Percent: 40 },
    }));
    await flush();
    assert.equal(pageReads, 2, 'the page read the defaults again after the write landed');
    const landed = treeTexts(hooks.render(page, pageProps));
    const t1At = landed.indexOf('T1 auto cremate every new >');
    assert.equal(landed[t1At + 1], '37% (148k)',
      'the page shows the percent and the count the write left');
    assert.notEqual(landed[t1At + 1], '60% (240k)', 'the pre-write T1 is gone');

    const notes = [];
    (function visit(node) {
      if (node === null || node === undefined || typeof node === 'string') return;
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (node.props && node.props.role === 'status') notes.push(node);
      visit(node.children);
    })(hooks.render(page, pageProps));
    assert.deepEqual(notes.map(node => treeTexts(node)), [],
      "the held reset's note is cleared when the write it waited for lands");
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
    delete globalThis.window;
  }
});

test('ISSUE-1264: a refused neighbour frees the held page reset with that write\'s own words', async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const puts = [];
  let pageReads = 0;
  const defaultsAnswer = (record) => ({
    windowTokens: 400000, tiered: true, policy: {}, defaults: {},
    allSessions: record,
    effective: {
      enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
      t2PostPassRatio: 0.6, t2Tokens: 240000, tierLineRatio: 0.4, t3Tokens: 160000,
    },
  });
  const timers = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    navigator: { language: 'en' },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const request = deferred();
      puts.push({ body: JSON.parse(init.body), request });
      return request.promise;
    }
    if (String(url).includes('defaults=1')) {
      pageReads += 1;
      return Promise.resolve(okJson(defaultsAnswer({
        t1Percent: 60, t2Percent: 60, t3Percent: 40,
      })));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = pairHarness();
    const loaded = [];
    globalThis.window.__ModuleLoader__ = { load(entry) { loaded.push(entry); } };
    await import('../dist/client.js?defaults-gate=refused');
    const plugin = loaded[0].factory((id) => {
      if (id === 'react') return hooks.React;
      throw new Error('not provided: ' + id);
    });
    const components = [];
    plugin.apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { components.push({ options, component }); return () => {}; },
      },
    });
    const dockEntry = components.find((entry) => entry.options.name === 'conversation.composer.dock');
    const pageEntry = components.find((entry) => entry.options.name === 'plugins.row.config');
    assert.ok(dockEntry, 'the popover registered');
    assert.ok(pageEntry, 'the page registered');
    const dock = dockEntry.component;
    const page = pageEntry.component;

    hooks.seed(dock, 1, true);
    hooks.seed(dock, 2, { left: 10, bottom: 10 });
    hooks.seed(dock, 5, panelView());
    hooks.seed(dock, 6, panelDraft());
    const dockTree = hooks.render(dock, { sessionId: 'session-1' });
    await flush();
    findButton(dockTree, 'Save current settings as all sessions default').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the save is the one write in flight');

    const form = {
      state: {
        status: 'ready',
        value: { sessionDefaults: { t1Percent: 60, t2Percent: 60, t3Percent: 40 } },
        revision: 4,
      },
      mutate: async () => true,
    };
    const pageProps = { view: 'page', form };
    hooks.render(page, pageProps);
    await flush();
    assert.equal(pageReads, 1, 'the page read the values on open');
    findButton(hooks.render(page, pageProps), 'Reset to default').props.onClick();
    await flush();
    assert.equal(puts.length, 1, 'the held reset starts no second write');

    puts[0].request.resolve({
      ok: false, status: 400, json: async () => ({ error: 'the record was locked' }),
    });
    await flush();
    assert.equal(pageReads, 1, 'a write that did not land is not read again');
    const held = treeTexts(hooks.render(page, pageProps))
      .filter((text) => typeof text === 'string');
    assert.ok(held.some((text) =>
      /Not reset: the defaults write this page waited for did not land/u.test(text)),
    'the page says the write it waited for did not land');
    assert.ok(held.some((text) => /Not saved as default: the record was locked/u.test(text)),
      'the page carries the refused write\'s own words');

    findButton(hooks.render(page, pageProps), 'Reset to default').props.onClick();
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the page can reset once the refused write is over');
    assert.deepEqual(puts[1].body, { resetDefaults: true });
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
    delete globalThis.window;
  }
});

const MODEL_SWITCH = 'differentiate settings for different models';
const MODEL_OVERRIDE = "subagents always inherit parent session's settings";
const MODEL_ROW = 'The host names no models; the record is edited in the file.';
const PER_MODEL_CONTROLS = ['Model', 'Auto cremate for this model',
  'T1 trigger size for this model', 'or tokens'];

function modelPayload(modelSettings, overrides = {}) {
  return policyPayload({
    sessionId: 'session-1',
    modelSettings,
    modelKeys: ['p/m', 'p/other'],
    modelKey: 'p/m',
    settingsSource: 'session',
    settingsLayer: 'model',
    settingsStatus: "In force: this model's entry",
    ...overrides,
  });
}

function policyAnswer(payload) {
  return (url) => Promise.resolve(okJson(String(url).startsWith('/cremator/cremated')
    ? { netBytes: 0, display: '0 B' } : payload));
}

const checkboxIn = (tree, label) => findNode(findLabel(tree, label),
  (node) => node.type === 'input' && node.props.type === 'checkbox');

test('ISSUE-1414: the popover shows no per-model controls', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  try {
    globalThis.fetch = policyAnswer(modelPayload({
      differentiateModels: true, subagentsInheritParent: true,
      models: { 'p/m': { t1Percent: 25 } },
    }));
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?model-gone=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const texts = treeTexts(tree);
    assert.equal(texts.includes('Model settings'), false,
      'the popover names no Model settings block');
    assert.equal(texts.includes(MODEL_SWITCH), false, 'the switch is gone');
    assert.equal(texts.includes(MODEL_OVERRIDE), false, 'the override is gone');
    for (const control of PER_MODEL_CONTROLS) {
      assert.equal(texts.includes(control), false, 'no ' + control + ' row');
    }
    assert.equal(findNode(tree, (node) => node.type === 'select'), null,
      'no model dropdown anywhere in the popover');
    assert.equal(findNode(tree, (node) =>
      node.type === 'input' && node.props.type === 'number'), null,
      'no token count input anywhere in the popover');
    assert.ok(texts.includes('Save current settings as all sessions default'),
      'the defaults item stays');
    assert.ok(findButton(tree, 'Reset'), 'the reset stays');
    assert.ok(findRange(tree, 'T1 auto cremate every new >'), 'the session T1 row stays');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1414: the config page writes the per-model record the popover wrote', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  let pageReads = 0;
  const recordOn = {
    differentiateModels: true, subagentsInheritParent: true,
    models: { 'p/m': { t1Percent: 25 } },
  };
  const recordOff = { differentiateModels: false, subagentsInheritParent: false, models: {} };
  const defaultsAnswer = (modelSettings) => ({
    windowTokens: 400000, tiered: true, policy: {}, defaults: {},
    allSessions: {},
    effective: {
      enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
      t2PostPassRatio: 0.6, t2Tokens: 240000, tierLineRatio: 0.4, t3Tokens: 160000,
    },
    modelSettings,
    modelKeys: ['p/m', 'p/other'],
  });
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    navigator: { language: 'en' },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      puts.push({ url: String(url), body: JSON.parse(init.body) });
      const next = puts.length === 1 ? recordOn : recordOff;
      return Promise.resolve(okJson(defaultsAnswer(next)));
    }
    if (String(url).includes('defaults=1')) {
      pageReads += 1;
      return Promise.resolve(okJson(defaultsAnswer(recordOff)));
    }
    return Promise.resolve(okJson(policyPayload()));
  };
  try {
    const hooks = pairHarness();
    const loaded = [];
    globalThis.window.__ModuleLoader__ = { load(entry) { loaded.push(entry); } };
    await import('../dist/client.js?model-page=one');
    const plugin = loaded[0].factory((id) => {
      if (id === 'react') return hooks.React;
      throw new Error('not provided: ' + id);
    });
    const components = [];
    plugin.apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { components.push({ options, component }); return () => {}; },
      },
    });
    const pageEntry = components.find((entry) => entry.options.name === 'plugins.row.config');
    assert.ok(pageEntry, 'the page registered');
    const page = pageEntry.component;
    const pageProps = { view: 'page', form: {
      state: { status: 'ready', value: { sessionDefaults: {} }, revision: 1 },
      mutate: async () => true,
    } };
    hooks.render(page, pageProps);
    await flush();
    assert.equal(pageReads, 1, 'the page read the values on open');
    let tree = hooks.render(page, pageProps);
    const texts = treeTexts(tree);
    assert.ok(texts.includes('Model settings'), 'the block is on the page');
    assert.ok(texts.includes(MODEL_SWITCH), 'the switch is on the page');
    assert.ok(texts.includes(MODEL_OVERRIDE), 'the override is on the page');
    assert.equal(checkboxIn(tree, MODEL_SWITCH)?.props.checked, false,
      'the switch draws the record the read carried');
    assert.equal(checkboxIn(tree, MODEL_OVERRIDE)?.props.checked, false,
      'the override draws the record the read carried');
    assert.equal(findNode(tree, (node) => node.type === 'select'), null,
      'off: no dropdown yet');
    checkboxIn(tree, MODEL_SWITCH).props.onChange({ target: { checked: true } });
    assert.equal(puts.length, 0, 'the write waits in its debounce window');
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 1, 'one PUT for the switch');
    assert.ok(puts[0].url.startsWith('/cremator/policy') && !puts[0].url.includes('session='),
      'the write names no session');
    assert.deepEqual(puts[0].body, { modelSettings: { differentiateModels: true, subagentsInheritParent: false, models: {} } },
      'the body is the whole record, as the popover built it');
    tree = hooks.render(page, pageProps);
    assert.equal(checkboxIn(hooks.render(page, pageProps), MODEL_SWITCH)?.props.checked, true,
      'the answer moved the switch');
    const on = treeTexts(hooks.render(page, pageProps));
    for (const control of PER_MODEL_CONTROLS) {
      assert.ok(on.includes(control), 'on: ' + control + ' is on the page');
    }
    const select = findNode(hooks.render(page, pageProps), (node) => node.type === 'select');
    assert.deepEqual(treeTexts(select), ['p/m', 'p/other'], 'the dropdown holds the models the route answered');
    select.props.onChange({ target: { value: 'p/other' } });
    checkboxIn(hooks.render(page, pageProps), 'Auto cremate for this model')
      .props.onChange({ target: { checked: false } });
    runLatestTimer(timers);
    await flush();
    assert.equal(puts.length, 2, 'the per-model switch wrote once');
    assert.deepEqual(puts[1].body, {
      modelSettings: {
        differentiateModels: true, subagentsInheritParent: true,
        models: { 'p/m': { t1Percent: 25 }, 'p/other': { enabled: false } },
      },
    }, 'the entry is written beside the ones the record already held');
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
    delete globalThis.window;
  }
});

test('ISSUE-1414: the page keeps the empty-list sentence so the record stays findable', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  try {
    globalThis.fetch = (url) => Promise.resolve(okJson(String(url).includes('defaults=1')
      ? {
        windowTokens: 400000, tiered: true, policy: {}, defaults: {}, allSessions: {},
        effective: { enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.6, tierLineRatio: 0.4 },
        modelSettings: { differentiateModels: true, subagentsInheritParent: false, models: {} },
        modelKeys: [],
      }
      : policyPayload()));
    const hooks = pairHarness();
    const loaded = [];
    globalThis.window.__ModuleLoader__ = { load(entry) { loaded.push(entry); } };
    await import('../dist/client.js?model-page=empty');
    const plugin = loaded[0].factory((id) => {
      if (id === 'react') return hooks.React;
      throw new Error('not provided: ' + id);
    });
    const components = [];
    plugin.apply({
      slots: {
        inject(name, activate) { activate(); },
        register(options, component) { components.push({ options, component }); return () => {}; },
      },
    });
    const page = components.find((entry) => entry.options.name === 'plugins.row.config').component;
    hooks.render(page, { view: 'page', form: {
      state: { status: 'ready', value: { sessionDefaults: {} }, revision: 1 },
      mutate: async () => true,
    } });
    await flush();
    const texts = treeTexts(hooks.render(page, { view: 'page', form: {
      state: { status: 'ready', value: { sessionDefaults: {} }, revision: 1 },
      mutate: async () => true,
    } }));
    assert.ok(texts.includes(MODEL_ROW), 'the sentence says where the record is edited');
    const select = findNode(hooks.render(page, { view: 'page', form: {
      state: { status: 'ready', value: { sessionDefaults: {} }, revision: 1 },
      mutate: async () => true,
    } }), (node) => node.type === 'select');
    assert.equal(select.props.disabled, true, 'the dropdown is disabled');
    assert.deepEqual(treeTexts(select), ['the host names no models'], 'its one row says why');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

runSuite("test/client-entry.test.mjs");

test('ADR-0129: the popover names the armed fold, its point, and the option', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const payloadFor = (trigger, effective) => (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({ windowTokens: 400000, trigger, effective })));
  const LABEL = 'stop auto trigger if nearing compaction';
  try {
    globalThis.fetch = payloadFor({
      rebuildBaseline: true, baselineTokens: 250000, thresholdTokens: 100000,
      hostPointTokens: 320000, rearmAt: 300000, rearmCapped: false,
      foldArmed: true, foldAtTokens: 320000, foldAtSource: 'compaction-point',
    }, {
      enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      t3MaxPercent: 70, t3Tokens: 280000, stopAutoTriggerNearCompaction: true,
    });
    const onHooks = hookHarness();
    const onComponent = await loadCounterPlugin('?fold-on=1', onHooks.React);
    onHooks.seed(1, true);
    onHooks.seed(2, { left: 10, bottom: 10 });
    onHooks.render(onComponent, 'session-1');
    await flush();
    const onTree = onHooks.render(onComponent, 'session-1');
    assert.ok(treeTexts(onTree).some((text) =>
      text.includes('Fold due; runs at the compaction point (320,000)')),
    'the row says the fold is due and names the compaction point');
    assert.ok(treeTitles(onTree).some((title) => title.startsWith('The queued T2 fold runs at')
      && title.includes('320,000 tokens')), 'the row carries the point in its tooltip');
    assert.equal(findRange(onTree, LABEL).props.checked, true,
      'the option sits in the panel, ticked, because the route reports it on');

    globalThis.fetch = payloadFor({
      rebuildBaseline: true, baselineTokens: 250000, thresholdTokens: 100000,
      hostPointTokens: 320000, rearmAt: 300000, rearmCapped: false,
      foldArmed: true, foldAtTokens: 300000, foldAtSource: 'next-t1-point',
    }, {
      enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      t3MaxPercent: 70, t3Tokens: 280000, stopAutoTriggerNearCompaction: false,
    });
    const offHooks = hookHarness();
    const offComponent = await loadCounterPlugin('?fold-off=1', offHooks.React);
    offHooks.seed(1, true);
    offHooks.seed(2, { left: 10, bottom: 10 });
    offHooks.render(offComponent, 'session-1');
    await flush();
    const offTree = offHooks.render(offComponent, 'session-1');
    assert.ok(treeTexts(offTree).some((text) =>
      text.includes('Fold due; runs at the next T1 point (300,000)')),
    'off: the row names the next T1 point instead');
    assert.equal(findRange(offTree, LABEL).props.checked, false, 'off: the box is clear');

    globalThis.fetch = payloadFor({
      rebuildBaseline: true, baselineTokens: 250000, thresholdTokens: 100000,
      hostPointTokens: 320000, rearmAt: 300000, rearmCapped: false,
    }, {
      enabled: true, t1TriggerRatio: 0.25, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      t3MaxPercent: 70, t3Tokens: 280000, stopAutoTriggerNearCompaction: true,
    });
    const idleHooks = hookHarness();
    const idleComponent = await loadCounterPlugin('?fold-idle=1', idleHooks.React);
    idleHooks.seed(1, true);
    idleHooks.seed(2, { left: 10, bottom: 10 });
    idleHooks.render(idleComponent, 'session-1');
    await flush();
    assert.equal(treeTexts(idleHooks.render(idleComponent, 'session-1'))
      .some((text) => text.includes('Fold due')), false, 'no fold due, no fold row');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1386: a stood-down tier 1 shows the stand-down row and draws no next fire', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({
        windowTokens: 400000,
        policy: { t1TriggerRatio: 0.25 },
        trigger: {
          rebuildBaseline: false, baselineTokens: 40000, thresholdTokens: 100000,
          hostPointTokens: 320000, hostPointSource: 'documented-defaults',
          rearmAt: 140000, rearmCapped: false,
          stoodDown: true, stoodDownAtTokens: 320000,
          foldArmed: true, foldAtTokens: 320000, foldAtSource: 'compaction-point',
        },
        rearmAt: 140000,
        effective: {
          enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: 280000,
        },
      })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?stood-down=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const texts = treeTexts(hooks.render(component, 'session-1'));
    assert.ok(texts.includes('Tier 1 is stood down; the fold runs at the compaction point (320,000)'),
      'the stand-down row renders and names the point the fold runs at');
    assert.equal(texts.some((text) => text.includes('Next T1 fire')), false,
      'a stood-down tier 1 draws no next fire');
    assert.ok(texts.some((text) => text.includes('Fold due; runs at the compaction point (320,000)')),
      'the fold row is as before');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1394: a stood-down tier 1 with the option off promises no fold', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({
        windowTokens: 500000,
        policy: { t1TriggerRatio: 0.12 },
        trigger: {
          rebuildBaseline: false, baselineTokens: 120000, thresholdTokens: 60000,
          hostPointTokens: 350000, hostPointSource: 'documented-defaults',
          rearmAt: 180000, rearmCapped: false,
          stoodDown: true,
        },
        rearmAt: 180000,
        effective: {
          enabled: true, t1TriggerRatio: 0.12, t1Tokens: 60000,
          t2PostPassRatio: 0.2, tierLineRatio: 0.2, t3MaxPercent: 70, t3Tokens: 350000,
        },
      })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?stood-held=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const texts = treeTexts(hooks.render(component, 'session-1'));
    assert.ok(texts.includes('Tier 1 is stood down; no fire and no fold until the reading drops below the bar'),
      'the row names the hold and promises neither a fire nor a fold');
    assert.equal(texts.some((text) => text.includes('Next T1 fire')), false,
      'no next fire is drawn');
    assert.equal(texts.some((text) => text.includes('Fold due')), false,
      'no fold row is drawn: the hold blocks the point the fold would run at');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1393/ISSUE-1421: the automatic-off row reads the field the mount writes', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => Promise.resolve(okJson(
    String(url).startsWith('/cremator/cremated')
      ? { netBytes: 0, display: '0 B' }
      : policyPayload({
        windowTokens: 400000,
        policy: { t1TriggerRatio: 0.25 },
        trigger: {
          rebuildBaseline: false, baselineTokens: 40000, thresholdTokens: 100000,
          hostPointTokens: 320000, hostPointSource: 'documented-defaults',
          rearmAt: null, rearmCapped: false,
          stoodDown: true, stoodDownAtTokens: null,
          automaticTriggerOff: true,
        },
        rearmAt: null,
        effective: {
          enabled: false, t1TriggerRatio: 0.25, t1Tokens: 100000,
          t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: 280000,
        },
      })));
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?auto-off=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    const texts = treeTexts(tree);
    assert.ok(texts.includes('Automatic cremate is off'),
      'the row names the state');
    assert.equal(texts.some((text) => text.includes('for this model')), false,
      'the row names no cause it cannot see');
    const titles = treeTitles(tree);
    assert.ok(titles.some((title) => title.includes('Automatic cremate is off, so no'
      + ' automatic pass and no fold run')),
    'the tooltip says what the state means, not which switch left it off');
    assert.equal(titles.some((title) => title.includes('for this model')), false,
      'no tooltip names the model either');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

function windowNotKnownPayload(t1TriggerRatio) {
  return policyPayload({
    windowTokens: null,
    t1BarTokens: null,
    policy: t1TriggerRatio === undefined ? {} : { t1TriggerRatio },
    trigger: {
      windowKnown: false, defaultWindowTokens: 200000,
      rebuildBaseline: false, baselineTokens: 40000, thresholdTokens: 100000,
      hostPointTokens: null, rearmAt: 140000, rearmCapped: false,
    },
    rearmAt: 140000,
    effective: {
      enabled: true, t1TriggerRatio: t1TriggerRatio === undefined ? 0.25 : t1TriggerRatio,
      t1Tokens: null, t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: null,
    },
  });
}

test('ADR-0139: while the window is not known the rows show the default window, marked, and no next fire', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const puts = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  globalThis.fetch = (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return Promise.resolve(okJson(windowNotKnownPayload(body.t1TriggerRatio)));
    }
    if (String(url).startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    return Promise.resolve(okJson(windowNotKnownPayload()));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?window-not-known=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    await flush();
    const tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (50k default)'),
      'T1 draws its count on the default window and marks it with the one word');
    assert.ok(treeTexts(findLabel(tree, 'T2 queue a fold at the compaction point if post T1 total >'))
      .includes('45% (90k default)'), 'T2 is drawn on the same default window');
    assert.ok(treeTexts(findLabel(tree, 'T3 compact if post T2 total >')).includes('70% (140k default)'),
      'T3 is drawn on the same default window');
    assert.equal(treeTexts(tree).some((text) => text.includes('Next T1 fire')), false,
      'no next fire is drawn while the window is not known, even when a number for it arrives');

    findRange(tree, 'T1 auto cremate every new >').props.onChange({ target: { value: '60' } });
    assert.equal(timers.filter(Boolean).length, 1, 'the drag schedules its one write');
    runLatestTimer(timers);
    await flush();
    assert.deepEqual(puts, [{ t1TriggerRatio: 0.6 }], 'the drag is written while the window is not known');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

test('ADR-0139: when the window is known the real counts replace the marked ones and no mark stays', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  const loads = [];
  globalThis.window = { __ModuleLoader__: { load() {} } };
  globalThis.fetch = (url) => {
    if (String(url).startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    const next = deferred();
    loads.push(next);
    return next.promise;
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?window-known=1', hooks.React);
    hooks.seed(1, true);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 1, 'opening the dock issues one policy GET');
    loads[0].resolve(okJson(windowNotKnownPayload()));
    await flush();
    let tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >')).includes('25% (50k default)'),
      'before the answer: the default count, marked');

    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    assert.equal(loads.length, 2, 'reopening the dock issues a second policy GET');
    loads[1].resolve(okJson(policyPayload({
      windowTokens: 400000,
      policy: { t1TriggerRatio: 0.25 },
      trigger: {
        rebuildBaseline: false, baselineTokens: 40000, thresholdTokens: 100000,
        hostPointTokens: 320000, rearmAt: 140000, rearmCapped: false,
      },
      rearmAt: 140000,
      effective: {
        enabled: true, t1TriggerRatio: 0.25, t1Tokens: 100000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: 280000,
      },
    })));
    await flush();
    tree = hooks.render(component, 'session-1');
    const tierLabels = ['T1 auto cremate every new >',
      'T2 queue a fold at the compaction point if post T1 total >', 'T3 compact if post T2 total >'];
    assert.ok(treeTexts(findLabel(tree, tierLabels[0])).includes('25% (100k)'),
      'after the answer: the model\'s own count replaces the marked one');
    for (const name of tierLabels) {
      assert.equal(treeTexts(findLabel(tree, name)).some((text) => text.includes('default')), false,
        name + ': no default mark once the window is known');
    }
    assert.equal(treeTexts(tree).some((text) => text.includes('(50k')), false,
      'the marked count is gone');
    assert.ok(treeTexts(tree).some((text) => text.includes('Next T1 fire: 140,000 tokens')),
      'the next-fire line is back');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1387: a tier 1 bar above the window shows the note and names both numbers', { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  globalThis.window = { __ModuleLoader__: { load() {} } };
  const answers = [
    {
      bar: 420000, ratio: 1.4, rearmAt: 210000, rearmCapped: true, percent: 140,
      note: 'T1 bar is above the context window, so automatic tier 1 cannot fire '
        + '(420,000 > window 300,000)'
    },
    { bar: 100000, ratio: 1 / 3, rearmAt: 100000, rearmCapped: false, percent: 33, note: null },
  ];
  try {
    for (const [index, answer] of answers.entries()) {
      globalThis.fetch = (url) => Promise.resolve(okJson(
        String(url).startsWith('/cremator/cremated')
          ? { netBytes: 0, display: '0 B' }
          : policyPayload({
            windowTokens: 300000,
            t1BarTokens: answer.bar,
            policy: { pruneThresholdTokens: answer.bar },
            trigger: {
              rebuildBaseline: false, baselineTokens: null, thresholdTokens: answer.bar,
              hostPointTokens: null, hostPointSource: 'documented-defaults',
              rearmAt: answer.rearmAt, rearmCapped: answer.rearmCapped,
            },
            rearmAt: answer.rearmAt,
            effective: {
              enabled: true, t1TriggerRatio: answer.ratio, t1Tokens: answer.bar,
              t2PostPassRatio: 0.4, t2Tokens: 120001, tierLineRatio: 0.4,
              t3MaxPercent: 99, t3Tokens: 120000,
            },
          })));
      const hooks = hookHarness();
      const component = await loadCounterPlugin('?bar-above-window=' + index, hooks.React);
      hooks.seed(1, true);
      hooks.seed(2, { left: 10, bottom: 10 });
      hooks.render(component, 'session-1');
      await flush();
      const texts = treeTexts(hooks.render(component, 'session-1'));
      const notes = texts.filter((text) => text.includes('T1 bar is above the context window'));
      assert.deepEqual(notes, answer.note === null ? [] : [answer.note],
        'bar ' + answer.bar + ': the note is drawn only for a bar above the window');
      const tree = hooks.render(component, 'session-1');
      assert.ok(treeTexts(findLabel(tree, 'T1 auto cremate every new >'))
        .includes(answer.percent + '% (' + Math.round(answer.bar / 1000) + 'k)'),
      'bar ' + answer.bar + ': the row names the bar\'s own share and count');
      assert.equal(rangeProps(tree, 'T1 auto cremate every new >').value,
        String(answer.percent),
      'bar ' + answer.bar + ': the control starts from the true share, never a clamp');
    }
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
  }
});

test('ISSUE-1379: a poll of a smaller window moves the slider, names the reset once, and keeps it while open',
  { timeout: 10_000 }, async () => {
  const savedFetch = globalThis.fetch;
  const savedClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const polls = [];
  const urls = [];
  globalThis.window = {
    __ModuleLoader__: { load() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
    setInterval(fn) { polls.push(fn); return polls.length; },
    clearInterval() {},
  };
  globalThis.clearTimeout = globalThis.window.clearTimeout;
  const reset = 'Reset the T1 bar to the default: 300000 tokens is above the context window 200000.';
  let reads = 0;
  globalThis.fetch = (url) => {
    urls.push(String(url));
    if (String(url).startsWith('/cremator/cremated')) {
      return Promise.resolve(okJson({ netBytes: 0, display: '0 B' }));
    }
    reads += 1;
    return Promise.resolve(okJson(reads === 1 ? policyPayload({
      windowTokens: 400_000,
      policy: { pruneThresholdTokens: 300_000 },
      effective: { enabled: true, t1TriggerRatio: 0.75, t1Tokens: 300_000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: 280_000 },
    }) : policyPayload({
      windowTokens: 200_000,
      policy: {},
      ...(reads === 2 ? { resets: [reset] } : {}),
      effective: { enabled: true, t1TriggerRatio: 0.25, t1Tokens: 50_000,
        t2PostPassRatio: 0.45, tierLineRatio: 0.7, t3MaxPercent: 70, t3Tokens: 140_000 },
    })));
  };
  try {
    const hooks = hookHarness();
    const component = await loadCounterPlugin('?window-poll=1', hooks.React);
    hooks.seed(1, false);
    hooks.seed(2, { left: 10, bottom: 10 });
    hooks.seed(5, panelView({ windowTokens: 400_000, t1: 75, t3: 70, t3Max: 70 }));
    hooks.seed(6, panelDraft({ t1: 75, t3: 70 }));
    let tree = hooks.render(component, 'session-1');
    const open = dockButton(tree);
    assert.ok(open, 'the dock offers the open control');
    open.props.onClick();
    tree = hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(rangeProps(tree, 'T1 auto cremate every new >').value, '75',
      'the open read draws the bar as 75% of the 400,000 window');
    assert.ok(polls.length >= 1, 'the open panel schedules a poll');
    assert.equal(urls.filter((url) => url.includes('open=1')).length, 1,
      'only the open read asks for the model list');

    polls[polls.length - 1]();
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(rangeProps(tree, 'T1 auto cremate every new >').value, '25',
      'the poll rebuilds the draft from the 200,000 window, not the old 75%');
    assert.ok(treeTexts(tree).includes(reset), 'the status lane names the reset');
    assert.equal(urls[urls.length - 1].includes('open=1'), false,
      'a later poll is not a second open');

    polls[polls.length - 1]();
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.ok(treeTexts(tree).includes(reset), 'a poll cannot erase the lane');
    hooks.seed(1, false);
    hooks.render(component, 'session-1');
    hooks.seed(1, true);
    hooks.render(component, 'session-1');
    await flush();
    tree = hooks.render(component, 'session-1');
    assert.equal(treeTexts(tree).includes(reset), false,
      'a reopened popover does not repeat a spent reset');
  } finally {
    delete globalThis.window;
    globalThis.fetch = savedFetch;
    globalThis.clearTimeout = savedClearTimeout;
  }
});

