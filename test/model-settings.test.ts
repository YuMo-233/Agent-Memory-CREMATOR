import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession,
} from '../src/plugin.js';
import {
  createRacoonsMount, resolvePluginConfig, resolveStorage,
} from '../src/plugin.js';
import {
  EMPTY_MODEL_SETTINGS, boundarySettingsOf, readModelSettings, settingsLayerOf,
  triggerOverridesOf,
} from '../src/session-policy.js';

test('the switch off answers today\'s numbers byte for byte', () => {
  const record = { differentiateModels: false, subagentsInheritParent: false, models: {
    'p/m': { enabled: false, t1Percent: 70 } } };
  const plain = triggerOverridesOf({}, 400_000, { t1TriggerRatio: 0.3 });
  assert.deepEqual(boundarySettingsOf({ session: { policy: {}, modelKey: 'p/m' }, parent: null,
    windowTokens: 400_000, defaults: { t1TriggerRatio: 0.3 }, modelSettings: record }), plain,
  'the switch off names no model entry, so the chain from the file and the defaults is exactly what it was');
});

test('the switch on answers the model entry\'s numbers', () => {
  const record = { differentiateModels: true, subagentsInheritParent: false, models: {
    'p/m': { enabled: false, t1Percent: 30 } } };
  assert.deepEqual(boundarySettingsOf({ session: { policy: {}, modelKey: 'p/m' }, parent: null,
    windowTokens: 400_000, defaults: {}, modelSettings: record }), {
    enabled: false, t1Tokens: 120_000, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: true,
  }, 'the entry sits above the defaults and below the session file: 30% of 400,000 is 120,000');
});

test('an out-of-band or wrongly typed field is dropped and named once', () => {
  const dropped: string[] = [];
  const record = readModelSettings({ differentiateModels: true, subagentsInheritParent: 'yes',
    models: { 'p/m': { enabled: false, t1Percent: 150, t1Tokens: 1.5 } },
    extra: true }, field => dropped.push(field));
  assert.deepEqual(record, { differentiateModels: true, subagentsInheritParent: false,
    models: { 'p/m': { enabled: false } } },
  'the wrong fields are dropped, never clamped, while enabled and the switches keep answering');
  assert.deepEqual(dropped, ['extra', 'subagentsInheritParent', 'models.p/m.t1Percent',
    'models.p/m.t1Tokens'], 'every refused field is named once');
});

test('a count above the window drops that size alone; the off switch stays in force', () => {
  const refused: string[] = [];
  const record = { differentiateModels: true, subagentsInheritParent: false, models: {
    'p/m': { enabled: false, t1Tokens: 90_000 } } };
  assert.equal(boundarySettingsOf({ session: { policy: {}, modelKey: 'p/m' }, parent: null,
    windowTokens: 400_000, defaults: {}, modelSettings: record }).t1Tokens, 90_000,
  'a count inside the window is used as written');
  const refusedSettings = boundarySettingsOf({ session: { policy: {}, modelKey: 'p/m' },
    parent: null, windowTokens: 80_000, defaults: { t1TriggerRatio: 0.5 }, modelSettings: record },
  message => refused.push(message));
  assert.equal(refusedSettings.enabled, false,
    'the entry\'s other fields stay in force, above all its off switch');
  assert.equal(refusedSettings.t1Tokens, 40_000,
    'the refused size falls to the next layer: the all-sessions defaults, 50% of 80,000');
  assert.equal(refused.length, 1, 'the refusal is named once');
  assert.match(refused[0] ?? '', /above its context window 80000/u,
    'the name states both the refused size and the window it exceeds');
});

test('a model absent from the record gets the one chain', () => {
  const record = { differentiateModels: true, subagentsInheritParent: false, models: {
    'p/other': { enabled: false, t1Percent: 20 } } };
  assert.deepEqual(boundarySettingsOf({ session: { policy: {}, modelKey: 'p/m' }, parent: null,
    windowTokens: 400_000, defaults: { t1TriggerRatio: 0.25 }, modelSettings: record }), {
    enabled: true, t1Tokens: 100_000, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: true,
  }, 'a model with no entry is not silenced or refused; it reads the defaults as before');
});

test('the session file wins over the model entry', () => {
  const record = { differentiateModels: true, subagentsInheritParent: false, models: {
    'p/m': { enabled: false, t1Percent: 70 } } };
  assert.deepEqual(boundarySettingsOf({ session: {
    policy: { enabled: true, t1TriggerRatio: 0.2 }, modelKey: 'p/m' }, parent: null,
  windowTokens: 400_000, defaults: {}, modelSettings: record }), {
    enabled: true, t1Tokens: 80_000, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: true,
  }, 'a setting a person made for this session stays in force over the row\'s model entry');
});

