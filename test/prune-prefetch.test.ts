import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { t1PrefetchTargetsOf } from '@cremator/core';
import { createMainWireCapture } from '../src/main-wire.js';
import { askWire } from '../src/llm-ask.js';
import { forkPrefixFor } from '../src/fork-prefix.js';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession,
  HostCompactionPoint, RacoonsPluginConfig, RebuildHandoff,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';

const ROUTE = { provider: 'p', model: 'm' };
const HOST_MAIN = {
  system: 'MAIN SYSTEM BYTES',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'read the files' }] }],
};

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  readonly surfaceNodes: number[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  let replaceGeneration = 0;
  let contentGeneration = 0;
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() {
      return { nodes: surfaceNodes, replaceGeneration, contentGeneration } as const;
    },
    get log() { return log; },
    get surfaceNodes() { return surfaceNodes; },
    requestHeader: () => ({ config: { provider: ROUTE.provider, model: ROUTE.model } }),
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') {
        surfaceNodes.push(seq);
        contentGeneration += 1;
      } else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
        replaceGeneration += 1;
        contentGeneration += 1;
      }
      const sourceEventSeqs = options['sourceEventSeqs'];
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
        ...sourceEventSeqs === undefined ? {}
          : { sourceEventSeqs: Object.freeze([...(sourceEventSeqs as number[])]) } });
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

const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });

function seedRead(session: FakeSession, params: {
  turn: number; callId: string; target: string; body: string;
}): void {
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: 1 });
  session.append('system/message', { turn: params.turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(params.turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text(`read ${params.target}`)],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` },
  { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn: params.turn, step: 1,
    callId: params.callId, name: 'read',
    arguments: JSON.stringify({ file_path: params.target }) }).seq;
  session.append('assistant/message', { turn: params.turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [text('reading'), { type: 'tool-call', id: params.callId, name: 'read',
      arguments: JSON.stringify({ file_path: params.target }) }],
    id: `asst-${params.callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: params.turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: params.callId }, toolCallId: params.callId,
    content: [text(params.body)], isError: false, id: `result-${params.callId}` } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn: params.turn, step: 1 });
  session.append('turn/end', { turn: params.turn });
}

function seedArgumentsOnly(session: FakeSession): void {
  seedRead(session, { turn: 1, callId: 'c1', target: `${'p'.repeat(96)}.txt`,
    body: 'tiny\n' });
}

function seedLargeResult(session: FakeSession): void {
  seedRead(session, { turn: 1, callId: 'c1', target: 'big.txt',
    body: `${'payload line\n'.repeat(40)}` });
}