test('the override takes the parent\'s settings and off keeps the child\'s own', () => {
  const record = { differentiateModels: true, subagentsInheritParent: true, models: {
    'p/child': { t1Percent: 20 }, 'p/parent': { t1Percent: 50 } } };
  const child = { policy: {}, modelKey: 'p/child' };
  const parent = { policy: { t1TriggerRatio: 0.4 }, modelKey: 'p/parent' };
  assert.equal(boundarySettingsOf({ session: child, parent, windowTokens: 200_000,
    defaults: {}, modelSettings: record }).t1Tokens, 80_000,
  'override on: the parent\'s share resolves against the child\'s own 200,000 window');
  assert.equal(boundarySettingsOf({ session: child, parent: null, windowTokens: 200_000,
    defaults: {}, modelSettings: record }).t1Tokens, 40_000,
  'override off: the child keeps its own model entry');
});

test('the record keeps the other models when one entry is malformed', () => {
  const dropped: string[] = [];
  const record = readModelSettings({ differentiateModels: true, models: {
    'p/ok': { enabled: true, t1Percent: 25 }, 'not-a-pair': { enabled: false },
    'p/bad': 'twenty' } }, field => dropped.push(field));
  assert.deepEqual(Object.keys(record.models), ['p/ok'],
    'a key that is not provider/model and an entry that is not a set of fields are dropped');
  assert.deepEqual(dropped, ['models.not-a-pair', 'models.p/bad']);
  assert.deepEqual(record.models['p/ok'], { enabled: true, t1Percent: 25 });
});

test('the status layer names session, model, defaults or a mix', () => {
  assert.equal(settingsLayerOf({ t1TriggerRatio: 0.2 }, { enabled: false }), 'mixed');
  assert.equal(settingsLayerOf({}, { enabled: false }), 'mixed',
    'an entry naming only the switch leaves the size and the tiers to the defaults');
  assert.equal(settingsLayerOf({ enabled: true, t1TriggerRatio: 0.2, t2PostPassRatio: 0.4,
    tierLineRatio: 0.4, stopAutoTriggerNearCompaction: true }, null), 'session');
  assert.equal(settingsLayerOf({}, null), 'defaults');
  assert.deepEqual(EMPTY_MODEL_SETTINGS.models, {}, 'nothing saved is no entry at all');
});


interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    requestHeader: () => ({ config: { provider: ROUTE.provider, model: ROUTE.model } }),
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener: (session: FakeSession, event: DshMountEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

const ROUTE = { provider: 'p', model: 'm' };
const FORGET = '{"keepall":true}';
const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });

function step(session: FakeSession, turn: number, callId: string, body: string): void {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('system/message', { turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text('read the big file')],
    source: { kind: 'user' }, role: 'user', id: `user-${String(turn)}` },
  { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn, step: 1, callId, name: 'read',
    arguments: JSON.stringify({ file_path: `${callId}.txt` }) }).seq;
  session.append('assistant/message', { turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [{ type: 'tool-call', id: callId, name: 'read',
      arguments: JSON.stringify({ file_path: `${callId}.txt` }) }],
    id: `asst-${callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId }, toolCallId: callId,
    content: [text(body)], isError: false, id: `result-${callId}` } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn });
}

function oversizedBody(tag: string): string {
  return `${Array.from({ length: 640 }, (_, index) =>
    `${tag}-${String(index + 1)} ${'x'.repeat(63)}`).join('\n')}\n`;
}

function fakeLlm(): { calls: DshLlmStreamOptions[]; stream(options: DshLlmStreamOptions):
  AsyncIterable<DshLlmChunk> } {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit() {
        yield { type: 'text-delta', index: 0, text: FORGET.slice(0, 5) };
        yield { type: 'text-delta', index: 0, text: FORGET.slice(5) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

test('a refused size is named after an earlier named failure in the same session',
  { timeout: 10000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cremator-refusal-mark-'));
    const root = join(dir, 'root');
    try {
      const events: { kind: string; message?: unknown }[] = [];
      let first = true;
      const settings = { differentiateModels: true, subagentsInheritParent: false,
        models: { 'p/m': { t1Tokens: 300_000 } } };
      const mount = createRacoonsMount({
        config: resolvePluginConfig({ crematorStorageRoot: root, floorBytes: 64,
          barBytes: 64, contextWindowTokens: 200_000 }),
        storage: resolveStorage({ root }, root),
        llm: fakeLlm() as never,
        judgeRoute: ROUTE,
        journal: record => events.push(record),
        readDefaults: () => {
          if (first) {
            first = false;
            throw new Error('an earlier read failed');
          }
          return {};
        },
        readModelSettings: () => settings,
      });
      const session = fakeSession('refusal-after-failure');
      step(session, 1, 'read-1', oversizedBody('a'));
      await mount.runStep(session, { turn: 1, step: 1 });
      step(session, 2, 'read-2', oversizedBody('b'));
      await mount.runStep(session, { turn: 2, step: 1 });
      const rows = events.filter(event => event.kind === 'model-settings-refused');
      assert.equal(rows.length, 1, 'the refusal row is written once, after the earlier failure');
      assert.match(String(rows[0]?.message), /300000 is above its context window 200000/u,
        'and it names the refused size and the window');
    } finally {
      cleanup(dir);
    }
  });
runSuite('test/model-settings.test.ts');