function scriptedLlm(answers: readonly string[]): {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
  release(index?: number): void;
} {
  const calls: DshLlmStreamOptions[] = [];
  const releases: Array<() => void> = [];
  return {
    calls,
    stream(options) {
      const index = calls.length;
      calls.push(options);
      return (async function* emit() {
        let release: () => void = () => {};
        const gate = new Promise<void>(resolve => { release = resolve; });
        releases.push(release);
        const signal = options.signal;
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            reject(new Error('aborted'));
          };
          if (signal?.aborted === true) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          void gate.then(() => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        yield { type: 'text-delta', index: 0, text: answers[index] ?? '{}' };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
    release(index = 0) { releases[index]?.(); },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for the prefetch condition');
}

type JournalLine = { kind: string; [field: string]: unknown };
const kinds = (journal: readonly JournalLine[], kind: string): JournalLine[] =>
  journal.filter(line => line.kind === kind);

function prefetchConfig(extra: RacoonsPluginConfig = {}): ReturnType<typeof resolvePluginConfig> {
  return resolvePluginConfig({
    floorBytes: 64, barBytes: 64, contextWindowTokens: 500_000,
    pruneThresholdTokens: 100_000, tieredCompaction: { keepReasoningTurns: 1 },
    pruneAskScope: 'expanded', prunePrefetch: true, prunePrefetchWaitMs: 0, ...extra,
  });
}

function harness(params: {
  readonly id: string;
  readonly answers?: readonly string[];
  readonly config?: ReturnType<typeof resolvePluginConfig>;
  readonly seed?: (session: FakeSession) => void;
  readonly hostCompaction?: (session: DshMountSession,
    fallback: { readonly reading: number | null; readonly windowTokens: number | null })
    => Promise<HostCompactionPoint>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'cremator-prefetch-'));
  const session = fakeSession(params.id);
  params.seed?.(session);
  const journal: JournalLine[] = [];
  const mainWire = createMainWireCapture();
  const llm = scriptedLlm(params.answers ?? ['{"1":{"forgetall":true,"summary":"old arguments"}}']);
  const handoffs = new Map<string, RebuildHandoff>();
  const mount = createRacoonsMount({
    config: params.config ?? prefetchConfig(),
    storage: resolveStorage({ root }, root),
    journal: record => { journal.push(record as unknown as JournalLine); },
    mainWire,
    llm: llm as never,
    judgeRoute: ROUTE,
    rebuildHandoffs: handoffs,
    ...(params.hostCompaction === undefined ? {} : { hostCompaction: params.hostCompaction }),
  });
  session.on((live, event) => mount.observe(live, event));
  return { session, journal, llm, mount, handoffs, root };
}

function mainWireOf(id: string): Record<string, unknown> {
  return { sessionId: id, provider: ROUTE.provider, model: ROUTE.model, ...HOST_MAIN };
}

test('prunePrefetch defaults off at 0.8 and computes the fire and prefetch targets', () => {
  const resolved = resolvePluginConfig({});
  assert.equal(resolved.prunePrefetch, false);
  assert.equal(resolved.prunePrefetchRatio, 0.8);
  assert.equal(resolvePluginConfig({ prunePrefetch: true }).prunePrefetch, true);
  assert.equal(resolved.prunePrefetchWaitMs, 30_000);
  assert.equal(resolvePluginConfig({ prunePrefetchWaitMs: 0 }).prunePrefetchWaitMs, 0);
  assert.equal(resolvePluginConfig({ prunePrefetchWaitMs: 12_000 }).prunePrefetchWaitMs, 12_000);
  assert.throws(() => resolvePluginConfig({ prunePrefetchWaitMs: -1 }), /prunePrefetchWaitMs/);
  assert.throws(() => resolvePluginConfig({ prunePrefetchWaitMs: 1.5 }), /prunePrefetchWaitMs/);
  assert.throws(() => resolvePluginConfig({ prunePrefetchWaitMs: Number.NaN }),
    /prunePrefetchWaitMs/);
  assert.throws(() => resolvePluginConfig({ prunePrefetchWaitMs: Number.POSITIVE_INFINITY }),
    /prunePrefetchWaitMs/);
  assert.throws(() => resolvePluginConfig({ prunePrefetchWaitMs: '30000' as never }),
    /prunePrefetchWaitMs/);
  assert.throws(() => resolvePluginConfig({ prunePrefetchWaitMs: 2_147_483_648 }),
    /prunePrefetchWaitMs/);
  assert.throws(() => resolvePluginConfig(
    { prunePrefetch: false, prunePrefetchWaitMs: -5 }), /prunePrefetchWaitMs/);
  assert.equal(resolvePluginConfig({ prunePrefetch: false }).prunePrefetch, false);
  assert.equal(resolvePluginConfig({ prunePrefetchRatio: 0.5 }).prunePrefetchRatio, 0.5);
  assert.throws(() => resolvePluginConfig({ prunePrefetchRatio: 1 }), /prunePrefetchRatio/);
  assert.throws(() => resolvePluginConfig({ prunePrefetchRatio: 0 }), /prunePrefetchRatio/);
  assert.throws(() => resolvePluginConfig({ prunePrefetch: false, prunePrefetchRatio: 2 }),
    /prunePrefetchRatio/);
  assert.throws(() => resolvePluginConfig({ prunePrefetch: 'yes' as never }), /prunePrefetch/);
  assert.throws(() => resolvePluginConfig(
    { prunePrefetch: 'yes' as never, prunePrefetchRatio: 2 }), /prunePrefetch must be a boolean/);
  assert.deepEqual(t1PrefetchTargetsOf(null, 100_000, 500_000, 200_000, 0.8),
    { fireAt: 100_000, prefetchAt: 80_000 });
  assert.deepEqual(t1PrefetchTargetsOf(120_000, 100_000, 500_000, 200_000, 0.8),
    { fireAt: 220_000, prefetchAt: 200_000 });
  assert.equal(t1PrefetchTargetsOf(null, null, 500_000, null, 0.8), null);
  assert.equal(t1PrefetchTargetsOf(null, 100_000, 500_000, 200_000, 1), null);
});

test('prefetch forks the current context in the background and applies at turn end', async () => {
  const h = harness({ id: 's-prefetch-happy', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';

    const step = await h.mount.runStep(h.session, { turn: 2, step: 1 });
    assert.ok(step !== undefined);
    await waitFor(() => h.llm.calls.length === 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-start').length, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0,
      'the step did not wait for the judge');
    assert.equal(kinds(h.journal, 'prune-apply').length, 0);
    const call = h.llm.calls[0]!;
    assert.equal(call.system, HOST_MAIN.system, 'the fork keeps the main system prompt');
    assert.deepEqual(call.tools, HOST_MAIN.tools, 'the fork keeps the main tools');
    assert.ok(Array.isArray(call.messages) && call.messages.length >= 2,
      'the fork carries the conversation and appends the ask at the end');
    assert.equal(h.handoffs.size, 0);

    await h.mount.runTurnEnd(h.session, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0,
      'turn end does not wait for an in-flight verdict');
    assert.ok((entry.prefetch ?? null) !== null);
    assert.equal(h.handoffs.size, 0);

    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(end.entry.prefetch, null);
    assert.equal(end.entry.pruneRounds, 1);
    assert.equal(end.entry.withheldUnitIds.size, 1);
    const handoff = h.handoffs.get(h.session.id);
    assert.equal(handoff?.verdicts.length, 1);
    assert.equal(handoff?.verdicts[0]?.action, 'forgetall');
    assert.equal(handoff?.removedUnits.size, 1);
    const state = end.entry.pruneTrigger.snapshot();
    assert.equal(state.t1Count, 1, 'the settled prefetch counts as a T1 pass');
    assert.equal(state.lastFireUsage, 82_000,
      'the applied prefetch records its baseline like a fired T1 pass');
    assert.equal(state.baselinePending, true);
    assert.equal(state.baselineReason, 'post-t1');
    assert.ok(forkPrefixFor(h.session.id, {
      system: HOST_MAIN.system, tools: HOST_MAIN.tools,
      messages: [{ role: 'user', text: 'read the files' }],
    }) !== null, 'the prefetch never clobbers the main fork-prefix cache');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a stale prefetch is discarded when the compaction generation or round moved', async () => {
  for (const drift of ['generation', 'round'] as const) {
    const h = harness({ id: `s-prefetch-stale-${drift}`, seed: seedArgumentsOnly });
    try {
      h.mount.observeWire(mainWireOf(h.session.id));
      const entry = await h.mount.sessionFor(h.session.id, h.session);
      entry.billedPromptTokens = 82_000;
      entry.latchBaselineScale = 'host';
      await h.mount.runStep(h.session, { turn: 2, step: 1 });
      await waitFor(() => h.llm.calls.length === 1);
      h.llm.release(0);
      await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
      if (drift === 'generation') entry.compactionGeneration += 1;
      else entry.pruneRounds += 1;
      const end = await h.mount.runTurnEnd(h.session, 2);
      assert.equal(end.entry.prefetch, null);
      const reason = drift === 'generation'
        ? 'compaction-generation-changed' : 'round-changed';
      assert.ok(kinds(h.journal, 'prune-prefetch-discarded')
        .some(line => line['reason'] === reason), `discard is named ${reason}`);
      assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
      assert.equal(h.handoffs.size, 0);
      assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 0);
      assert.equal(end.entry.tableAskFired, false,
        'a discarded prefetch does not consume the one-time table ask');
    } finally {
      await h.mount.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  }
});

test('reaching the fire point cancels an in-flight prefetch and runs the synchronous pass', async () => {
  const h = harness({
    id: 's-prefetch-cancel',
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}', '{"1":{"forgetall":true,"summary":"synchronous"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-start').length, 1);

    entry.billedPromptTokens = 105_000;
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => h.llm.calls.length === 2);
    assert.ok(kinds(h.journal, 'prune-prefetch-cancel')
      .some(line => line['reason'] === 'tier-one-fired'));
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    h.llm.release(1);
    await second;

    assert.equal(entry.prefetch, null);
    assert.equal(entry.pruneRounds, 1, 'the synchronous pass settled the round');
    assert.ok(kinds(h.journal, 'prune-recorded').length >= 1,
      'the synchronous pass recorded its verdicts');
    assert.equal(h.handoffs.get(h.session.id)?.verdicts[0]?.action, 'forgetall');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('prunePrefetch: false keeps the judge on the synchronous path', async () => {
  const h = harness({
    id: 's-prefetch-off',
    config: prefetchConfig({ prunePrefetch: false }),
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(h.llm.calls.length, 0, 'no judge runs below the fire point');
    assert.equal(kinds(h.journal, 'prune-prefetch-start').length, 0);

    entry.billedPromptTokens = 105_000;
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await second;
    assert.equal(kinds(h.journal, 'prune-prefetch-start').length, 0);
    assert.equal(entry.pruneRounds, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a settled prefetch does not start a second pass inside the same baseline', async () => {
  const h = harness({ id: 's-prefetch-once', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
    await h.mount.runTurnEnd(h.session, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);

    // The next reading settles the post-T1 baseline; no second prefetch fires there.
    entry.billedPromptTokens = 85_000;
    await h.mount.runStep(h.session, { turn: 3, step: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(kinds(h.journal, 'prune-prefetch-start').length, 1,
      'the settled pass re-baselined before any second prefetch');
    assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, 85_000);
    assert.equal(entry.pruneTrigger.snapshot().t1Count, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});


test('a prefetch is discarded when a targeted surface node was replaced', async () => {
  const h = harness({ id: 's-prefetch-replaced', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    h.session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read',
      arguments: JSON.stringify({ file_path: `${'q'.repeat(128)}.txt` }) });

    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(end.entry.prefetch, null);
    assert.ok(kinds(h.journal, 'prune-prefetch-discarded')
      .some(line => line['reason'] === 'surface-changed'));
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    assert.equal(end.entry.pruneRounds, 0);
    assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 0);
    assert.equal(h.handoffs.size, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a ready prefetch is committed at the next step safe point without asking again', async () => {
  const h = harness({ id: 's-prefetch-step', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    entry.billedPromptTokens = 85_000;
    const step = await h.mount.runStep(h.session, { turn: 3, step: 1 });
    assert.equal(h.llm.calls.length, 1, 'no second judge ask is sent');
    const applied = kinds(h.journal, 'prune-prefetch-applied');
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.['safePoint'], 'step');
    assert.equal(step.entry.tableAskFired, true,
      'the first-trigger table ask is recorded on commit');
    assert.equal(step.entry.prefetch, null);
    assert.equal(step.entry.pruneRounds, 1);
    assert.equal(step.entry.withheldUnitIds.size, 1);
    assert.equal(step.entry.pruneTrigger.snapshot().t1Count, 1);
    assert.equal(h.handoffs.get(h.session.id)?.verdicts.length, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('t1PrefetchTargetsOf returns null when no prefetch window can fit', () => {
  assert.equal(t1PrefetchTargetsOf(99_999, 1, 500_000, null, 0.8), null);
});


test('a native compaction cancels an in-flight prefetch and releases its window', async () => {
  const h = harness({ id: 's-prefetch-native', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    assert.equal(entry.pruneWindows, 1);
    h.session.append('compaction/start', { reason: 'native' });
    assert.equal(entry.prefetch, null);
    assert.equal(entry.pruneWindows, 0);
    assert.ok(kinds(h.journal, 'prune-prefetch-cancel')
      .some(line => line['reason'] === 'native-compaction'));
    assert.equal(entry.compactionGeneration, 1);
    assert.equal(h.llm.calls[0]?.signal?.aborted, true,
      'the background ask is aborted when compaction starts');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a surface replace after prefetch start is detected as a moved node prefix', async () => {
  const h = harness({ id: 's-prefetch-surface', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    const assistant = h.session.log.find(event => event.type === 'assistant/message');
    assert.ok(assistant !== undefined);
    h.session.append('assistant/message', { turn: 1, step: 1, message: {
      role: 'assistant', source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
      content: [text('reading'), { type: 'tool-call', id: 'c1', name: 'read',
        arguments: JSON.stringify({ file_path: `${'p'.repeat(96)}.txt` }) }],
      id: 'asst-c1' } }, { surfaceOp: { startSeq: assistant.seq, endSeq: assistant.seq } });

    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(end.entry.prefetch, null);
    assert.ok(kinds(h.journal, 'prune-prefetch-discarded')
      .some(line => line['reason'] === 'surface-changed'
        && line['detail'] === 'prefix-moved'));
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    assert.equal(end.entry.pruneRounds, 0);
    assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});


test('new nodes appended after prefetch start do not invalidate the prefetched plan', async () => {
  const h = harness({ id: 's-prefetch-append', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    h.session.append('user/message', { content: [text('later follow-up')],
      source: { kind: 'user' }, role: 'user', id: 'user-later' },
    { surfaceOp: 'append' });
    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-discarded').length, 0);
    assert.equal(end.entry.pruneRounds, 1);
    assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a window or policy change discards a ready prefetch', async () => {
  const h = harness({ id: 's-prefetch-window', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    entry.windowTokens = 200_000;
    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(end.entry.prefetch, null);
    assert.ok(kinds(h.journal, 'prune-prefetch-discarded')
      .some(line => line['reason'] === 'window-or-model-changed'));
    assert.ok(kinds(h.journal, 'prune-plan').length >= 1,
      'discard keeps the diagnostic plan/seed trace');
    assert.equal(end.entry.tableAskFired, false,
      'a discarded prefetch does not consume the first-trigger ask');
    assert.equal(end.entry.pruneRounds, 0);
    assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('record-only enforcement commits the prefetched outcome instead of retrying it', async () => {
  const h = harness({
    id: 's-prefetch-record-only',
    config: prefetchConfig({ enforcement: 'record-only' }),
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-discarded').length, 0,
      'unchanged/rejected record-only result is not treated as an apply failure');
    assert.equal(end.entry.prefetch, null);
    assert.equal(end.entry.prefetchRetryAt ?? null, null);
    assert.equal(end.entry.pruneRounds, 1);
    assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 1);
    assert.equal(end.entry.withheldUnitIds.size, 1);
    const state = end.entry.latchBaselineScale;
    assert.equal(state, 'host');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('prefetch reuses the main thread raw fork prefix and its reasoning settings', async () => {
  const h = harness({ id: 's-prefetch-prefix', seed: seedArgumentsOnly });
  try {
    const target = `${'p'.repeat(96)}.txt`;
    h.mount.observeWire({
      sessionId: h.session.id,
      provider: ROUTE.provider,
      model: ROUTE.model,
      system: HOST_MAIN.system,
      tools: HOST_MAIN.tools,
      reasoningEffort: 'high',
      toolHistory: [{ callId: 'c1', tool: 'read' }],
      messages: [
        { role: 'system', content: [text('system prompt')] },
        { role: 'user', content: [text(`read ${target}`)], rawMarker: 'keep-raw' },
      ],
    });
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    const call = h.llm.calls[0]!;
    const messages = call.messages as unknown as Record<string, unknown>[];
    assert.equal(messages[1]?.['rawMarker'], 'keep-raw',
      'the ask starts from the cached raw main prefix, not a re-projection');
    assert.equal(call.reasoningEffort, 'high');
    assert.deepEqual(call.toolHistory, [{ callId: 'c1', tool: 'read' }]);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a cancel during apply still commits the applied round atomically', async () => {
  const h = harness({
    id: 's-prefetch-cancel-apply',
    config: prefetchConfig({ pruneAskScope: 'results' }),
    seed: seedLargeResult,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    const engine = entry.engine as unknown as {
      process(input: unknown): Promise<unknown>;
    };
    const original = engine.process.bind(engine);
    let markStarted: () => void = () => {};
    let releaseEngine: () => void = () => {};
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseEngine = resolve; });
    engine.process = async input => {
      const kind = (input as { kind?: string }).kind;
      if (kind === 'prune') {
        markStarted();
        await gate;
      }
      return original(input);
    };

    const ending = h.mount.runTurnEnd(h.session, 2);
    await started;
    h.session.append('compaction/start', { reason: 'native' });
    releaseEngine();
    const end = await ending;
    assert.equal(end.entry.prefetch, null);
    const applied = kinds(h.journal, 'prune-prefetch-applied');
    assert.equal(applied.length, 1, 'the applied round is committed, not half-committed');
    assert.equal(applied[0]?.['cancelledDuringApply'], true);
    assert.equal(applied[0]?.['triggerUpdated'], false);
    assert.equal(end.entry.pruneRounds, 1,
      'the engine-touched round advances together with its records');
    assert.equal(end.entry.prefetchRetryAt ?? null, null);
    assert.ok(kinds(h.journal, 'prune-recorded').length >= 1,
      'the buffered prune records are replayed on the committed round');
    assert.ok(kinds(h.journal, 'prune-verdict').length >= 1,
      'the buffered verdicts are replayed on the committed round');
    assert.ok(kinds(h.journal, 'prune-apply').length >= 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-discarded').length, 0);
    const beforeEnd = end.entry.pruneTrigger.snapshot();
    assert.notEqual(beforeEnd.baselineReason, 'cold',
      'releasing the window during compaction/start does not rearm the cold boundary early');
    h.session.append('compaction/end', { reason: 'native' });
    const afterEnd = end.entry.pruneTrigger.snapshot();
    assert.equal(afterEnd.baselinePending, true);
    assert.equal(afterEnd.baselineReason, 'cold',
      'compaction/end applies the deferred cold rearm once');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a synchronous pass waits for an in-flight prefetch apply instead of racing it', async () => {
  const h = harness({
    id: 's-prefetch-busy',
    config: prefetchConfig({ pruneAskScope: 'results' }),
    answers: ['{"1":{"forgetall":true,"summary":"first"}}',
      '{"1":{"forgetall":true,"summary":"second"}}'],
    seed: seedLargeResult,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    const engine = entry.engine as unknown as {
      process(input: unknown): Promise<unknown>;
    };
    const original = engine.process.bind(engine);
    const pruneCalls: number[] = [];
    let markPruneStarted: () => void = () => {};
    let releaseFirst: () => void = () => {};
    const firstStarted = new Promise<void>(resolve => { markPruneStarted = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    engine.process = async input => {
      const kind = (input as { kind?: string }).kind;
      if (kind === 'prune') {
        pruneCalls.push(Date.now());
        if (pruneCalls.length === 1) {
          markPruneStarted();
          await firstGate;
        }
      }
      return original(input);
    };

    const ending = h.mount.runTurnEnd(h.session, 2);
    await firstStarted;
    const manual = h.mount.runPrune(h.session);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(pruneCalls.length, 1, 'the synchronous pass does not start a second apply');
    releaseFirst();
    await ending;
    await waitFor(() => h.llm.calls.length === 2);
    h.llm.release(1);
    await manual;
    assert.equal(entry.pruneRounds, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(pruneCalls.length, 2);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a ready prefetch is applied when the step fires T1 without asking again', async () => {
  const h = harness({
    id: 's-prefetch-fired',
    config: prefetchConfig({
      tieredCompaction: false, pruneAskScope: 'results',
    }),
    answers: ['{"1":{"forgetall":true,"summary":"first"}}',
      '{"1":{"forgetall":true,"summary":"second"}}'],
    seed: seedLargeResult,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
    await h.mount.runTurnEnd(h.session, 2);

    // Consume the post-pass baseline at 190k, then start the next prefetch around 275k.
    entry.billedPromptTokens = 190_000;
    await h.mount.runStep(h.session, { turn: 3, step: 1 });
    entry.billedPromptTokens = 275_000;
    await h.mount.runStep(h.session, { turn: 4, step: 1 });
    await waitFor(() => h.llm.calls.length === 2);
    h.llm.release(1);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 2);

    entry.billedPromptTokens = 295_000;
    await h.mount.runStep(h.session, { turn: 5, step: 1 });
    assert.equal(h.llm.calls.length, 2, 'reading at the fire point reuses the prefetched answer');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-discarded').length, 0);
    assert.equal(entry.pruneRounds, 2);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a synchronous pass waits for a prefetch that has not begun applying yet', async () => {
  const h = harness({
    id: 's-prefetch-preapply',
    config: prefetchConfig({ pruneAskScope: 'results' }),
    answers: ['{"1":{"forgetall":true,"summary":"first"}}',
      '{"1":{"forgetall":true,"summary":"second"}}'],
    seed: seedLargeResult,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    const port = entry.port as unknown as {
      snapshot(): Promise<unknown>;
    };
    const originalSnapshot = port.snapshot.bind(port);
    let markSnapshot: () => void = () => {};
    let releaseSnapshot: () => void = () => {};
    const snapshotStarted = new Promise<void>(resolve => { markSnapshot = resolve; });
    const snapshotGate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
    let blocked = true;
    port.snapshot = async () => {
      if (blocked) {
        blocked = false;
        markSnapshot();
        await snapshotGate;
      }
      return originalSnapshot();
    };

    const ending = h.mount.runTurnEnd(h.session, 2);
    await snapshotStarted;
    const manual = h.mount.runPrune(h.session);
    await waitFor(() => h.llm.calls.length === 2);
    h.llm.release(1);
    releaseSnapshot();
    await ending;
    await manual;
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0,
      'the canceled prefetch never applies after a synchronous pass took over');
    assert.equal(entry.pruneRounds, 1);
    const discards = kinds(h.journal, 'prune-prefetch-discarded');
    assert.equal(discards.length, 1,
      'the stale consume does not log a second discard for the canceled prefetch');
    assert.equal(discards[0]?.['reason'], 'synchronous-pass');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('without a main wire capture the prefetch still sends its own raw seed prefix', async () => {
  const h = harness({
    id: 's-prefetch-local-prefix',
    config: prefetchConfig({ pruneAskScope: 'results' }),
    seed: seedLargeResult,
  });
  try {
    const session = h.session as unknown as {
      deriveEventMessage?: (event: DshMountEvent) => unknown;
      toolHistory?: () => unknown;
    };
    session.deriveEventMessage = event => {
      const data = event.data as { readonly message?: unknown };
      return data.message ?? event.data;
    };
    session.toolHistory = () => [{ callId: 'c1', tool: 'read' }];
    h.session.append('developer/message', { message: { role: 'developer',
      content: [text('developer note')] } }, { surfaceOp: 'append' });
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    const call = h.llm.calls[0]!;
    const messages = call.messages as unknown as Record<string, unknown>[];
    assert.ok(messages.some(message => message['role'] === 'tool'),
      'the raw tool message survives instead of being flattened to a user turn');
    assert.ok(messages.some(message => message['role'] === 'developer'),
      'a raw message dropped from the projected wire still stays in the local prefix');
    assert.deepEqual(call.toolHistory, [{ callId: 'c1', tool: 'read' }]);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('windowless mode still prefetches against the windowless T1 bar', async () => {
  const h = harness({
    id: 's-prefetch-windowless',
    config: resolvePluginConfig({
      floorBytes: 64, barBytes: 64, contextWindowTokens: null,
      tieredCompaction: false, pruneAskScope: 'results',
      prunePrefetch: true, windowlessT1BarTokens: 100_000,
    }),
    seed: seedLargeResult,
  });
  try {
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-start').length, 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(end.entry.pruneRounds, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a ready prefetch is consumed at the host point instead of forcing a second T1 ask',
  async () => {
    let hostReading = 50_000;
    const hostThreshold = 90_000;
    const h = harness({
      id: 's-prefetch-host-point',
      config: prefetchConfig({ pruneAskScope: 'results' }),
      answers: ['{"1":{"forgetall":true,"summary":"host point"}}'],
      seed: seedLargeResult,
      hostCompaction: async () => ({ found: true, reading: hostReading,
        thresholdTokens: hostThreshold, windowTokens: 500_000, source: 'host' }),
    });
    try {
      h.mount.observeWire(mainWireOf(h.session.id));
      const entry = await h.mount.sessionFor(h.session.id, h.session);
      entry.billedPromptTokens = 82_000;
      entry.latchBaselineScale = 'host';
      await h.mount.runStep(h.session, { turn: 2, step: 1 });
      await waitFor(() => h.llm.calls.length === 1);
      h.llm.release(0);
      await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

      hostReading = 95_000;
      entry.billedPromptTokens = 85_000;
      const step = await h.mount.runStep(h.session, { turn: 3, step: 1 });
      assert.equal(h.llm.calls.length, 1,
        'the host point consumes the ready prefetch instead of asking the judge again');
      assert.equal(kinds(h.journal, 'prune-prefetch-discarded').length, 0);
      assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
      assert.equal(step.entry.pruneRounds, 1);
      assert.equal(step.entry.passOwner ?? null, null,
        'the nested hijack pass restores the outer lock owner before releasing');
    } finally {
      await h.mount.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

test('compaction end followed by start keeps the deferred cold rearm pending', async () => {
  const h = harness({
    id: 's-prefetch-compaction-sequence',
    config: prefetchConfig({ pruneAskScope: 'results' }),
    seed: seedLargeResult,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    const engine = entry.engine as unknown as {
      process(input: unknown): Promise<unknown>;
    };
    const original = engine.process.bind(engine);
    let markStarted: () => void = () => {};
    let releaseEngine: () => void = () => {};
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseEngine = resolve; });
    engine.process = async input => {
      if ((input as { kind?: string }).kind === 'prune') {
        markStarted();
        await gate;
      }
      return original(input);
    };

    const ending = h.mount.runTurnEnd(h.session, 2);
    await started;
    h.session.append('compaction/end', { reason: 'native' });
    h.session.append('compaction/start', { reason: 'native' });
    releaseEngine();
    const end = await ending;
    assert.equal(end.entry.prefetch, null);
    const state = end.entry.pruneTrigger.snapshot();
    assert.equal(state.baselinePending, true);
    assert.equal(state.baselineReason, 'cold',
      'the pending end still rearms after a later start replaced the phase');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a baseline change discards a ready prefetch instead of applying it', async () => {
  const h = harness({ id: 's-prefetch-baseline', seed: seedArgumentsOnly });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    h.llm.release(0);
    await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);

    const snapshot = entry.pruneTrigger.snapshot();
    entry.pruneTrigger.restore({ ...snapshot, lastFireUsage: 150_000, belowSinceFire: false });
    const end = await h.mount.runTurnEnd(h.session, 2);
    assert.equal(end.entry.prefetch, null);
    assert.ok(kinds(h.journal, 'prune-prefetch-discarded')
      .some(line => line['reason'] === 'baseline-changed'));
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    assert.equal(end.entry.pruneRounds, 0);
    assert.equal(end.entry.pruneTrigger.snapshot().t1Count, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a non-tiered prefetch re-baselines the trigger as a synchronous T1 pass would',
  async () => {
    const h = harness({
      id: 's-prefetch-nontiered',
      config: prefetchConfig({ tieredCompaction: false }),
      seed: seedArgumentsOnly,
    });
    try {
      h.mount.observeWire(mainWireOf(h.session.id));
      const entry = await h.mount.sessionFor(h.session.id, h.session);
      entry.billedPromptTokens = 82_000;
      entry.latchBaselineScale = 'host';
      await h.mount.runStep(h.session, { turn: 2, step: 1 });
      await waitFor(() => h.llm.calls.length === 1);
      h.llm.release(0);
      await waitFor(() => kinds(h.journal, 'prune-prefetch-ready').length === 1);
      const end = await h.mount.runTurnEnd(h.session, 2);
      assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
      const state = end.entry.pruneTrigger.snapshot();
      assert.equal(state.lastFireUsage, 82_000);
      assert.equal(state.baselinePending, true);
      assert.equal(state.baselineReason, 'pass');
      assert.equal(state.rebuildBaseline ?? false, false);
    } finally {
      await h.mount.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

test('seed toolHistory and reasoningEffort survive when no prefix can be used', async () => {
  const calls: DshLlmStreamOptions[] = [];
  const llm = {
    stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      calls.push(options);
      return (async function* emit() {
        yield { type: 'text-delta', index: 0, text: 'answer' };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const toolHistory = { tools: [{ name: 'read' }], updates: [] };
  const outcome = await askWire(llm as never, {
    system: '', tools: [], messages: [{ role: 'user', text: 'ask' }],
  }, {
    provider: 'p', model: 'm', toolHistory, reasoningEffort: 'low',
  });
  assert.equal(outcome.status, 'answered');
  assert.deepEqual(calls[0]?.toolHistory, toolHistory);
  assert.equal(calls[0]?.reasoningEffort, 'low');
});

test('a fired T1 waits for an in-flight prefetch and applies it without a second ask', async () => {
  const h = harness({
    id: 's-prefetch-wait-fired',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"waited"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const started = Date.now();
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(kinds(h.journal, 'prune-prefetch-wait').length, 0,
      'the wait stays open while the prefetch is still running');
    assert.equal(h.llm.calls.length, 1);
    h.llm.release(0);
    await second;
    const elapsed = Date.now() - started;
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['reason'], 'tier-one-fired');
    assert.equal(waits[0]?.['outcome'], 'ready');
    assert.equal(waits[0]?.['settledStatus'], 'ready');
    assert.ok(elapsed < 1800, `the wait ends as soon as the prefetch settles (${String(elapsed)}ms)`);
    assert.equal(h.llm.calls.length, 1, 'the settled prefetch is reused with no second ask');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-cancel').length, 0);
    assert.equal(entry.prefetch, null);
    assert.equal(entry.pruneRounds, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a fired T1 wait times out and falls back to the synchronous pass', async () => {
  const h = harness({
    id: 's-prefetch-wait-timeout',
    config: prefetchConfig({ prunePrefetchWaitMs: 60 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}',
      '{"1":{"forgetall":true,"summary":"synchronous"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => h.llm.calls.length === 2);
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['outcome'], 'timeout');
    assert.equal(waits[0]?.['settledStatus'], null);
    assert.ok(kinds(h.journal, 'prune-prefetch-cancel')
      .some(line => line['reason'] === 'tier-one-fired'));
    h.llm.release(1);
    await second;
    assert.equal(entry.prefetch, null);
    assert.equal(entry.pruneRounds, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    assert.ok(kinds(h.journal, 'prune-recorded').length >= 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a prefetch that settles mid-wait is consumed before the wait deadline', async () => {
  const h = harness({
    id: 's-prefetch-wait-race',
    config: prefetchConfig({ prunePrefetchWaitMs: 500 }),
    answers: ['{"1":{"forgetall":true,"summary":"race"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await new Promise(resolve => setTimeout(resolve, 30));
    h.llm.release(0);
    await second;
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits[0]?.['outcome'], 'ready');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(h.llm.calls.length, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a host point waits for an in-flight prefetch instead of forcing another T1 ask', async () => {
  let hostReading = 50_000;
  const hostThreshold = 90_000;
  const h = harness({
    id: 's-prefetch-wait-host',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000, pruneAskScope: 'results' }),
    answers: ['{"1":{"forgetall":true,"summary":"host wait"}}'],
    seed: seedLargeResult,
    hostCompaction: async () => ({ found: true, reading: hostReading,
      thresholdTokens: hostThreshold, windowTokens: 500_000, source: 'host' }),
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    hostReading = 95_000;
    entry.billedPromptTokens = 85_000;
    const step = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-wait').length, 0);
    h.llm.release(0);
    await step;
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['reason'], 'host-point');
    assert.equal(waits[0]?.['outcome'], 'ready');
    assert.equal(h.llm.calls.length, 1,
      'the host point consumes the waited prefetch instead of asking the judge again');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-discarded').length, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a host point wait times out and falls back to the forced T1 path', async () => {
  let hostReading = 50_000;
  const hostThreshold = 90_000;
  const h = harness({
    id: 's-prefetch-wait-host-timeout',
    config: prefetchConfig({ prunePrefetchWaitMs: 60, pruneAskScope: 'results' }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}',
      '{"1":{"forgetall":true,"summary":"forced"}}'],
    seed: seedLargeResult,
    hostCompaction: async () => ({ found: true, reading: hostReading,
      thresholdTokens: hostThreshold, windowTokens: 500_000, source: 'host' }),
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    hostReading = 95_000;
    entry.billedPromptTokens = 85_000;
    const step = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => h.llm.calls.length === 2);
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['reason'], 'host-point');
    assert.equal(waits[0]?.['outcome'], 'timeout');
    assert.ok(kinds(h.journal, 'prune-prefetch-cancel')
      .some(line => line['reason'] === 'host-point'));
    h.llm.release(1);
    await step;
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    assert.equal(entry.pruneRounds, 1);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a consumed prefetch re-probes the host point below the line and skips the fold',
  async () => {
    let hostReading = 50_000;
    let phase: 'pre' | 'post' = 'pre';
    const hostThreshold = 90_000;
    const h = harness({
      id: 's-prefetch-wait-reprobe',
      config: prefetchConfig({ prunePrefetchWaitMs: 2000, pruneAskScope: 'results' }),
      answers: ['{"1":{"forgetall":true,"summary":"reprobe"}}'],
      seed: seedLargeResult,
      hostCompaction: async () => ({ found: true,
        reading: phase === 'post' ? 40_000 : hostReading,
        thresholdTokens: hostThreshold, windowTokens: 500_000, source: 'host' }),
    });
    try {
      h.mount.observeWire(mainWireOf(h.session.id));
      const entry = await h.mount.sessionFor(h.session.id, h.session);
      entry.billedPromptTokens = 82_000;
      entry.latchBaselineScale = 'host';
      await h.mount.runStep(h.session, { turn: 2, step: 1 });
      await waitFor(() => h.llm.calls.length === 1);

      hostReading = 95_000;
      entry.billedPromptTokens = 85_000;
      const step = h.mount.runStep(h.session, { turn: 3, step: 1 });
      await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
      phase = 'post';
      h.llm.release(0);
      await step;
      assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
      assert.equal(h.llm.calls.length, 1);
      assert.equal(h.journal.filter(line => line.kind === 'tier-hijack'
        || line.kind === 'tier-hijack-t1' || line.kind === 'tier-hijack-fold').length, 0,
      'the post-apply probe below the threshold does not hijack or fold');
    } finally {
      await h.mount.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

test('aborting the step signal ends the prefetch wait without consuming', async () => {
  const h = harness({
    id: 's-prefetch-wait-abort',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}',
      '{"1":{"forgetall":true,"summary":"sync"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const controller = new AbortController();
    const started = Date.now();
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 }, controller.signal);
    await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
    controller.abort();
    try { await second; } catch { /* an aborted step may reject */ }
    const elapsed = Date.now() - started;
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['outcome'], 'aborted');
    assert.ok(elapsed < 1500, `an aborted wait ends immediately (${String(elapsed)}ms)`);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('an already aborted step signal skips the prefetch wait', async () => {
  const h = harness({
    id: 's-prefetch-wait-preabort',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}',
      '{"1":{"forgetall":true,"summary":"sync"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 }, controller.signal);
    try { await second; } catch { /* an aborted step may reject */ }
    const elapsed = Date.now() - started;
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['outcome'], 'aborted');
    assert.ok(Number(waits[0]?.['waitedMs']) <= 1);
    assert.ok(elapsed < 1500, `a pre-aborted signal does not wait (${String(elapsed)}ms)`);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('closing the mount interrupts an open prefetch wait', async () => {
  const h = harness({
    id: 's-prefetch-wait-close',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}'],
    seed: seedArgumentsOnly,
  });
  h.mount.observeWire(mainWireOf(h.session.id));
  const entry = await h.mount.sessionFor(h.session.id, h.session);
  entry.billedPromptTokens = 82_000;
  entry.latchBaselineScale = 'host';
  await h.mount.runStep(h.session, { turn: 2, step: 1 });
  await waitFor(() => h.llm.calls.length === 1);
  entry.billedPromptTokens = 105_000;
  const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
  second.catch(() => {});
  await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
  const started = Date.now();
  await h.mount.close();
  const elapsed = Date.now() - started;
  try {
    assert.ok(elapsed < 1500, `close interrupts the wait (${String(elapsed)}ms)`);
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['outcome'], 'closing');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('ending a session interrupts an open prefetch wait', async () => {
  const h = harness({
    id: 's-prefetch-wait-ending',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}'],
    seed: seedArgumentsOnly,
  });
  h.mount.observeWire(mainWireOf(h.session.id));
  const entry = await h.mount.sessionFor(h.session.id, h.session);
  entry.billedPromptTokens = 82_000;
  entry.latchBaselineScale = 'host';
  await h.mount.runStep(h.session, { turn: 2, step: 1 });
  await waitFor(() => h.llm.calls.length === 1);
  entry.billedPromptTokens = 105_000;
  const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
  second.catch(() => {});
  await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
  const started = Date.now();
  await h.mount.endSession(h.session, 'session/end');
  const elapsed = Date.now() - started;
  try {
    assert.ok(elapsed < 1500, `session end interrupts the wait (${String(elapsed)}ms)`);
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['outcome'], 'closing');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a failed host re-probe after consuming a prefetch clears the stale host point',
  async () => {
    let hostReading = 50_000;
    let phase: 'pre' | 'post' = 'pre';
    const hostThreshold = 90_000;
    const h = harness({
      id: 's-prefetch-wait-reprobe-throw',
      config: prefetchConfig({ prunePrefetchWaitMs: 2000, pruneAskScope: 'results' }),
      answers: ['{"1":{"forgetall":true,"summary":"reprobe throw"}}'],
      seed: seedLargeResult,
      hostCompaction: async () => {
        if (phase === 'post') throw new Error('probe down');
        return { found: true, reading: hostReading, thresholdTokens: hostThreshold,
          windowTokens: 500_000, source: 'host' };
      },
    });
    try {
      h.mount.observeWire(mainWireOf(h.session.id));
      const entry = await h.mount.sessionFor(h.session.id, h.session);
      entry.billedPromptTokens = 82_000;
      entry.latchBaselineScale = 'host';
      await h.mount.runStep(h.session, { turn: 2, step: 1 });
      await waitFor(() => h.llm.calls.length === 1);

      hostReading = 95_000;
      entry.billedPromptTokens = 85_000;
      const step = h.mount.runStep(h.session, { turn: 3, step: 1 });
      await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
      phase = 'post';
      h.llm.release(0);
      await step;
      assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 1);
      assert.equal(h.llm.calls.length, 1);
      assert.equal(h.journal.filter(line => line.kind === 'tier-hijack'
        || line.kind === 'tier-hijack-t1' || line.kind === 'tier-hijack-fold').length, 0,
      'a failed re-probe does not reuse the stale host point');
    } finally {
      await h.mount.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

test('a native compaction during the prefetch wait exits without double cancelling', async () => {
  const h = harness({
    id: 's-prefetch-wait-native',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}',
      '{"1":{"forgetall":true,"summary":"sync"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => kinds(h.journal, 'prune-threshold').length >= 2);
    h.session.append('compaction/start', { reason: 'native' });
    await waitFor(() => h.llm.calls.length >= 2);
    h.llm.release(1);
    try { await second; } catch { /* the step may settle after compaction */ }
    const waits = kinds(h.journal, 'prune-prefetch-wait');
    assert.equal(waits.length, 1);
    assert.equal(waits[0]?.['outcome'], 'incomplete');
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
    assert.equal(kinds(h.journal, 'prune-prefetch-cancel').length, 1,
      'only the native compaction cancels the prefetch');
    assert.equal(kinds(h.journal, 'prune-prefetch-cancel')[0]?.['reason'], 'native-compaction');
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('turn end never waits for an in-flight prefetch', async () => {
  const h = harness({
    id: 's-prefetch-wait-turn-end',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    const started = Date.now();
    await h.mount.runTurnEnd(h.session, 2);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `turn end returns while the prefetch is in flight (${String(elapsed)}ms)`);
    assert.equal(kinds(h.journal, 'prune-prefetch-wait').length, 0);
    assert.ok((entry.prefetch ?? null) !== null);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('zero wait keeps the immediate cancel at the fire point', async () => {
  const h = harness({
    id: 's-prefetch-wait-zero',
    config: prefetchConfig({ prunePrefetchWaitMs: 0 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}',
      '{"1":{"forgetall":true,"summary":"sync"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);

    entry.billedPromptTokens = 105_000;
    const second = h.mount.runStep(h.session, { turn: 3, step: 1 });
    await waitFor(() => h.llm.calls.length === 2);
    assert.equal(kinds(h.journal, 'prune-prefetch-wait').length, 0);
    h.llm.release(1);
    await second;
    assert.equal(entry.pruneRounds, 1);
    assert.equal(kinds(h.journal, 'prune-prefetch-applied').length, 0);
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test('a queued fold holds T1 without waiting for the in-flight prefetch', async () => {
  const h = harness({
    id: 's-prefetch-wait-fold-holds',
    config: prefetchConfig({ prunePrefetchWaitMs: 2000 }),
    answers: ['{"1":{"forgetall":true,"summary":"prefetched"}}'],
    seed: seedArgumentsOnly,
  });
  try {
    h.mount.observeWire(mainWireOf(h.session.id));
    const entry = await h.mount.sessionFor(h.session.id, h.session);
    entry.billedPromptTokens = 82_000;
    entry.latchBaselineScale = 'host';
    await h.mount.runStep(h.session, { turn: 2, step: 1 });
    await waitFor(() => h.llm.calls.length === 1);
    const trigger = entry.pruneTrigger as unknown as { t2Queued: boolean };
    trigger.t2Queued = true;
    entry.billedPromptTokens = 105_000;
    const started = Date.now();
    await h.mount.runStep(h.session, { turn: 3, step: 1 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `fold holds T1 does not wait (${String(elapsed)}ms)`);
    assert.equal(kinds(h.journal, 'prune-prefetch-wait').length, 0);
    const cancels = kinds(h.journal, 'prune-prefetch-cancel');
    assert.ok(cancels.some(line => line['reason'] === 'fold-holds-t1'));
  } finally {
    await h.mount.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

runSuite('test/prune-prefetch.test.ts');
