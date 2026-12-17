import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger } from '@cremator/core';
import { t1TargetOf } from '../src/host-point.js';
import type { PruneWindowTriggerState, TierDecision } from '@cremator/core';
import { runT3Summary } from '../src/t3-summary.js';
import { applyT2Fold, applyT3Summary, foldReachesLine, quoteT2Fold, runHijackPoint, runTieredBoundary }
  from '../src/tiered-compaction.js';
import {
  createHostCompactionProbe, createRacoonsMount, resolvePluginConfig, resolveSessionStorage,
  resolveStorage, sameTriggerState,
} from '../src/plugin.js';
import { handlePolicyRequest } from '../src/policy-route.js';
import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountContext, DshMountEvent,
  DshMountSession, DshToolResultPruner, RacoonsJournalRecord, RacoonsSessionEntry,
} from '../src/plugin.js';
import {
  PRUNE_ROUND_FILE, STORED_TRIGGER_FIELDS, addCrematedSums, readCrematedSums,
  readCrematedTierRead, readPruneTriggerState, withTriggerScale, writePruneRound,
} from '../src/prune-round-store.js';
import type { StoredTriggerState } from '../src/prune-round-store.js';
import { SessionPolicyStore, validateSessionPolicy } from '../src/session-policy.js';

const HISTORIC_TIERED = {
  ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
} as const;

interface MockSession extends DshMountSession {
  readonly log: DshMountEvent[];
  readonly surfaceNodes: number[];
  appendTurn(turn: number, step: number, tag: string, payloadBytes?: number): {
    readonly assistantEvent: DshMountEvent;
    readonly resultEvent: DshMountEvent;
  };
  emitUsage(billedInputTokens: number, turn: number, step: number): DshMountEvent;
}

function makeMockSession(id: string): MockSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  let replaceGeneration = 0;
  let contentGeneration = 0;

  const append = (
    type: string,
    data: unknown,
    options: Record<string, unknown> = {},
  ): DshMountEvent => {
    const seq = log.length;
    const surfaceOp = options['surfaceOp'];
    if (surfaceOp === 'append') {
      surfaceNodes.push(seq);
      contentGeneration += 1;
    } else if (surfaceOp !== undefined && typeof surfaceOp === 'object' && surfaceOp !== null) {
      const op = surfaceOp as { readonly startSeq: number; readonly endSeq: number };
      const start = surfaceNodes.indexOf(op.startSeq);
      const end = surfaceNodes.indexOf(op.endSeq);
      if (start < 0 || end < 0 || start > end) {
        throw new Error(`surface replace out of bounds: ${String(op.startSeq)}..${String(op.endSeq)}`);
      }
      surfaceNodes.splice(start, end - start + 1, seq);
      replaceGeneration += 1;
      contentGeneration += 1;
    }
    const sourceEventSeqs = options['sourceEventSeqs'];
    const event: DshMountEvent = Object.freeze({
      type,
      seq,
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(Array.isArray(sourceEventSeqs) ? { sourceEventSeqs: [...sourceEventSeqs] } : {}),
    });
    log.push(event);
    return event;
  };

  append('system/message', {
    message: {
      id: 'sys-0',
      role: 'system',
      content: [{ type: 'text', text: 'System instructions for coding agent.' }],
    },
  }, { surfaceOp: 'append' });

  const session: MockSession = {
    id,
    get seq() { return log.length; },
    get surface() {
      return { nodes: surfaceNodes, replaceGeneration, contentGeneration };
    },
    get log() { return log; },
    get surfaceNodes() { return surfaceNodes; },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage: (event: DshMountEvent) => {
      if (event === undefined) return null;
      const data = event.data as Record<string, unknown> | undefined;
      if (!data) return null;
      if (event.type === 'user/message') return data;
      if (
        event.type === 'system/message'
        || event.type === 'assistant/message'
        || event.type === 'tool/result'
        || event.type === 'developer/message'
      ) {
        return data['message'] ?? null;
      }
      return null;
    },
    requestHeader: () => ({
      config: { provider: 'mock', model: 'mock-model' },
      tools: [{ name: 'read', description: 'Read a file' }],
    }),
    append,
    appendTurn(turn: number, step: number, tag: string, payloadBytes = 2400) {
      const callId = `call-${tag}-${String(turn)}-${String(step)}`;
      const argsText = JSON.stringify({ file_path: `src/${tag}-${String(turn)}.ts` });
      append('turn/start', { turn });
      append('step/start', { turn, step });
      append('user/message', {
        id: `u-${tag}-${String(turn)}`,
        role: 'user',
        content: [{ type: 'text', text: `Task step ${tag} turn ${String(turn)}` }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' });
      const assistantEvent = append('assistant/message', {
        turn,
        step,
        message: {
          id: `a-${tag}-${String(turn)}`,
          role: 'assistant',
          content: [
            { type: 'reasoning', text: `Thinking about ${tag} turn ${String(turn)}.` },
            { type: 'tool-call', id: callId, name: 'read', arguments: argsText },
          ],
          source: { kind: 'model', provider: 'mock', model: 'mock-model' },
        },
      }, { surfaceOp: 'append' });
      append('tool/call', { turn, step, callId, name: 'read', arguments: argsText });
      const body = Array.from(
        { length: Math.max(10, Math.ceil(payloadBytes / 40)) },
        (_, i) => `line ${String(i + 1)} payload ${tag} ${'x'.repeat(24)}`,
      ).join('\n');
      const resultEvent = append('tool/result', {
        turn,
        step,
        message: {
          id: `r-${tag}-${String(turn)}`,
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: body }],
          source: { kind: 'tool', callId },
        },
      }, { surfaceOp: 'append' });
      append('turn/end', { turn });
      return { assistantEvent, resultEvent };
    },
    emitUsage(billedInputTokens: number, turn: number, step: number) {
      return append('assistant/message', {
        turn,
        step,
        usage: {
          inputTokens: billedInputTokens,
          outputTokens: 120,
          cacheReadTokens: 0,
        },
        message: {
          id: `usage-${String(turn)}-${String(step)}`,
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'model', provider: 'mock', model: 'mock-model' },
        },
      });
    },
  };

  return session;
}

function hostEstimateMessage(msg: unknown): number {
  return Math.ceil((JSON.stringify(msg) ?? '').length / 4);
}

function lastAskText(options: DshLlmStreamOptions): string {
  const messages = options.messages as readonly Readonly<Record<string, unknown>>[];
  const last = messages[messages.length - 1];
  const content = Array.isArray(last?.['content'])
    ? last['content'] as readonly Readonly<Record<string, unknown>>[] : [];
  return content.map(block => typeof block['text'] === 'string' ? block['text'] : '').join('\n');
}

function askIndices(text: string): readonly string[] {
  return [...text.matchAll(/(?:^|\n)(\d+)\. \[/gu)].map(match => match[1]!);
}

function tierLlm(answer: 'keepall' | 'empty'): {
  readonly llm: DshLlmService;
  readonly pruneAsks: () => number;
  readonly compactionAsks: () => number;
} {
  let pruneAsks = 0;
  let compactionAsks = 0;
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        compactionAsks += 1;
        yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
        yield { type: 'usage', usage: { inputTokens: 4000, outputTokens: 20, cacheReadTokens: 3000 } };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const text = lastAskText(options);
      if (text.includes('maps every index above to its decision')) {
        pruneAsks += 1;
        if (answer === 'keepall') {
          const indices = askIndices(text);
          yield { type: 'text-delta', index: 0,
            text: `{${indices.map(index => `"${index}":{"keepall":true}`).join(',')}}` };
        }
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: '' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  return { llm, pruneAsks: () => pruneAsks, compactionAsks: () => compactionAsks };
}


test('ADR-0099/0129: a pass-armed tier 2 waits for the host hijack and is written there (R1, R2, R5)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-queue-'));
  const records: RacoonsJournalRecord[] = [];
  let compactionCalls = 0;
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        compactionCalls += 1;
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const text = lastAskText(options);
      if (text.includes('maps every index above to its decision')) {
        const indices = askIndices(text);
        yield { type: 'text-delta', index: 0,
          text: `{${indices.map(index => `"${index}":{"keepall":true}`).join(',')}}` };
      }
      yield { type: 'finish', reason: 'stop' };
    },
  };
  let hostReading = 50_000;
  let hostThreshold = 134_464;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: { ...HISTORIC_TIERED, tierLineRatio: 0.9 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (r) => { records.push(r); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => ({ found: true, reading: hostReading,
      thresholdTokens: hostThreshold, windowTokens: 200_000, source: 'host' }),
  });
  try {
    const session = makeMockSession('sess-queue');
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = initial.entry;
    assert.equal(records.filter(r => r.kind === 'prune-threshold'
      && r['t2Armed'] !== undefined).length, 0, 'a bare reading carries no arm');
    assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'and no hold stands');

    mount.observe(session, session.emitUsage(120_000, 26, 1));
    await mount.runStep(session, { turn: 27, step: 1 });
    const fireRow = records.find(r => r.kind === 'prune-threshold'
      && r['crossed'] === true && r['tier'] === 't1');
    assert.ok(fireRow !== undefined, 'the 120,000 reading crosses the 100,000 bar');
    assert.equal(fireRow['t2Queued'], false, 'a fire arms nothing by itself');

    await mount.runStep(session, { turn: 28, step: 1 });
    const baselineRow = records.filter(r => r.kind === 'prune-threshold').at(-1);
    assert.ok(baselineRow !== undefined);
    assert.equal(baselineRow['tierReason'], 'baseline',
      'the observation after the pass is its baseline');
    assert.equal(entry.pruneTrigger.tierTwoQueued, true,
      'the pass result over the line is the hold');
    assert.equal(entry.pruneTrigger.tierState.t1Failed45, true);
    const stored = JSON.parse(readFileSync(
      join(root, 'sessions', session.id, PRUNE_ROUND_FILE), 'utf8')) as {
        trigger?: Record<string, unknown>;
      };
    assert.equal(stored.trigger?.['t2Queued'], true, 'the hold is written with the snapshot');
    const resumed = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
    resumed.restore(readPruneTriggerState(resolveSessionStorage(root, session.id))!);
    assert.equal(resumed.tierTwoQueued, true, 'the hold survives the restart');

    mount.observe(session, session.emitUsage(105_000, 28, 1));
    await mount.runStep(session, { turn: 29, step: 1 });
    assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, 105_000);
    assert.equal(entry.pruneTrigger.tierState.t2Queued, true, 'the hold stands');
    assert.equal(records.filter(r => r.kind === 't2-folded').length, 0,
      'no tier-2 row before the host compaction point');

    hostReading = 110_000;
    hostThreshold = 100_000;
    await mount.runStep(session, { turn: 30, step: 1 });
    const hijack = records.find(r => r.kind === 'tier-hijack');
    assert.ok(hijack !== undefined, 'the prediction is journaled');
    assert.equal(hijack['decision'], 'write-t2');
    assert.equal(hijack['source'], 'host');
    assert.equal(hijack['threshold'], 100_000);
    assert.equal(hijack['softLine'], 90_001);
    const t2Line = records.find(r => r.kind === 't2-folded');
    assert.ok(t2Line !== undefined, 'tier 2 is written at the hijack point');
    assert.equal(t2Line['tier'], 't2');
    assert.equal(compactionCalls, 0, 'tier 2 costs no model call');
    assert.equal(entry.pruneTrigger.tierState.t2Queued, false, 'the hijack spends the hold');
    assert.equal(entry.pruneTrigger.tierState.t2Count, 1);
    assert.equal(entry.pruneTrigger.tierState.t1Failed45, false);
    assert.equal(entry.pruneTrigger.snapshot().baselinePending, true,
      'the fold\'s own result is deferred to the next measured reading');
    assert.equal(t2Line['foldCountSource'], 'kept-rows');
    assert.equal(t2Line['foldCountLine'], 180_001);
    assert.equal(t2Line['foldCountBand'], 18_000);
    assert.equal(t2Line['foldCountVerdict'], 'under');
    assert.equal(t2Line['tier3Decision'], 'next-billed-reading');
    assert.equal(t2Line['hostCount'], 110_000, 'the probe\'s count is on the row');
    assert.equal(t2Line['hostCountSource'], 'host');
    const foldedNode = session.surfaceNodes
      .map(seq => session.eventAt!(seq))
      .find(event => String(event?.type) === 'user/message'
        && (event?.data as Record<string, unknown>)['source'] !== undefined
        && ((event?.data as Record<string, unknown>)['source'] as Record<string, unknown>)['kind']
          === 'compact-checkpoint'
        && ((event?.data as Record<string, unknown>)['source'] as Record<string, unknown>)['plugin']
          === 'cremator');
    assert.ok(foldedNode !== undefined, 'the folded replacement stands on the surface');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1038: a fallback hijack reading with no billed row keeps the local tag', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-splice-scale-local-'));
  const records: RacoonsJournalRecord[] = [];
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: '' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const sessionId = 'sess-splice-scale-local';
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    pruneThresholdTokens: 20_000,
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async (_session, fallback) => ({ found: true,
      reading: fallback.reading ?? 0, thresholdTokens: 100_000,
      windowTokens: 200_000, source: 'fallback', reason: 'no-host-meter' }),
  });
  try {
    const session = makeMockSession(sessionId);
    for (let t = 1; t <= 22; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 23, step: 1 });
    const entry = initial.entry;
    assert.equal(entry.billedPromptTokens, null, 'no usage row arrived this process');
    await mount.runStep(session, { turn: 24, step: 1 });

    assert.ok(records.find(r => r.kind === 't2-folded') !== undefined,
      'the hijack writes the tier-2 fold on the fallback reading');
    assert.equal(entry.billedPromptTokens, null, 'no usage row arrived this process');
    assert.equal(entry.latchBaselineScale, 'local',
      'the fallback reading is the local estimate, so the baseline stays local');
    const stored = JSON.parse(readFileSync(
      join(root, 'sessions', sessionId, PRUNE_ROUND_FILE), 'utf8')) as {
        trigger?: Record<string, unknown>;
      };
    assert.equal(stored.trigger?.['scale'], 'local',
      'the persisted trigger keeps the local scale');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1177: a stale billed row does not suppress the fallback probe reading', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-stale-billed-'));
  const records: RacoonsJournalRecord[] = [];
  const probeReadings: number[] = [];
  const kit = tierLlm('keepall');
  kit.llm.resolveModelInfo = async () => ({
    context: { contextWindow: 200_000 }, defaultMaxTokens: 0,
  });
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneThresholdTokens: 100_000,
    pruneAskGrammar: '3option',
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4, tierLineRatio: 0.9 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: record => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async (_session, fallback) => {
      probeReadings.push(fallback.reading ?? 0);
      return { found: true, reading: fallback.reading ?? 0,
        thresholdTokens: 134_464, windowTokens: 200_000,
        source: 'fallback', reason: 'no-host-meter' };
    },
  });
  try {
    const sessionId = 'sess-1177-stale-billed';
    const session = makeMockSession(sessionId);
    for (let t = 1; t <= 15; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 16, step: 1 });
    const entry = initial.entry;
    const opening = records.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.equal(opening?.['estimatedTokens'], 90_445);
    assert.equal(opening?.['t2Queued'], false, 'the low first surface arms nothing');

    for (let t = 16; t <= 26; t += 1) {
      session.appendTurn(t, 1, `seed${t}`, t === 26 ? 27_860 : 20_000);
    }
    mount.observe(session, session.emitUsage(130_000, 26, 2));
    assert.equal(entry.billedPromptTokens, 130_000, 'the mount carries the stale row');
    entry.pruneTrigger.restore({
      lastFireUsage: 130_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      rebuildBaseline: false,
    });
    entry.latchBaselineScale = 'host';
    entry.hostReadingSeen = true;

    records.length = 0;
    probeReadings.length = 0;
    await mount.runStep(session, { turn: 27, step: 1 });

    assert.equal(probeReadings[0], 160_002,
      'the fallback probe is asked with the current local estimate');
    const row = records.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.equal(row?.['billedPromptTokens'], 130_000, 'the stale row is still carried');
    assert.equal(row?.['estimatedTokens'], 160_002,
      'the fallback probe reading replaces the stale billed observation');
    assert.equal(row?.['barReading'], 'local-estimate',
      'the fallback reading keeps the mount estimate scale');
    assert.equal(row?.['crossed'], false, 'the 80% estimate fires no tier 1');
    assert.equal(row?.['tierReason'], 'stood-down');
    assert.equal(row?.['t2Queued'], false,
      'ADR-0129: the reading arms nothing; the stale 130,000 row decides nothing either');
    assert.equal(entry.latchBaselineScale, 'host',
      'no arm consumed a baseline, so the scale the fixture set stands');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1181 D2: a thrown host probe is journaled on the boundary even when no hijack runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-probe-threw-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  kit.llm.resolveModelInfo = async () => { throw new Error('no model info'); };
  let probeCalls = 0;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 100_000,
    pruneAskGrammar: '3option',
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: record => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      probeCalls += 1;
      throw new Error('mount probe unavailable');
    },
  });
  try {
    const sessionId = 'sess-1181-probe-threw';
    const session = makeMockSession(sessionId);
    for (let t = 1; t <= 34; t += 1) {
      session.appendTurn(t, 1, `seed${t}`, t === 34 ? 32_000 : 20_000);
    }
    kit.llm.resolveModelInfo = async () => { throw new Error('unavailable'); };
    const entry = await mount.sessionFor(sessionId, session);
    assert.equal(entry.triggerView().hostPointTokens, null, 'the reserve is unresolved');
    entry.pruneTrigger.restore({
      lastFireUsage: 200_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      rebuildBaseline: false,
    });
    entry.latchBaselineScale = 'local';
    entry.hostReadingSeen = true;

    records.length = 0;
    await mount.runStep(session, { turn: 35, step: 1 });

    const row = records.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.equal(row?.['hostPoint'], null);
    assert.equal(row?.['estimatedTokens'], 210_096);
    assert.equal(row?.['crossed'], false, 'the mount point fallback keeps the 210,000 surface short');
    assert.equal(row?.['t2Queued'], false);
    const trace = records.find(record => record.kind === 'tier-probe-fallback');
    assert.ok(trace !== undefined, 'the boundary journals the thrown probe');
    assert.equal(trace?.['source'], 'fallback');
    assert.equal(trace?.['reason'], 'host-probe-threw: mount probe unavailable');
    assert.equal(probeCalls, 1, 'no hijack gate probe ran');
    assert.equal(records.find(record => record.kind === 't2-folded'), undefined);
    assert.equal(records.find(record => record.kind === 'tier-hijack'), undefined);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1181 minor4: a probe-raised observation is labeled by its probe source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-probe-label-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 100_000,
    pruneAskGrammar: '3option',
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: record => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => ({ found: true, reading: 210_000,
      thresholdTokens: 200_000, windowTokens: 400_000, source: 'host' }),
  });
  try {
    const sessionId = 'sess-1181-probe-label';
    const session = makeMockSession(sessionId);
    for (let t = 1; t <= 15; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const entry = await mount.sessionFor(sessionId, session);
    mount.observe(session, session.emitUsage(190_000, 15, 2));
    assert.equal(entry.billedPromptTokens, 190_000);
    entry.pruneTrigger.restore({
      lastFireUsage: 190_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      rebuildBaseline: false,
    });
    entry.latchBaselineScale = 'host';
    entry.hostReadingSeen = true;

    records.length = 0;
    await mount.runStep(session, { turn: 16, step: 1 });

    const row = records.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.equal(row?.['billedPromptTokens'], 190_000);
    assert.equal(row?.['estimatedTokens'], 210_000);
    assert.equal(row?.['barReading'], 'host-probe',
      'the probe, not the billed row, supplied the raised observation');
    assert.equal(row?.['crossed'], false,
      'the raised probe crosses no fire point: the host point decides no tier-1 fire');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1181 minor5: an odd window still draws an integer next-fire line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-odd-window-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 333_333,
    pruneAskGrammar: '3option',
    tieredCompaction: { enabled: false },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: record => { records.push(record); },
    estimateMessage: hostEstimateMessage,
  });
  try {
    const sessionId = 'sess-1181-odd-window';
    const session = makeMockSession(sessionId);
    for (let t = 1; t <= 15; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 16, step: 1 });
    const view = initial.entry.triggerView();
    assert.equal(view.thresholdTokens, 166_666.5, 'the latch keeps the exact half-window bar');
    assert.equal(view.rearmAt, 166_667, 'the next-fire line is a drawn integer');
    const row = records.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.equal(row?.['threshold'], 166_666.5);
    assert.equal(row?.['crossed'], false);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1175: a DSH cold boundary consumes a below-bar first reading as its baseline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-cold-baseline-'));
  const kit = tierLlm('keepall');
  kit.llm.resolveModelInfo = async () => ({
    context: { contextWindow: 400_000 }, defaultMaxTokens: 0,
  });
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 100_000,
    pruneAskGrammar: '3option',
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    estimateMessage: hostEstimateMessage,
  });
  try {
    const session = makeMockSession('sess-1175-cold');
    session.appendTurn(1, 1, 'seed1', 20_000);
    const entry = (await mount.runStep(session, { turn: 1, step: 1 })).entry;
    assert.equal(entry.triggerView().hostPointTokens, 320_000);

    mount.observe(session, session.append('compaction/end', {
      turn: 1, compactionId: 'cmp-1175',
    }));
    assert.equal(entry.compactionRearmDeferred, false);
    assert.equal(entry.billedPromptTokens, null);
    const cold = entry.pruneTrigger.snapshot();
    assert.equal(cold.baselinePending, true);
    assert.equal(cold.baselineReason, 'cold');
    assert.equal(cold.lastFireUsage, null);

    const based = entry.pruneTrigger.observeTier(80_000);
    assert.equal(based.reason, 'baseline');
    const afterBaseline = entry.pruneTrigger.snapshot();
    assert.equal(afterBaseline.lastFireUsage, 80_000);
    assert.equal(afterBaseline.belowSinceFire, false,
      'the below-bar baseline is not an excursion');
    const route = entry.triggerView();
    assert.equal(route.rearmAt, 180_000, 'the route draws baseline + bar');

    assert.equal(entry.pruneTrigger.observeTier(100_001).reason, 'no-growth');
    assert.equal(entry.pruneTrigger.observeTier(140_000).reason, 'no-growth');
    const fired = entry.pruneTrigger.observeTier(180_000);
    assert.equal(fired.fired, true);
    assert.equal(fired.tier, 't1');
    assert.equal(route.rearmAt, 180_000, 'the route target equals the firing reading');

    const deferredSession = makeMockSession('sess-1175-cold-deferred');
    deferredSession.appendTurn(1, 1, 'seed1', 20_000);
    const deferredEntry = (await mount.runStep(deferredSession, { turn: 1, step: 1 })).entry;
    assert.equal(deferredEntry.triggerView().hostPointTokens, 320_000);
    deferredEntry.pruneWindows = 1;
    mount.observe(deferredSession, deferredSession.append('compaction/end', {
      turn: 1, compactionId: 'cmp-1175-deferred',
    }));
    assert.equal(deferredEntry.compactionRearmDeferred, true,
      'the open window defers the re-arm');
    assert.equal(deferredEntry.pruneTrigger.snapshot().baselinePending, false);
    deferredEntry.pruneWindows = 0;
    await mount.runPrune(deferredSession);
    assert.equal(deferredEntry.compactionRearmDeferred, false,
      'the closed window takes the owed re-arm');
    const deferredCold = deferredEntry.pruneTrigger.snapshot();
    assert.equal(deferredCold.baselinePending, true);
    assert.equal(deferredCold.baselineReason, 'cold');
    assert.equal(deferredCold.lastFireUsage, null);
    assert.equal(deferredEntry.pruneTrigger.observeTier(80_000).reason, 'baseline');
    assert.equal(deferredEntry.pruneTrigger.snapshot().belowSinceFire, false);
    assert.equal(deferredEntry.triggerView().rearmAt, 180_000);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-816: a completed pass drops its pre-pass billed row so the next boundary baselines the reduced surface',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-816-'));
    const records: RacoonsJournalRecord[] = [];
    const llm: DshLlmService = {
      async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
        const text = lastAskText(options);
        if (text.includes('maps every index above to its decision')) {
          const indices = askIndices(text);
          yield { type: 'text-delta', index: 0,
            text: `{${indices.map(index => `"${index}":{"forgetall":"seed read"}`)
              .join(',')}}` };
        }
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneAskGrammar: '3option',
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm,
      journal: (record) => { records.push(record); },
      estimateMessage: hostEstimateMessage,
    });
    try {
      const session = makeMockSession('sess-816');
      for (let t = 1; t <= 14; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
      const initial = await mount.runStep(session, { turn: 26, step: 1 });
      const entry = initial.entry;

      mount.observe(session, session.emitUsage(105_000, 26, 1));
      await mount.runStep(session, { turn: 27, step: 1 });
      const pass = records.find(r => r.kind === 'prune-recorded');
      assert.ok(pass !== undefined, 'the tier-1 pass ran');
      assert.equal(pass['reason'], null, 'the ask settled');
      assert.equal(entry.pruneTrigger.snapshot().baselinePending, true,
        'the pass end left a post-removal baseline to take');

      const before = records.length;
      await mount.runStep(session, { turn: 28, step: 1 });
      const line = records.slice(before).find(r => r.kind === 'prune-threshold');
      assert.ok(line !== undefined, 'the next boundary reads the latch');
      assert.equal(line['billedPromptTokens'], null,
        'the pre-pass billed row does not survive the pass end');
      assert.equal(line['barReading'], 'local-estimate');
      const baseline = entry.pruneTrigger.snapshot().lastFireUsage;
      assert.equal(baseline, line['estimatedTokens'],
        'the pass post-removal reading becomes the baseline');
      assert.ok((baseline ?? Number.POSITIVE_INFINITY) < 105_000,
        'the baseline is the reduced surface, not the pre-pass bill');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false,
        'the imaginary pre-removal depth does not queue tier 2');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0099/0129: the fold is written at the point, its count says under, and the reading billed after it buys tier 3 (R3)',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-drymiss-'));
    const records: RacoonsJournalRecord[] = [];
    let compactionCalls = 0;
    let hostReading = 90_000;
    const hostThreshold = 134_464;
    const llm: DshLlmService = {
      async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
        if (options['purpose'] === 'compaction') {
          compactionCalls += 1;
          yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
          yield { type: 'usage', usage: { inputTokens: 4000, outputTokens: 20, cacheReadTokens: 3000 } };
          yield { type: 'finish', reason: 'stop' };
          return;
        }
        yield { type: 'text-delta', index: 0, text: '' };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm,
      journal: (r) => { records.push(r); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => ({ found: true, reading: hostReading,
        thresholdTokens: hostThreshold, windowTokens: 200_000, source: 'host' }),
    });
    try {
      const session = makeMockSession('sess-drymiss');
      for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, 'tiny', 200);
      const initial = await mount.runStep(session, { turn: 9, step: 1 });
      const entry = initial.entry;

      mount.observe(session, session.emitUsage(105_000, 9, 1));
      await mount.runStep(session, { turn: 10, step: 1 });
      const quote = quoteT2Fold({
        session,
        tiered: config.tieredCompaction!,
        turn: 10,
        step: 1,
        copyOriginBySeq: entry.copyOriginBySeq,
        estimateMessage: hostEstimateMessage,
      });
      assert.equal(quote.ok, true, 'a fold plan exists, so the miss is the depth, not the plan');
      if (!quote.ok) return;
      hostReading = 140_000;
      mount.observe(session, session.emitUsage(95_000, 10, 1));
      await mount.runStep(session, { turn: 11, step: 1 });
      const hijack = records.find(r => r.kind === 'tier-hijack');
      assert.ok(hijack !== undefined);
      assert.equal(hijack['decision'], 'write-t2',
        'the priced depth is not a decider: the fold is written');
      const t2Line = records.find(r => r.kind === 't2-folded');
      assert.ok(t2Line !== undefined, 'tier 2 writes its row at the point');
      assert.equal(records.filter(r => r.kind === 't2-fold-skipped').length, 0,
        'no skip row: nothing refuses the write');
      assert.equal(t2Line['foldCountSource'], 'kept-rows');
      assert.equal(t2Line['foldCountLine'], 140_001);
      assert.equal(t2Line['foldCountBand'], 14_000);
      assert.equal(t2Line['foldCountVerdict'], 'under');
      assert.equal(t2Line['tier3Decision'], 'next-billed-reading');
      assert.equal(compactionCalls, 0, 'tier 2 costs no model call');
      assert.equal(entry.pruneTrigger.tierState.t2Count, 1);
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false,
        'the point spends the hold');
      const folded = session.surfaceNodes
        .map(seq => session.eventAt!(seq))
        .filter(event => String(event?.type) === 'user/message'
          && ((event?.data as Record<string, unknown>)['source'] as Record<string, unknown> | undefined)
            ?.['kind'] === 'compact-checkpoint');
      assert.equal(folded.length, 1, 'the folded replacement stands on the surface');
      mount.observe(session, session.emitUsage(150_000, 11, 1));
      await mount.runStep(session, { turn: 12, step: 1 });
      const owed = records.filter(r => r.kind === 'tier-hijack' && r['tier'] === 't3');
      assert.equal(owed.length, 1, 'no summary was bought at the fold; one is owed now');
      assert.equal(owed[0]?.['reason'], 'post-fold-line');
      assert.equal(owed[0]?.['reading'], 150_000);
      assert.equal(owed[0]?.['source'], 'host',
        'the bill, not the count, is the number the summary is bought on');
      const t3Line = records.find(r => r.kind === 't3-summarized');
      assert.ok(t3Line !== undefined, 'the reading billed after the fold bought the summary');
      assert.equal(compactionCalls, 1, 'tier 3 is the only paid call');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-997: a refused replacement names the landed summary row in the skip line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-orphan-'));
  const records: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (r) => { records.push(r); },
    estimateMessage: hostEstimateMessage,
  });
  try {
    const session = makeMockSession('sess-orphan-price');
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const { entry } = await mount.runStep(session, { turn: 26, step: 1 });

    const originalAppend = session.append.bind(session);
    let replacementRefused = false;
    session.append = ((type: string, data: unknown, options: Record<string, unknown> = {}) => {
      if (type === 'user/message' && options['surfaceOp'] !== undefined) {
        replacementRefused = true;
        throw new Error('replacement append refused');
      }
      return originalAppend(type, data, options);
    }) as MockSession['append'];

    const result = await applyT2Fold({
      session,
      entry,
      tiered: config.tieredCompaction!,
      turn: 27,
      step: 1,
      journal: (kind, fields) => {
        records.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord);
      },
      estimateMessage: hostEstimateMessage,
    });
    assert.equal(result.applied, false, 'the refused splice is abandoned');
    assert.equal(replacementRefused, true, 'the replacement append was driven to refuse');
    const skip = records.find(r => r.kind === 't2-fold-skipped');
    assert.ok(skip !== undefined, 'the refused splice is journaled');
    assert.equal(skip['reason'], 'append-failed');
    assert.equal(skip['priceSeq'], session.log.length - 2,
      'the skip line names the summary row that already landed');
    assert.equal(session.eventAt!(skip['priceSeq'] as number)?.type, 'compaction/summary',
      'the named seq really is the summary row');
    const folded = session.log.filter(event => event.type === 'user/message'
      && ((event.data as Record<string, unknown>)['source'] as Record<string, unknown> | undefined)
        ?.['kind'] === 'compact-checkpoint');
    assert.equal(folded.length, 0, 'no replacement row landed');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0129: the chain runs at the host compaction point with no queued tier 2', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-r4-'));
  const records: RacoonsJournalRecord[] = [];
  let probeCalls = 0;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (r) => { records.push(r); },
    hostCompaction: async () => {
      probeCalls += 1;
      return { found: true, reading: 200_000, thresholdTokens: 200_000,
        windowTokens: 200_000, source: 'host' };
    },
  });
  try {
    const session = makeMockSession('sess-r4');
    for (let t = 1; t <= 14; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = initial.entry;
    assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'no hold stands: nothing armed it');
    assert.equal(probeCalls, 2,
      'the pre-step probes once; the fold asks once more for its cross-check (ADR-0129 decision 5)');
    const forced = records.find(r => r.kind === 'tier-hijack-t1');
    assert.ok(forced !== undefined, 'the forced tier-1 pass runs first');
    const hijack = records.find(r => r.kind === 'tier-hijack');
    assert.ok(hijack !== undefined, 'the point triggers the chain whether or not a hold stands');
    assert.equal(hijack['decision'], 'write-t2', 'the fold is written at the point');
    assert.equal(records.filter(r => r.kind === 't2-folded').length, 1);
    const fold = records.find(r => r.kind === 't2-folded');
    assert.equal(fold?.['foldCountVerdict'], 'under',
      'the count of the folded chat is under the line by more than the band');
    assert.equal(fold?.['tier3Decision'], 'next-billed-reading');
    assert.equal(fold?.['hostCount'], 200_000, 'the probe\'s own count is the cross-check');
    assert.equal(fold?.['hostCountSource'], 'host');
    assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0,
      'tier 3 is not bought here: the count is under the line by more than the band');
    assert.equal(entry.pruneTrigger.tierState.t2Count, 1);
    assert.equal(entry.pruneTrigger.snapshot().baselinePending, true,
      'the fold defers its baseline to the measured reading after it');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0129 decision 5: a fold whose count is over the tier-3 line by more than the band runs tier 3 inside the hijack', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-count-over-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  let probeCalls = 0;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4, tierLineRatio: 0.13 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: (r) => { records.push(r); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      probeCalls += 1;
      return { found: true, reading: 200_000, thresholdTokens: 200_000,
        windowTokens: 200_000, source: 'host' };
    },
  });
  try {
    const session = makeMockSession('sess-count-over');
    for (let t = 1; t <= 14; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const run = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = run.entry;
    const fold = records.find(r => r.kind === 't2-folded');
    assert.ok(fold !== undefined, 'the fold is written first');
    assert.equal(fold['foldCountSource'], 'kept-rows');
    assert.equal(fold['foldCountLine'], 26_001);
    assert.equal(fold['foldCountBand'], 2_600);
    assert.equal(fold['foldCountVerdict'], 'over');
    assert.equal(fold['tier3Decision'], 'runs-in-hijack');
    assert.equal(fold['hostCount'], 200_000, 'the probe\'s count rides along as the cross-check');
    const t3 = records.find(r => r.kind === 'tier-hijack' && r['tier'] === 't3');
    assert.ok(t3 !== undefined, 'the summary writes its own decision row');
    assert.equal(t3['decision'], 'run-t3');
    assert.equal(t3['reason'], 'fold-count-over-line');
    const summarized = records.find(r => r.kind === 't3-summarized');
    assert.ok(summarized !== undefined, 'the summary lands in the fold\'s own step');
    assert.ok(records.indexOf(fold) < records.indexOf(t3!) && records.indexOf(t3!) < records.indexOf(summarized!),
      'the fold is written and counted, then the summary runs');
    assert.equal(kit.compactionAsks(), 1, 'one paid call, bought by the count');
    assert.equal(probeCalls, 2, 'the pre-step\'s probe, then the fold\'s cross-check');
    assert.equal(entry.pruneTrigger.tierState.t2Count, 0, 'the summary consumed the ladder');
    assert.equal(entry.pruneTrigger.tierThreePending, false, 'nothing is owed to the next bill');
    assert.equal(entry.pruneTrigger.snapshot().baselinePending, false,
      'the summary\'s own result is the baseline');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0099: an undetectable hijack point journals once and leaves the host to compact (R7)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-r7-'));
  const records: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (r) => { records.push(r); },
    hostCompaction: async () => ({ found: false, reason: 'no-host-meter+no-reading' }),
  });
  try {
    const session = makeMockSession('sess-r7');
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = initial.entry;
    mount.observe(session, session.emitUsage(105_000, 26, 1));
    await mount.runStep(session, { turn: 27, step: 1 });
    mount.observe(session, session.emitUsage(120_000, 27, 1));
    await mount.runStep(session, { turn: 28, step: 1 });
    assert.equal(entry.pruneTrigger.tierState.t2Queued, true);
    await mount.runStep(session, { turn: 29, step: 1 });
    await mount.runStep(session, { turn: 30, step: 1 });
    const fallbacks = records.filter(r => r.kind === 'tier-hijack-fallback');
    assert.equal(fallbacks.length, 1, 'the missing hijack point is journaled once');
    assert.equal(fallbacks[0]!['reason'], 'no-host-meter+no-reading');
    assert.equal(records.filter(r => r.kind === 't2-folded' || r.kind === 't3-summarized').length, 0);
    assert.equal(entry.pruneTrigger.tierState.t2Queued, true,
      'the queue stays until a native compaction clears it');
    mount.observe(session, { type: 'compaction/end', seq: 999, data: {} });
    assert.equal(entry.pruneTrigger.tierState.t2Queued, false);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-895: an abort in the middle of the T3 stream stops the read', { timeout: 2_000 },
  async () => {
    let firstChunk!: () => void;
    const seen = new Promise<void>((resolve) => { firstChunk = resolve; });
    const llm: DshLlmService = {
      async *stream(): AsyncIterable<DshLlmChunk> {
        yield { type: 'text-delta', text: 'partial' };
        firstChunk();
        await new Promise<never>(() => {});
      },
    };
    const controller = new AbortController();
    const running = runT3Summary(llm,
      { messages: [], purpose: 'compaction', signal: controller.signal }, 1);
    await seen;
    controller.abort();
    const result = await running;
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'aborted', 'a cancelled pass applies no summary');
  });

function slowCompaction(inner: DshLlmService, waitMs: number): {
  readonly llm: DshLlmService;
  readonly signals: (AbortSignal | undefined)[];
} {
  const signals: (AbortSignal | undefined)[] = [];
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] !== 'compaction') {
        yield* inner.stream(options);
        return;
      }
      signals.push(options.signal);
      yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
      await new Promise<void>((resolve) => { setTimeout(resolve, waitMs); });
      yield { type: 'usage', usage: { inputTokens: 4000, outputTokens: 20, cacheReadTokens: 3000 } };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  return { llm, signals };
}

async function hijackT3ThroughMount(options: {
  readonly root: string;
  readonly llm: DshLlmService;
  readonly judgeTimeoutMs: number;
  readonly afterFold?: (session: MockSession) => void;
}): Promise<RacoonsJournalRecord[]> {
  const records: RacoonsJournalRecord[] = [];
  let hijackStep = false;
  let firstHijackProbe = -1;
  const config = resolvePluginConfig({
    crematorStorageRoot: options.root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    judgeTimeoutMs: options.judgeTimeoutMs,
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: options.llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      if (!hijackStep) return hijackPointAt(50_000);
      if (firstHijackProbe < 0) {
        firstHijackProbe = 1;
        return hijackPointAt(130_000);
      }
      return hijackPointAt(120_000);
    },
  });
  try {
    const session = makeMockSession('sess-t3-mount-deadline');
    for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, 'tiny', 200);
    await mount.runStep(session, { turn: 9, step: 1 });
    mount.observe(session, session.emitUsage(105_000, 9, 1));
    await mount.runStep(session, { turn: 10, step: 1 });
    hijackStep = true;
    mount.observe(session, session.emitUsage(95_000, 10, 1));
    await mount.runStep(session, { turn: 11, step: 1 });
    options.afterFold?.(session);
    hijackStep = false;
    mount.observe(session, session.emitUsage(120_000, 11, 1));
    await mount.runStep(session, { turn: 12, step: 1 });
  } finally {
    await mount.close();
  }
  return records;
}

test('ISSUE-1327: tier 3 refuses a prefix whose rows it cannot project', { timeout: 3_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-t3-missing-projection-'));
  try {
    const kit = tierLlm('keepall');
    let liveSession: MockSession | undefined;
    let nodesAfterFold: readonly number[] = [];
    const records = await hijackT3ThroughMount({
      root,
      llm: kit.llm,
      judgeTimeoutMs: 0,
      afterFold: (session) => {
        liveSession = session;
        nodesAfterFold = [...session.surfaceNodes];
        delete (session as { deriveEventMessage?: unknown }).deriveEventMessage;
      },
    });
    const skipped = records.find(r => r.kind === 't3-summary-skipped');
    assert.ok(skipped !== undefined, 'the incomplete projection is refused by name');
    assert.equal(skipped['reason'], 'incomplete-projection');
    assert.equal(kit.compactionAsks(), 0, 'no summary request is sent');
    assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0,
      'no replacement is written');
    assert.deepEqual(liveSession?.surfaceNodes, nodesAfterFold,
      'the planned span stays in the surface');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1327: a missing request header is the existing no-fork-request skip', { timeout: 3_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-t3-no-header-'));
  try {
    const kit = tierLlm('keepall');
    const records = await hijackT3ThroughMount({
      root,
      llm: kit.llm,
      judgeTimeoutMs: 0,
      afterFold: (session) => {
        (session as unknown as { requestHeader?: () => undefined }).requestHeader = () => undefined;
      },
    });
    const skipped = records.find(r => r.kind === 't3-summary-skipped');
    assert.ok(skipped !== undefined, 'the missing header is refused by name');
    assert.equal(skipped['reason'], 'no-fork-request');
    assert.equal('missingSeqs' in skipped, false,
      'a missing header is distinct from an unprojectable row');
    assert.equal(kit.compactionAsks(), 0, 'no summary request is sent');
    assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0,
      'no replacement is written');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-895: the mount\'s judgeTimeoutMs is the T3 deadline and fails the stream closed',
  { timeout: 3_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-t3-mount-deadline-'));
    try {
      const slow = slowCompaction(tierLlm('keepall').llm, 600);
      const records = await hijackT3ThroughMount({
        root, judgeTimeoutMs: 100, llm: slow.llm });
      assert.equal(slow.signals.length, 1, 'the hijack sent exactly one T3 request');
      assert.ok(slow.signals[0] !== undefined,
        'the configured ask deadline reaches the T3 stream as a signal');
      const skipped = records.find(r => r.kind === 't3-summary-skipped');
      assert.ok(skipped !== undefined, 'the T3 stream was refused by name');
      assert.equal(skipped['reason'], 'timeout',
        'the mount\'s configured deadline ends the T3 stream at its own value');
      assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0,
        'a timed-out T3 applies no summary');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-895: the mount\'s judgeTimeoutMs 0 builds no T3 timer, so a slow stream completes',
  { timeout: 3_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-t3-mount-deadline-off-'));
    try {
      const slow = slowCompaction(tierLlm('keepall').llm, 150);
      const records = await hijackT3ThroughMount({
        root, judgeTimeoutMs: 0, llm: slow.llm });
      assert.equal(slow.signals.length, 1, 'the hijack sent exactly one T3 request');
      assert.equal(slow.signals[0], undefined,
        'the deadline is off, so the T3 request carries no composed deadline signal');
      assert.ok(records.some(r => r.kind === 't3-summarized'),
        'the slow stream completed because no timer ended it');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('single-tier opt-out (tieredCompaction false or { enabled: false }) preserves single-tier behavior', async () => {
  for (const mode of [false, { enabled: false }] as const) {
    const root = mkdtempSync(join(tmpdir(), 'cremator-single-tier-'));
    const records: RacoonsJournalRecord[] = [];
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      tieredCompaction: mode,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (r) => { records.push(r); },
    });

    try {
      const session = makeMockSession('sess-single');
      for (let t = 1; t <= 6; t += 1) {
        session.appendTurn(t, 1, 'st');
      }
      await mount.runStep(session, { turn: 7, step: 1 });

      mount.observe(session, session.emitUsage(105_000, 7, 1));
      await mount.runStep(session, { turn: 8, step: 1 });

      const fired = records.find(r => r.kind === 'prune-threshold' && r['crossed'] === true);
      assert.ok(fired !== undefined);
      assert.equal('tier' in fired, false, 'single-tier prune-threshold must not add tier field');
      assert.equal('t1Count' in fired, false);

      mount.observe(session, session.emitUsage(95_000, 8, 1));
      await mount.runStep(session, { turn: 9, step: 1 });
      mount.observe(session, session.emitUsage(105_000, 9, 1));
      await mount.runStep(session, { turn: 10, step: 1 });

      mount.observe(session, session.emitUsage(145_000, 10, 1));
      await mount.runStep(session, { turn: 11, step: 1 });

      assert.equal(records.filter(r => r.kind === 't2-folded' || r.kind === 't3-summarized').length, 0);

      const persisted = readPruneTriggerState(resolveSessionStorage(root, session.id));
      assert.ok(persisted !== null);
      assert.equal('t1Count' in persisted, false);
      assert.equal('t2Count' in persisted, false);
      assert.equal('t1Failed45' in persisted, false);
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('policy enabled:false gates automatic T1/T2/T3 while the manual pass still runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-policy-off-'));
  const records: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (r) => { records.push(r); },
  });
  try {
    const session = makeMockSession('sess-policy-off');
    new SessionPolicyStore().write(root, session.id, { enabled: false });
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, 'off');
    const step0 = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = step0.entry;

    mount.observe(session, session.emitUsage(150_000, 26, 1));
    await mount.runStep(session, { turn: 27, step: 1 });

    assert.equal(records.filter(r => r.kind === 'prune-threshold').length, 0,
      'no automatic boundary evaluated the ladder');
    assert.equal(records.filter(r => r.kind === 't2-folded' || r.kind === 't3-summarized').length, 0);
    assert.equal(entry.pruneTrigger.tierState.t1Count, 0);

    const rounds = entry.pruneRounds;
    await mount.runPrune(session);
    assert.equal(entry.pruneRounds, rounds + 1,
      'a manual pass still enters while automatic tiers are off');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a model switch recomputes a ratio bar against the new window', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-policy-window-'));
  const records: RacoonsJournalRecord[] = [];
  let routeModel = 'small';
  let routeWindow = 200_000;
  const llm: DshLlmService = {
    async *stream(): AsyncIterable<DshLlmChunk> {
      yield { type: 'finish', reason: 'stop' };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: routeWindow } };
    },
  };
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: null,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (r) => { records.push(r); },
  });
  try {
    const session = makeMockSession('sess-policy-window');
    session.requestHeader = () => ({
      config: { provider: 'mock', model: routeModel },
      tools: [{ name: 'read', description: 'Read a file' }],
    });
    new SessionPolicyStore().write(root, session.id, { t1TriggerRatio: 0.2 });
    const step0 = await mount.runStep(session, { turn: 1, step: 1 });
    const entry = step0.entry;
    assert.equal(entry.windowTokens, 200_000);
    assert.equal(entry.pruneTrigger.threshold, 40_000);

    routeModel = 'big';
    routeWindow = 400_000;
    await mount.runStep(session, { turn: 2, step: 1 });
    assert.equal(entry.windowTokens, 400_000);
    assert.equal(entry.pruneTrigger.threshold, 80_000,
      'the 20% override follows the resolved window');
    assert.ok(records.some(r => r.kind === 'window-resolved' && r['window'] === 400_000));
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1120: a stored absolute bar arms the latch but is unread without a window',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-policy-bar-no-window-'));
    const records: RacoonsJournalRecord[] = [];
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: null,
      tieredCompaction: false,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (r) => { records.push(r); },
    });
    try {
      const session = makeMockSession('sess-policy-bar');
      new SessionPolicyStore().write(root, session.id, { pruneThresholdTokens: 50_000 });
      const step = await mount.runStep(session, { turn: 1, step: 1 });
      const entry = step.entry;
      mount.observe(session, session.emitUsage(60_000, 1, 1));
      await mount.runStep(session, { turn: 2, step: 1 });
      assert.equal(entry.windowTokens, null, 'no window resolved');
      assert.equal(entry.pruneTrigger.threshold, 50_000,
        'the stored absolute bar arms the latch');
      assert.equal(records.some(r => r.kind === 'prune-threshold'), false,
        'the latch is not observed without a window, so no bar line is written');
      const unresolved = records.find(r => r.kind === 'window-unresolved');
      assert.equal(unresolved?.['reason'], 'no-model-info-seam',
        'the boundary names the missing window seam');
      await mount.runPrune(session);
      assert.equal(records.some(r => r.kind === 'prune-off' && r['reason'] === 'no-window'),
        false, 'an unknown window stands no pass down');
      const fallback = records.find(r => r.kind === 'prune-window-fallback');
      assert.equal(fallback?.['t1BarTokens'], 100_000, 'the manual pass names its bar');
      assert.equal(fallback?.['escalationTokens'], 160_000, 'and its escalation line');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-898: a T1 fire is on disk before the pass, so a restart does not fire it again',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-t1-save-'));
    const records: RacoonsJournalRecord[] = [];
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (record) => { records.push(record); },
    });
    const session = makeMockSession('sess-t1-save');
    for (let t = 1; t <= 3; t += 1) session.appendTurn(t, 1, 'seed');
    try {
      const step0 = await mount.runStep(session, { turn: 4, step: 1 });
      const entry = step0.entry;
      mount.observe(session, session.emitUsage(105_000, 4, 1));
      const target = resolveSessionStorage(root, session.id);
      const estimate = { contentTokens: 104_000, prefixTokens: 1_000, totalTokens: 105_000 };
      const decision = await runTieredBoundary({
        entry,
        turn: 4, step: 2,
        reading: 105_000,
        estimate,
        prefix: null,
        windowSource: 'config',
        target,
        journal: (kind, fields) => { records.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord); },
      });
      assert.equal(decision.pendingT1, true, 'the ladder handed T1 to the pass site');
      assert.equal(records.filter(r => r.kind === 'prune-recorded').length, 0,
        'the pass never ran in this process');
      const persisted = readPruneTriggerState(target);
      assert.ok(persisted !== null, 'the decision wrote a snapshot before the pass');
      assert.equal(persisted['lastFireUsage'], 105_000, 'the consumed fire reading is on disk');
      assert.equal(persisted['t1Count'], 1, 'and the ladder counter it consumed');
      assert.equal(persisted['baselinePending'], false, 'the pass never left a baseline');
      assert.equal(persisted['scale'], 'host', 'the baseline scale rides the write');
    } finally {
      await mount.close();
    }
    const secondRecords: RacoonsJournalRecord[] = [];
    const second = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (record) => { secondRecords.push(record); },
    });
    const resumed = makeMockSession('sess-t1-save');
    for (let t = 1; t <= 3; t += 1) resumed.appendTurn(t, 1, 'seed');
    try {
      await second.runStep(resumed, { turn: 4, step: 1 });
      second.observe(resumed, resumed.emitUsage(105_000, 4, 1));
      await second.runStep(resumed, { turn: 4, step: 2 });
      assert.equal(secondRecords.filter(r => r.kind === 'prune-threshold'
        && r['crossed'] === true).length, 0,
      'no T1 fire again at the depth the interrupted process already consumed');
      assert.equal(secondRecords.filter(r => r.kind === 'prune-recorded').length, 0,
        'and no paid pass re-runs');
    } finally {
      await second.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1136: a below-bar excursion is on disk, so a restart fires the next crossing',
  async () => {
    const seed = (session: MockSession) => {
      for (let t = 1; t <= 3; t += 1) session.appendTurn(t, 1, 'seed');
    };
    const configFor = (root: string) => resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 60_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-excursion-'));
    const config = configFor(root);
    const records: RacoonsJournalRecord[] = [];
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (record) => { records.push(record); },
    });
    try {
      const session = makeMockSession('sess-excursion');
      seed(session);
      await mount.runStep(session, { turn: 4, step: 1 });
      mount.observe(session, session.emitUsage(120_000, 4, 1));
      await mount.runStep(session, { turn: 5, step: 1 });
      mount.observe(session, session.emitUsage(70_000, 5, 1));
      await mount.runStep(session, { turn: 6, step: 1 });
      mount.observe(session, session.emitUsage(50_000, 6, 1));
      await mount.runStep(session, { turn: 7, step: 1 });
      const below = records.find(r => r.kind === 'prune-threshold'
        && r['tierReason'] === 'below-bar');
      assert.ok(below !== undefined, 'the 50,000 reading is a below-bar observation');
      assert.equal(below['crossed'], false, 'the excursion alone fires nothing');
      const stored = readPruneTriggerState(resolveSessionStorage(root, session.id));
      assert.ok(stored !== null, 'the baseline step left a round file to read');
      assert.equal(stored['belowSinceFire'], true,
        'the excursion mark is durable before the process ends');
    } finally {
      await mount.close();
    }

    const secondRecords: RacoonsJournalRecord[] = [];
    const second = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (record) => { secondRecords.push(record); },
    });
    const resumed = makeMockSession('sess-excursion');
    seed(resumed);
    try {
      await second.runStep(resumed, { turn: 4, step: 1 });
      second.observe(resumed, resumed.emitUsage(110_000, 4, 1));
      await second.runStep(resumed, { turn: 5, step: 1 });
      const fired = secondRecords.find(r => r.kind === 'prune-threshold'
        && r['crossed'] === true);
      assert.ok(fired !== undefined, 'the 110,000 growth fire happens after the restart');
      assert.equal(fired['tier'], 't1');
    } finally {
      await second.close();
    }

    const controlRoot = mkdtempSync(join(tmpdir(), 'cremator-tiered-excursion-control-'));
    const controlConfig = configFor(controlRoot);
    const controlRecords: RacoonsJournalRecord[] = [];
    const control = createRacoonsMount({
      config: controlConfig,
      storage: resolveStorage(undefined, controlConfig.crematorStorageRoot),
      journal: (record) => { controlRecords.push(record); },
    });
    try {
      const session = makeMockSession('sess-excursion-control');
      seed(session);
      await control.runStep(session, { turn: 4, step: 1 });
      control.observe(session, session.emitUsage(120_000, 4, 1));
      await control.runStep(session, { turn: 5, step: 1 });
      control.observe(session, session.emitUsage(70_000, 5, 1));
      await control.runStep(session, { turn: 6, step: 1 });
      control.observe(session, session.emitUsage(50_000, 6, 1));
      await control.runStep(session, { turn: 7, step: 1 });
      control.observe(session, session.emitUsage(110_000, 7, 1));
      await control.runStep(session, { turn: 8, step: 1 });
      assert.ok(controlRecords.some(r => r.kind === 'prune-threshold' && r['crossed'] === true
        && r['tier'] === 't1'), 'the in-process growth fire happens as before');
    } finally {
      await control.close();
      rmSync(controlRoot, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1137: a resumed host-scale latch holds its queued tier 2 for the host row',
  async () => {
    const seed = (session: MockSession) => {
      for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, `seed${t}`, 80_000);
    };
    const state = {
      lastFireUsage: 190_000,
      belowSinceFire: false,
      baselinePending: false,
      t1Failed45: true,
      t2Queued: true,
    } as const;
    const mountAt = (root: string, records: RacoonsJournalRecord[],
      probe: (fallback: { readonly reading?: number; readonly windowTokens?: number }) =>
        { readonly found: true; readonly reading: number; readonly thresholdTokens: number;
          readonly windowTokens: number; readonly source: 'host' | 'fallback';
          readonly reason?: string })
      : ReturnType<typeof createRacoonsMount> => {
      const config = resolvePluginConfig({
        crematorStorageRoot: root,
        contextWindowTokens: 200_000,
        tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
      });
      return createRacoonsMount({
        config,
        storage: resolveStorage(undefined, config.crematorStorageRoot),
        journal: (record) => { records.push(record); },
        estimateMessage: hostEstimateMessage,
        hostCompaction: async (_session, fallback) => probe({
          ...(fallback.reading === null ? {} : { reading: fallback.reading }),
          ...(fallback.windowTokens === null ? {} : { windowTokens: fallback.windowTokens }),
        }),
      });
    };

    const root = mkdtempSync(join(tmpdir(), 'cremator-resumed-queue-'));
    const sessionId = 'sess-resumed-queue';
    const records: RacoonsJournalRecord[] = [];
    try {
      writePruneRound(resolveSessionStorage(root, sessionId), 1, journalSink(records),
        sessionId, state);
      const mount = mountAt(root, records, fallback => ({ found: true,
        reading: fallback.reading ?? 0, thresholdTokens: 100_000,
        windowTokens: 200_000, source: 'fallback', reason: 'no-host-meter' }));
      try {
        const session = makeMockSession(sessionId);
        seed(session);
        const step = await mount.runStep(session, { turn: 9, step: 1 });
        const deferred = records.find(r => r.kind === 'prune-threshold'
          && r['deferred'] === 'awaiting-host-reading');
        assert.ok(deferred !== undefined, 'the ladder declined the local reading');
        assert.equal(records.filter(r => r.kind === 'tier-hijack').length, 0,
          'the fallback prediction runs no hijack');
        assert.equal(records.filter(r => r.kind === 't2-folded').length, 0,
          'no tier-2 row at the waiting boundary');
        assert.equal(records.filter(r => r.kind === 't3-compact-ask').length, 0,
          'no tier-3 ask at the waiting boundary');
        assert.equal(step.entry.pruneTrigger.tierState.t2Queued, true, 'the queue waits');
        const stored = readPruneTriggerState(resolveSessionStorage(root, sessionId));
        assert.ok(stored !== null);
        assert.equal(stored['t2Queued'], true, 'the stored queue is not spent');
      } finally {
        await mount.close();
      }

      const hostRoot = mkdtempSync(join(tmpdir(), 'cremator-resumed-queue-host-'));
      const hostRecords: RacoonsJournalRecord[] = [];
      try {
        writePruneRound(resolveSessionStorage(hostRoot, sessionId), 1,
          journalSink(hostRecords), sessionId, state);
        const hostMount = mountAt(hostRoot, hostRecords, () => ({ found: true,
          reading: 190_000, thresholdTokens: 100_000, windowTokens: 200_000,
          source: 'host' }));
        try {
          const session = makeMockSession(sessionId);
          seed(session);
          await hostMount.runStep(session, { turn: 9, step: 1 });
          assert.ok(hostRecords.some(r => r.kind === 'tier-hijack'
            && r['source'] === 'host'), 'the host reading reaches the hijack');
          const live = hostMount.sessions.get(sessionId);
          assert.ok(live !== undefined);
          assert.equal(live.pruneTrigger.tierTwoQueued, false,
            'a host-source prediction spends the queue as before');
        } finally {
          await hostMount.close();
        }
      } finally {
        rmSync(hostRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

function hijackPointAt(reading: number): {
  readonly found: true; readonly reading: number; readonly thresholdTokens: number;
  readonly windowTokens: number; readonly source: 'host';
} {
  return { found: true, reading, thresholdTokens: 100_000, windowTokens: 200_000, source: 'host' };
}

test('ADR-0100: the hijack runs a forced tier-1 pass first and folds on its post-pass reading (R1)',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-t1-first-'));
    const records: RacoonsJournalRecord[] = [];
    const kit = tierLlm('keepall');
    let probeCalls = 0;
    let hijackStep = false;
    let firstHijackProbe = -1;
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneAskGrammar: '3option',
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      journal: (record) => { records.push(record); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => {
        probeCalls += 1;
        if (!hijackStep) return hijackPointAt(50_000);
        if (firstHijackProbe < 0) {
          firstHijackProbe = probeCalls;
          return hijackPointAt(190_000);
        }
        return hijackPointAt(110_000);
      },
    });
    try {
      const session = makeMockSession('sess-t1-first');
      for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
      const initial = await mount.runStep(session, { turn: 26, step: 1 });
      const entry = initial.entry;

      mount.observe(session, session.emitUsage(105_000, 26, 1));
      await mount.runStep(session, { turn: 27, step: 1 });
      mount.observe(session, session.emitUsage(120_000, 27, 1));
      await mount.runStep(session, { turn: 28, step: 1 });
      assert.equal(entry.pruneTrigger.tierState.t2Queued, true);

      const asksBefore = kit.pruneAsks();
      hijackStep = true;
      mount.observe(session, session.emitUsage(50_000, 28, 1));
      await mount.runStep(session, { turn: 29, step: 1 });
      assert.equal(kit.pruneAsks(), asksBefore + 1, 'the hijack sent the tier-1 ask');

      const forced = records.find(r => r.kind === 'tier-hijack-t1');
      assert.ok(forced !== undefined, 'the forced tier-1 pass is journaled by name');
      assert.equal(forced['reason'], 'hijack-forced');
      assert.equal(forced['outcome'], 'finished');
      assert.equal(forced['removed'], 0);
      assert.equal(forced['postPassReading'], 110_000);
      const hijack = records.find(r => r.kind === 'tier-hijack');
      assert.ok(hijack !== undefined);
      assert.equal(hijack['forcedT1'], true);
      assert.equal(hijack['reading'], 110_000, 'the dry fold used the post-pass reading');
      assert.notEqual(hijack['postFoldTokens'], undefined, 'the dry fold was priced');
      assert.ok(records.indexOf(forced) < records.indexOf(hijack),
        'the tier-1 pass precedes the tier-2 or tier-3 decision');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false, 'the queue is spent');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1030: a `/cremate` marker step never runs the queued tier 2', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-marker-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  let hijackStep = false;
  let firstHijackProbe = -1;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    tieredCompaction: { ...HISTORIC_TIERED, tierLineRatio: 0.9 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      if (!hijackStep) return hijackPointAt(50_000);
      if (firstHijackProbe < 0) {
        firstHijackProbe = 1;
        return hijackPointAt(190_000);
      }
      return hijackPointAt(110_000);
    },
  });
  try {
    const session = makeMockSession('sess-marker-1030');
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = initial.entry;
    mount.observe(session, session.emitUsage(105_000, 26, 1));
    await mount.runStep(session, { turn: 27, step: 1 });
    mount.observe(session, session.emitUsage(120_000, 27, 1));
    await mount.runStep(session, { turn: 28, step: 1 });
    assert.equal(entry.pruneTrigger.tierState.t2Queued, true);

    const markerId = 'marker-1030';
    assert.notEqual(mount.beginCremate(session.id, markerId, 'command-1030'), null,
      'the command request is recorded before the marker step');
    hijackStep = true;
    mount.observe(session, session.emitUsage(50_000, 28, 1));
    const markerStep = await mount.runStep(session, { turn: 29, step: 1 },
      new AbortController().signal, markerId);
    assert.equal(markerStep.entry.pruneTrigger.tierState.t2Queued, true,
      'the rejected marker step spends no queued tier 2');
    assert.equal(records.filter(r => r.kind === 'tier-hijack').length, 0,
      'no hijack decision ran inside the marker step');
    assert.equal(records.filter(r => r.kind === 'tier-hijack-t1').length, 0,
      'no forced tier-1 pass ran inside the marker step');
    assert.equal(records.filter(r => r.kind === 't2-folded').length, 0,
      'no tier-2 fold wrote a row in the marker step');
    assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0,
      'no tier-3 summary wrote a row in the marker step');

    mount.observe(session, session.emitUsage(110_000, 29, 1));
    await mount.runStep(session, { turn: 30, step: 1 });
    assert.equal(records.filter(r => r.kind === 'tier-hijack').length, 1,
      'the next ordinary step runs the hijack');
    assert.equal(entry.pruneTrigger.tierState.t2Queued, false, 'and spends the queue');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0100: a forced tier-1 pass precedes tier 3 too, and tier 3 prices on its post-pass surface (R2)',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-t1-t3-'));
    const records: RacoonsJournalRecord[] = [];
    const kit = tierLlm('keepall');
    let hijackStep = false;
    let firstHijackProbe = -1;
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneAskGrammar: '3option',
      tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      journal: (record) => { records.push(record); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => {
        if (!hijackStep) return hijackPointAt(50_000);
        if (firstHijackProbe < 0) {
          firstHijackProbe = 1;
          return hijackPointAt(130_000);
        }
        return hijackPointAt(120_000);
      },
    });
    try {
      const session = makeMockSession('sess-t1-t3');
      for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, 'tiny', 200);
      const initial = await mount.runStep(session, { turn: 9, step: 1 });
      const entry = initial.entry;

      mount.observe(session, session.emitUsage(105_000, 9, 1));
      await mount.runStep(session, { turn: 10, step: 1 });
      hijackStep = true;
      mount.observe(session, session.emitUsage(95_000, 10, 1));
      await mount.runStep(session, { turn: 11, step: 1 });

      const forced = records.find(r => r.kind === 'tier-hijack-t1');
      assert.ok(forced !== undefined, 'tier 3 is preceded by the forced tier-1 pass');
      assert.equal(forced['outcome'], 'finished');
      assert.equal(forced['postPassReading'], 120_000);
      assert.equal(records.filter(r => r.kind === 'prune-recorded').length, 2,
        'the ordinary crossing pass and the forced pass each ran once');
      const hijack = records.find(r => r.kind === 'tier-hijack');
      assert.ok(hijack !== undefined);
      assert.equal(hijack['forcedT1'], true);
      assert.equal(hijack['reading'], 120_000, 'the fold prices the post-pass reading');
      assert.equal(hijack['decision'], 'write-t2',
        'ADR-0129 decision 4: the fold is written at the point');
      assert.equal(records.filter(r => r.kind === 't2-folded').length, 1,
        'the tier-2 replacement lands');
      assert.equal(kit.compactionAsks(), 0, 'tier 2 costs no model call');
      hijackStep = false;
      mount.observe(session, session.emitUsage(150_000, 11, 1));
      await mount.runStep(session, { turn: 12, step: 1 });
      const t3Ask = records.find(r => r.kind === 't3-compact-ask');
      assert.ok(t3Ask !== undefined);
      assert.ok(records.indexOf(forced) < records.indexOf(hijack)
        && records.indexOf(hijack) < records.indexOf(t3Ask),
      'the order is tier 1, then the fold, then the paid tier 3');
      assert.ok(records.some(r => r.kind === 't3-summarized'));
      assert.equal(kit.compactionAsks(), 1, 'tier 3 is the only paid call');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false);
      assert.equal(entry.pruneTrigger.tierState.t2Count, 0);
      assert.equal(entry.pruneTrigger.tierState.t1Failed45, false);
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0100: a failed forced tier-1 pass leaves the hijack on the unpruned surface with the pre-pass reading (R3)',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-t1-failed-'));
    const records: RacoonsJournalRecord[] = [];
    const kit = tierLlm('empty');
    let probeCalls = 0;
    let hijackStep = false;
    let firstHijackProbe = -1;
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneAskGrammar: '3option',
      tieredCompaction: { ...HISTORIC_TIERED, tierLineRatio: 0.9 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      journal: (record) => { records.push(record); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => {
        probeCalls += 1;
        if (!hijackStep) return { found: true, reading: 50_000,
          thresholdTokens: 134_464, windowTokens: 200_000, source: 'host' };
        if (firstHijackProbe < 0) {
          firstHijackProbe = probeCalls;
          return { found: true, reading: 110_000,
            thresholdTokens: 110_000, windowTokens: 200_000, source: 'host' };
        }
        return { found: true, reading: 80_000,
          thresholdTokens: 110_000, windowTokens: 200_000, source: 'host' };
      },
    });
    try {
      const session = makeMockSession('sess-t1-failed');
      for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
      const initial = await mount.runStep(session, { turn: 26, step: 1 });
      const entry = initial.entry;

      mount.observe(session, session.emitUsage(105_000, 26, 1));
      await mount.runStep(session, { turn: 27, step: 1 });
      mount.observe(session, session.emitUsage(140_000, 27, 1));
      await mount.runStep(session, { turn: 28, step: 1 });
      assert.equal(entry.pruneTrigger.tierState.t2Queued, true);

      const probesBefore = probeCalls;
      hijackStep = true;
      mount.observe(session, session.emitUsage(50_000, 28, 1));
      await mount.runStep(session, { turn: 29, step: 1 });
      assert.equal(probeCalls - probesBefore, 2,
        'a failed pass takes no post-pass reading: the detection probe and the fold\'s cross-check ran');

      const forced = records.find(r => r.kind === 'tier-hijack-t1');
      assert.ok(forced !== undefined, 'the failed forced pass is still journaled');
      assert.equal(forced['outcome'], 'failed');
      assert.equal(forced['code'], 'ask-refused');
      assert.equal(forced['postPassReading'], null);
      const hijack = records.find(r => r.kind === 'tier-hijack');
      assert.ok(hijack !== undefined, 'the hijack survives the failed pass');
      assert.equal(hijack['forcedT1'], true);
      assert.equal(hijack['reading'], 110_000,
        'the pre-pass reading stands exactly as ADR-0099 decision 3 states');
      assert.equal(hijack['decision'], 'write-t2');
      assert.ok(records.some(r => r.kind === 't2-folded'));
      assert.equal(kit.compactionAsks(), 0);
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false);
      assert.equal(entry.pruneTrigger.tierState.t2Count, 1);
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0129: a boundary under the host point runs no chain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-t1-none-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  let probeCalls = 0;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      probeCalls += 1;
      return { found: true, reading: 190_000, thresholdTokens: 200_000,
        windowTokens: 200_000, source: 'host' };
    },
  });
  try {
    const session = makeMockSession('sess-t1-none');
    for (let t = 1; t <= 14; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = initial.entry;
    mount.observe(session, session.emitUsage(120_000, 26, 1));
    await mount.runStep(session, { turn: 27, step: 1 });
    assert.equal(entry.pruneTrigger.tierState.t2Queued, false);
    assert.ok(probeCalls >= 2, 'the pre-steps probed their point');
    assert.equal(records.filter(r => r.kind === 'tier-hijack').length, 0,
      'a boundary under the point runs no chain');
    assert.equal(records.filter(r => r.kind === 't2-folded').length, 0);
    assert.equal(records.filter(r => r.kind === 'tier-hijack'
      || r.kind === 'tier-hijack-t1').length, 0);
    assert.equal(records.filter(r => r.kind === 'prune-recorded').length, 1,
      'the one pass on this step is the ordinary crossing, not a forced one');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0100: T1 alone reaches 45% or less: no fold row, no T3, queue stays armed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-t1-enough-'));
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');
  let hijackStep = false;
  let firstHijackProbe = -1;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: kit.llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      if (!hijackStep) return hijackPointAt(50_000);
      if (firstHijackProbe < 0) {
        firstHijackProbe = 1;
        return hijackPointAt(190_000);
      }
      return hijackPointAt(80_000);
    },
  });
  try {
    const session = makeMockSession('sess-t1-enough');
    for (let t = 1; t <= 14; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    const entry = initial.entry;

    mount.observe(session, session.emitUsage(105_000, 26, 1));
    await mount.runStep(session, { turn: 27, step: 1 });
    mount.observe(session, session.emitUsage(95_000, 27, 1));
    await mount.runStep(session, { turn: 28, step: 1 });
    assert.equal(entry.pruneTrigger.tierState.t2Queued, true);

    hijackStep = true;
    mount.observe(session, session.emitUsage(50_000, 28, 1));
    await mount.runStep(session, { turn: 29, step: 1 });

    const boundaryRow = records.filter(r => r.kind === 'prune-threshold').at(-1);
    assert.ok(boundaryRow !== undefined);
    assert.equal(boundaryRow['crossed'], false, 'the armed fold holds the fire');
    assert.equal(boundaryRow['tierReason'], 'queued-tier-2',
      'the host point is behind, so the skip line does not stand the fire down');
    assert.equal(boundaryRow['hostPoint'], 100_000, 'the point is still reported beside it');
    assert.equal(boundaryRow['rearmAt'], 139_999,
      'the target is baseline + bar bounded under the stop line, never the point');
    assert.equal(boundaryRow['rearmCapped'], true, 'the stop line is the cap the row names');
    assert.equal(boundaryRow['t2Queued'], true, 'the armed queue still waits for the point');
    const forced = records.filter(r => r.kind === 'tier-hijack-t1');
    assert.equal(forced.length, 1, 'the armed queue runs one forced tier-1 pass');
    assert.equal(forced[0]?.['reason'], 'hijack-forced', 'the hijack forces the pass');
    assert.equal(forced[0]?.['outcome'], 'finished');
    assert.equal(forced[0]?.['postPassReading'], 80_000,
      'the forced pass\' post-pass reading is the one priced');
    const finishedHijack = records.filter(r => r.kind === 'tier-hijack');
    assert.equal(finishedHijack.length, 1, 'the forced pass ends the hijack');
    assert.equal(finishedHijack[0]?.['decision'], 't1-sufficient',
      'the hijack ends at the 45% line with no fold');
    assert.equal(finishedHijack[0]?.['forcedT1'], true, 'the row names its own forced pass');
    assert.equal(finishedHijack[0]?.['reading'], 80_000,
      'the finished pass\' post-pass reading is the one priced');
    assert.equal(records.filter(r => r.kind === 't2-folded').length, 0,
      'no tier-2 row is written');
    assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0,
      'no tier-3 row is written');
    assert.equal(records.filter(r => r.kind === 't3-compact-ask').length, 0,
      'no model call leaves the seam');
    assert.equal(records.filter(r => r.kind === 't2-fold-skipped').length, 0,
      'the dry fold is never priced');
    assert.equal(kit.compactionAsks(), 0);
    assert.equal(entry.pruneTrigger.tierState.t2Queued, false,
      'the hijack examined the armed queue and spent it at the 45% line');
    assert.equal(entry.pruneTrigger.tierState.t2Count, 0);
    assert.equal(entry.pruneTrigger.tierState.t1Count, 1,
      'the 105,000 crossing was the cycle\'s one fire; the forced pass re-runs none');
    const stored = JSON.parse(readFileSync(
      join(root, 'sessions', session.id, PRUNE_ROUND_FILE), 'utf8')) as {
        trigger?: Record<string, unknown>;
      };
    assert.equal(stored.trigger?.['t2Queued'], false,
      'the spent queue is durable');

    hijackStep = false;
    mount.observe(session, session.emitUsage(40_000, 29, 1));
    await mount.runStep(session, { turn: 30, step: 1 });
    assert.equal(entry.pruneTrigger.tierState.t1Failed45, false,
      'the next observation records the pass reached the 45% line');
    assert.equal(records.filter(r => r.kind === 't2-folded' || r.kind === 't3-summarized'
      ).length, 0,
      'the forced pass was the step\'s only round: no fold and no splice follows');
    assert.equal(records.filter(r => r.kind === 'tier-hijack').length, 1,
      'the one hijack row is the forced pass\'s own t1-sufficient ending');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function armQueuedTier2(mount: ReturnType<typeof createRacoonsMount>,
  session: MockSession, postReading = 95_000): Promise<RacoonsSessionEntry> {
  for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 10_000);
  const initial = await mount.runStep(session, { turn: 26, step: 1 });
  const entry = initial.entry;
  mount.observe(session, session.emitUsage(105_000, 26, 1));
  await mount.runStep(session, { turn: 27, step: 1 });
  mount.observe(session, session.emitUsage(postReading, 27, 1));
  await mount.runStep(session, { turn: 28, step: 1 });
  assert.equal(entry.pruneTrigger.tierState.t2Queued, true, 'the queue is armed');
  return entry;
}

function journalSink(records: RacoonsJournalRecord[]) {
  return (kind: RacoonsJournalRecord['kind'], fields: Record<string, unknown>): void => {
    records.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord);
  };
}

test('ADR-0099 R-A: a hijack that returns at an unknown soft line leaves the spent queue durable',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-spent-early-'));
    const records: RacoonsJournalRecord[] = [];
    const sessionId = 'sess-spent-early';
    try {
      const target = resolveSessionStorage(root, sessionId);
      writePruneRound(target, 2, journalSink(records), sessionId, {
        lastFireUsage: 95_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: 'post-t1',
        t1Count: 1,
        t2Count: 0,
        t1Failed45: true,
        t2Queued: true,
      });
  const trigger = new PruneWindowTrigger(null, 100_000, HISTORIC_TIERED);
      trigger.restore(readPruneTriggerState(target, undefined, sessionId)!);
      assert.equal(trigger.tierTwoQueued, true, 'the seeded latch queues tier 2');
      const entry = { sessionId, pruneRounds: 2, pruneTrigger: trigger,
        latchBaselineScale: null } as unknown as RacoonsSessionEntry;
      const session = makeMockSession(sessionId);
      const estimate = { contentTokens: 120_000, prefixTokens: 0, totalTokens: 120_000 };
      const outcome = await runHijackPoint({
        session, entry,
    tiered: HISTORIC_TIERED,
        turn: 1,
        step: 1,
        reading: 120_000,
        estimate,
        prefix: null,
        llm: undefined,
        target,
        journal: journalSink(records),
        syncPass: () => {},
        measureRequest: () => estimate,
        hijack: { reading: 120_000, thresholdTokens: 100_000, windowTokens: 200_000,
          source: 'host' },
      });
      assert.equal(outcome.tier, null);
      assert.equal(records.find(r => r.kind === 'tier-hijack')?.['reason'], 'no-soft-line',
        'the early return ran');
      const written = JSON.parse(readFileSync(
        join(root, 'sessions', sessionId, PRUNE_ROUND_FILE), 'utf8')) as {
          trigger?: Record<string, unknown>;
        };
      assert.equal(written.trigger?.['t2Queued'], false, 'the spent queue is stored');
      assert.equal(written.trigger?.['t1Failed45'], false,
        'and the stored pair never disagrees');
  const resumed = new PruneWindowTrigger(null, 100_000, HISTORIC_TIERED);
      resumed.restore(readPruneTriggerState(target, undefined, sessionId)!);
      assert.equal(resumed.tierTwoQueued, false,
        'a restart does not resurrect the spent queue');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0099 R-A: a crash after the tier-3 rows land cannot re-hijack or pay again',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-spent-t3-'));
    const records: RacoonsJournalRecord[] = [];
    const sessionId = 'sess-spent-t3';
    const target = resolveSessionStorage(root, sessionId);
    let compactionCalls = 0;
    let queuedAtT3: boolean | null = null;
    const llm: DshLlmService = {
      async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
        if (options['purpose'] === 'compaction') {
          compactionCalls += 1;
          const stored = readPruneTriggerState(target, undefined, sessionId);
  const restart = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
          if (stored !== null) restart.restore(stored);
          queuedAtT3 = restart.tierTwoQueued;
          yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
          yield { type: 'usage', usage: { inputTokens: 4000, outputTokens: 20,
            cacheReadTokens: 3000 } };
          yield { type: 'finish', reason: 'stop' };
          return;
        }
        const text = lastAskText(options);
        if (text.includes('maps every index above to its decision')) {
          const indices = askIndices(text);
          yield { type: 'text-delta', index: 0,
            text: `{${indices.map(index => `"${index}":{"keepall":true}`).join(',')}}` };
          yield { type: 'finish', reason: 'stop' };
          return;
        }
        yield { type: 'text-delta', index: 0, text: '' };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneAskGrammar: '3option',
      tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
    });
    let hijackStep = false;
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm,
      journal: (record) => { records.push(record); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => hijackPointAt(hijackStep ? 120_000 : 50_000),
    });
    try {
      const session = makeMockSession(sessionId);
      for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, 'tiny', 200);
      await mount.runStep(session, { turn: 9, step: 1 });
      mount.observe(session, session.emitUsage(105_000, 9, 1));
      await mount.runStep(session, { turn: 10, step: 1 });
      hijackStep = true;
      mount.observe(session, session.emitUsage(95_000, 10, 1));
      await mount.runStep(session, { turn: 11, step: 1 });
      hijackStep = false;
      mount.observe(session, session.emitUsage(150_000, 11, 1));
      await mount.runStep(session, { turn: 12, step: 1 });
      assert.equal(compactionCalls, 1, 'the measured reading bought tier 3 once');
      assert.equal(queuedAtT3, false,
        'the stored trigger is already spent before the tier-3 rows land');
    } finally {
      await mount.close();
    }
    const secondRecords: RacoonsJournalRecord[] = [];
    let secondCompactions = 0;
    const second = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: {
        async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
          if (options['purpose'] === 'compaction') secondCompactions += 1;
          yield { type: 'finish', reason: 'stop' };
        },
      },
      journal: (record) => { secondRecords.push(record); },
      hostCompaction: async () => hijackPointAt(40_000),
    });
    const resumed = makeMockSession(sessionId);
    for (let t = 1; t <= 8; t += 1) resumed.appendTurn(t, 1, 'tiny', 200);
    try {
      await second.runStep(resumed, { turn: 13, step: 1 });
      assert.equal(secondRecords.filter(r => r.kind === 'tier-hijack').length, 0,
        'the restart runs no hijack');
      assert.equal(secondCompactions, 0, 'and pays for no second tier 3');
    } finally {
      await second.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0099 R-A: an old stored file without the explicit field still restores the queue',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-old-file-'));
    const records: RacoonsJournalRecord[] = [];
    try {
      const target = resolveSessionStorage(root, 'sess-old-file');
      writePruneRound(target, 1, journalSink(records), 'sess-old-file', {
        lastFireUsage: 95_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: 'post-t1',
        t1Count: 1,
        t2Count: 0,
        t1Failed45: true,
      });
      const state = readPruneTriggerState(target, undefined, 'sess-old-file');
      assert.ok(state !== null);
      assert.equal('t2Queued' in state, false, 'the file predates the explicit field');
  const trigger = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
      trigger.restore(state);
      assert.equal(trigger.tierTwoQueued, true,
        'the old 45% miss still derives a queued tier 2');

      writePruneRound(target, 2, journalSink(records), 'sess-old-file', {
        lastFireUsage: 95_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: 'post-t1',
        t1Count: 1,
        t2Count: 0,
        t1Failed45: true,
        t2Queued: false,
      });
      const spent = readPruneTriggerState(target, undefined, 'sess-old-file');
      assert.ok(spent !== null);
      assert.equal(spent.t2Queued, false, 'the explicit queue is read back');
  const spentTrigger = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
      spentTrigger.restore(spent);
      assert.equal(spentTrigger.tierTwoQueued, false,
        'a spent queue cannot be derived back from the stale miss fact');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1390: every latch a write site can produce survives the round store', () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-roundtrip-'));
  const records: RacoonsJournalRecord[] = [];
  try {
    const target = resolveSessionStorage(root, 'sess-roundtrip');
    const built = () => {
      const trigger = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
      return trigger;
    };
    const latches: Record<string, PruneWindowTriggerState> = {};
    latches['fresh'] = built().snapshot();
    const pass = built();
    pass.notePassCompleted();
    pass.observeTier(120_000);
    latches['pass'] = pass.snapshot();
    const over = built();
    over.noteT1Completed();
    over.observeTier(120_000);
    latches['post-t1-over'] = over.snapshot();
    const under = built();
    under.noteT1Completed();
    under.observeTier(80_000);
    latches['post-t1-under'] = under.snapshot();
    const cold = built();
    cold.noteColdBoundary();
    cold.observeTier(100_000);
    latches['cold'] = cold.snapshot();
    const fold = built();
    fold.noteT2FoldCompleted();
    fold.observeTier(120_000);
    latches['fold'] = fold.snapshot();
    latches['fold-owes-summary'] = { ...latches['fold']!, t3Pending: true };
    for (const [name, latch] of Object.entries(latches)) {
      writePruneRound(target, 1, journalSink(records), 'sess-roundtrip',
        withTriggerScale(latch, 'host', { windowTokens: 200_000, model: 'mock' }));
      const read = readPruneTriggerState(target, undefined, 'sess-roundtrip');
      assert.ok(read !== null, `${name}: the record is not refused whole`);
      const expected = withTriggerScale(latch, 'host',
        { windowTokens: 200_000, model: 'mock' });
      for (const field of Object.keys(expected)) {
        assert.deepEqual(read[field as keyof typeof read], expected[field as keyof typeof expected],
          `${name}: ${field} survives the round trip`);
      }
      const one = built();
      one.restore(latch);
      const two = built();
      two.restore(read);
      assert.equal(two.t1StoodDown, one.t1StoodDown,
        `${name}: the restored latch answers the verdict the running one answered`);
      assert.equal(two.tierTwoQueued, one.tierTwoQueued, `${name}: the queue survives`);
      assert.equal(two.tierThreePending, one.tierThreePending, `${name}: the owed summary survives`);
      assert.deepEqual(two.snapshot(), one.snapshot(), `${name}: the latch is the same latch`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1061: sameTriggerState tells a latch written at the other scale', () => {
  const state: PruneWindowTriggerState = {
    lastFireUsage: 95_000,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: 'post-t1',
    t1Count: 1,
    t2Count: 0,
    t1Failed45: true,
    t2Queued: true,
  };
  const hostScale = { ...state, scale: 'host' as const };
  const localScale = { ...state, scale: 'local' as const };
  assert.equal(sameTriggerState(hostScale, localScale), false,
    'a baseline set from host tokens is not the one a local reading set');
  assert.equal(sameTriggerState(hostScale, { ...hostScale }), true);
  assert.equal(sameTriggerState(state, hostScale), false,
    'a state that states no scale is not a host-tagged one');

  const full: StoredTriggerState = {
    lastFireUsage: 120_000, belowSinceFire: false, baselinePending: false,
    baselineReason: 'post-t1', t1Count: 1, t2Count: 2, t1Failed45: true, t2Queued: true,
    t3Pending: true, rebuildBaseline: true, pointBaselineConsumed: true,
    pointFireConsumed: true, lineArmBaseline: true, baselineFromEstimate: true,
    baselineOverPassLine: true, baselineFromCompaction: true,
    scale: 'host', windowTokens: 200_000, windowModel: 'p/m',
  };
  assert.deepEqual([...STORED_TRIGGER_FIELDS].sort(), Object.keys(full).sort(),
    'the case fills every stored field');
  for (const key of STORED_TRIGGER_FIELDS) {
    const changed: Record<string, unknown> = { ...full };
    const now = changed[key];
    changed[key] = typeof now === 'number' ? now + 1
      : typeof now === 'boolean' ? !now : `${String(now)}-other`;
    assert.equal(sameTriggerState(full, changed as unknown as StoredTriggerState), false,
      `a change to ${key} is a different latch`);
    assert.equal(sameTriggerState(full, { ...full }), true, `the same ${key} is the same latch`);
  }
});

function lockTestMount(root: string, records: RacoonsJournalRecord[], probing:
  { high: boolean }, probeCalls: { count: number }): ReturnType<typeof createRacoonsMount> {
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  return createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      probeCalls.count += 1;
      return hijackPointAt(probing.high ? 190_000 : 50_000);
    },
  });
}

test('ADR-0099 R-B: a held host compaction lock stands the hijack down, and its end frees it',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-lock-'));
    const records: RacoonsJournalRecord[] = [];
    const probing = { high: false };
    const probeCalls = { count: 0 };
    const mount = lockTestMount(root, records, probing, probeCalls);
    try {
      const session = makeMockSession('sess-lock');
      const entry = await armQueuedTier2(mount, session);
      session.append('compaction/start', { cause: 'manual' });
      probing.high = true;
      const probesBefore = probeCalls.count;
      await mount.runStep(session, { turn: 29, step: 1 });
      const lockLines = records.filter(r => r.kind === 'tier-hijack-lock'
        && r['sessionId'] === session.id);
      assert.equal(lockLines.length, 1, 'the held lock is journaled by name');
      assert.equal(records.filter(r => r.kind === 'tier-hijack'
        && r['sessionId'] === session.id).length, 0, 'no hijack runs behind the lock');
      assert.equal(records.filter(r => r.kind === 'tier-hijack-t1'
        && r['sessionId'] === session.id).length, 0, 'no forced tier-1 pass either');
      assert.equal(probeCalls.count, probesBefore, 'the prediction is not even consulted');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, true, 'the queue stays intact');
      assert.equal(entry.pruneTrigger.tierState.t1Failed45, true,
        'the T2-line miss stays armed, so the hijack handler did not consume it');
      assert.equal(records.filter(r => r.kind === 't2-folded' || r.kind === 't3-summarized'
        || r.kind === 't3-compact-ask').length, 0, 'no row and no paid call');

      session.append('compaction/end', {});
      await mount.runStep(session, { turn: 30, step: 1 });
      assert.ok(records.some(r => r.kind === 'tier-hijack' && r['sessionId'] === session.id),
        'a closed compaction no longer blocks the hijack');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false, 'the hijack spent the queue');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

function prunerTestMount(root: string, records: RacoonsJournalRecord[],
  pruned: string[], remeasured: number,
  phase: { hijack: boolean; calls: number }): ReturnType<typeof createRacoonsMount> {
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    tieredCompaction: HISTORIC_TIERED,
  });
  return createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: tierLlm('keepall').llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostToolResultPruner: {
      pruneSession: (session: DshMountSession) => { pruned.push(session.id); },
    },
    hostCompaction: async () => {
      if (!phase.hijack) return hijackPointAt(50_000);
      phase.calls += 1;
      return hijackPointAt(phase.calls <= 1 ? 190_000 : remeasured);
    },
  });
}

test('ADR-0099 R-C: a host prune that reaches under the threshold stands the hijack down',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-pruned-'));
    const records: RacoonsJournalRecord[] = [];
    const pruned: string[] = [];
    const phase = { hijack: false, calls: 0 };
    const mount = prunerTestMount(root, records, pruned, 80_000, phase);
    try {
      const session = makeMockSession('sess-pruned');
      const entry = await armQueuedTier2(mount, session, 120_000);
      phase.hijack = true;
      await mount.runStep(session, { turn: 29, step: 1 });
      assert.deepEqual(pruned, [session.id], 'the host pruner ran once');
      const line = records.find(r => r.kind === 'tier-hijack-prune');
      assert.ok(line !== undefined, 'the prune standdown is journaled by name');
      assert.equal(line['decision'], 'stand-down');
      assert.equal(line['reading'], 80_000);
      assert.equal(records.filter(r => r.kind === 'tier-hijack').length, 0,
        'the hijack does not run after the prune');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, true, 'the queue stays intact');
      assert.equal(records.filter(r => r.kind === 't2-folded' || r.kind === 't3-summarized'
        || r.kind === 't3-compact-ask').length, 0, 'no row and no paid call');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0099 R-C: a host prune that stays over the threshold lets the hijack proceed',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-pruned-over-'));
    const records: RacoonsJournalRecord[] = [];
    const pruned: string[] = [];
    const phase = { hijack: false, calls: 0 };
    const mount = prunerTestMount(root, records, pruned, 110_000, phase);
    try {
      const session = makeMockSession('sess-pruned-over');
      const entry = await armQueuedTier2(mount, session, 120_000);
      phase.hijack = true;
      await mount.runStep(session, { turn: 29, step: 1 });
      assert.deepEqual(pruned, [session.id]);
      assert.equal(records.find(r => r.kind === 'tier-hijack-prune')?.['decision'], 'proceed');
      const hijack = records.find(r => r.kind === 'tier-hijack');
      assert.ok(hijack !== undefined, 'the hijack runs on the pruned surface');
      assert.equal(hijack['reading'], 110_000, 'the re-measured reading is the fold input');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false);
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1457: a host pruner published after the mount is used at the hijack', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-pruner-late-'));
  const records: RacoonsJournalRecord[] = [];
  const pruned: string[] = [];
  const phase = { hijack: false, calls: 0 };
  let published: DshToolResultPruner | undefined;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm: tierLlm('keepall').llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostToolResultPrunerOf: () => published,
    hostCompaction: async () => {
      if (!phase.hijack) return hijackPointAt(50_000);
      phase.calls += 1;
      return hijackPointAt(phase.calls <= 1 ? 190_000 : 80_000);
    },
  });
  try {
    const session = makeMockSession('sess-pruner-late');
    const entry = await armQueuedTier2(mount, session, 120_000);
    published = { pruneSession: (live: DshMountSession) => { pruned.push(live.id); } };
    phase.hijack = true;
    await mount.runStep(session, { turn: 29, step: 1 });
    assert.deepEqual(pruned, [session.id], 'the late-published host pruner ran once');
    const line = records.find(record => record.kind === 'tier-hijack-prune');
    assert.ok(line !== undefined, 'the prune stand-down is journaled by name');
    assert.equal(line['decision'], 'stand-down');
    assert.equal(records.filter(record => record.kind === 'tier-hijack').length, 0,
      'the hijack did not run after the late host prune');
    assert.equal(entry.pruneTrigger.tierState.t2Queued, true, 'the queue stays intact');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0099 R3/R-D: the write rule admits floor(0.45 × W) and rejects one token more',
  () => {
  const softLine = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED)
      .t2SoftLine;
    assert.equal(softLine, 90_001, 'the latch soft line is the first reading over 45%');
    assert.equal(foldReachesLine(90_000, softLine!), true,
      'exactly floor(0.45 x W) is at or below the line and is written');
    assert.equal(foldReachesLine(90_001, softLine!), false,
      'one token over the line writes no tier-2 row and runs tier 3');
  });

test('ADR-0104/0126: the 200,000 host point caps nothing; the 134,464 row waits for growth and the pre-step arm at the line runs the pass and T3',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-adr0104-cap-'));
    const records: RacoonsJournalRecord[] = [];
    const kit = tierLlm('keepall');
    let probeCalls = 0;
    let hostReading = 40_000;
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      pruneAskGrammar: '3option',
      tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      journal: record => { records.push(record); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => {
        probeCalls += 1;
        return { found: true, reading: hostReading, thresholdTokens: 134_464,
          windowTokens: 200_000, source: 'host' };
      },
    });
    try {
      const session = makeMockSession('sess-adr0104-cap');
      for (let t = 1; t <= 20; t += 1) session.appendTurn(t, 1, `seed${t}`, 10_000);
      const initial = await mount.runStep(session, { turn: 21, step: 1 });
      const entry = initial.entry;
      entry.pruneTrigger.restore({
        lastFireUsage: 40_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: null,
        t1Count: 1,
        t2Count: 0,
        t1Failed45: false,
        t2Queued: false,
        rebuildBaseline: true,
      });
      entry.latchBaselineScale = 'host';
      entry.hostReadingSeen = true;
      assert.deepEqual(entry.triggerView(), {
        rebuildBaseline: true,
        baselineTokens: 40_000,
        thresholdTokens: 100_000,
        hostPointTokens: 134_464,
        hostPointSource: 'host',
        rearmAt: 139_999,
        rearmCapped: true,
      });
      records.length = 0;
      hostReading = 134_464;
      mount.observe(session, session.emitUsage(134_464, 21, 2));
      await mount.runStep(session, { turn: 21, step: 2 });
      const rows = records.filter(record => record['kind'] === 'prune-threshold');
      assert.equal(rows.length, 1, 'one boundary evaluated the bar');
      const row = rows[0]!;
      assert.equal(row['estimatedTokens'], 134_464);
      assert.equal(row['barReading'], 'host-billed-prompt',
        'the bar is judged against the host-billed reading, never the local estimate');
      assert.equal(row['threshold'], 100_000, 'the stored bar stays the static threshold');
      assert.equal(row['hostPoint'], 134_464, 'the point is still reported beside the target');
      assert.equal(row['rearmAt'], 139_999,
        'the target is baseline + bar bounded under the stop line, never the point');
      assert.equal(row['rearmCapped'], true,
        'the stop line bounded it to one under the line; the point still bounds nothing');
      assert.equal(row['crossed'], false, 'the point fires no tier 1 by arithmetic');
      assert.equal(row['tier'], null);
      assert.equal(row['tierReason'], 'no-growth',
        'a reading under baseline + bar waits, whatever the point says');
      assert.equal(row['t2Queued'], false, 'no tier-1 pass ran, so nothing is queued');
      assert.equal(kit.pruneAsks(), 1,
        'ADR-0129 decision 4: the point runs the chain, one forced tier-1 pass');
      const pointHijack = records.find(record => record['kind'] === 'tier-hijack');
      assert.ok(pointHijack !== undefined,
        'the point runs the chain whether or not a hold stands');
      assert.equal(pointHijack['decision'], 'write-t2',
        'the fold is written at the point');

      records.length = 0;
      hostReading = 140_000;
      mount.observe(session, session.emitUsage(140_000, 21, 3));
      await mount.runStep(session, { turn: 21, step: 3 });
      const measureRow = records.filter(record => record['kind'] === 'prune-threshold').at(-1);
      assert.ok(measureRow !== undefined);
      assert.equal(measureRow['estimatedTokens'], 140_000);
      assert.equal(measureRow['tierReason'], 'baseline',
        'the fold\'s measured result is this boundary\'s baseline');
      assert.equal(measureRow['t2Queued'], true, 'over the line, so the summary is owed');
      assert.equal(records.filter(record => record['kind'] === 't3-summarized').length, 1,
        'the measured reading after the fold buys the summary');
      const t3Row = records.find(record => record['kind'] === 'tier-hijack'
        && record['decision'] === 'run-t3');
      assert.ok(t3Row !== undefined, 'the owed summary names itself');

      records.length = 0;
      hostReading = 4_000;
      mount.observe(session, session.emitUsage(4_000, 21, 4));
      await mount.runStep(session, { turn: 21, step: 4 });
      assert.ok(kit.pruneAsks() >= 1, 'no second pass after the fold');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test('ADR-0105/0129: a first host row at the 134,464 point fires tier 1 and the point writes the fold',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-first-host-200k-'));
    const records: RacoonsJournalRecord[] = [];
    const kit = tierLlm('keepall');
    let probeCalls = 0;
    let hostReading = 50_000;
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      pruneAskGrammar: '3option',
      tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4, tierLineRatio: 0.9 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      journal: record => { records.push(record); },
      estimateMessage: hostEstimateMessage,
      hostCompaction: async () => {
        probeCalls += 1;
        return { found: true, reading: hostReading, thresholdTokens: 134_464,
          windowTokens: 200_000, source: 'host' };
      },
    });
    try {
      const session = makeMockSession('sess-first-host-200k');
      for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);

      const first = await mount.runStep(session, { turn: 26, step: 1 });
      const entry = first.entry;
      assert.equal(entry.triggerView().hostPointTokens, 134_464,
        'unresolved reserved tokens take the documented-defaults point');
      assert.equal(entry.pruneTrigger.tierState.t2Queued, false,
        'the local line arms nothing');

      records.length = 0;
      probeCalls = 0;
      hostReading = 134_464;
      mount.observe(session, session.emitUsage(134_464, 26, 1));
      await mount.runStep(session, { turn: 27, step: 1 });

      const hostRow = records.find(record => record['kind'] === 'prune-threshold');
      assert.ok(hostRow !== undefined);
      assert.equal(hostRow['estimatedTokens'], 134_464);
      assert.equal(hostRow['tierReason'], 't1', 'the first host row crosses the bar');
      assert.equal(hostRow['crossed'], true);
      assert.equal(hostRow['t2Queued'], false, 'a fire arms nothing');
      const hijack = records.find(record => record['kind'] === 'tier-hijack');
      assert.ok(hijack !== undefined, 'the point runs the chain in this same step');
      assert.equal(hijack['decision'], 'write-t2',
        'the fold is written at the point (ADR-0129 decision 4)');
      assert.ok(records.indexOf(hostRow) < records.indexOf(hijack),
        'the boundary row, then the fold');
      assert.equal(records.filter(record => record['kind'] === 't2-fold-skipped').length, 0);
      assert.ok(records.some(record => record['kind'] === 't2-folded'
        || record['kind'] === 't2-fold-skipped' || record['kind'] === 't3-compact-ask'),
      'the fold is written at the point, or the host refuses it by name');
      const fold = records.find(record => record['kind'] === 't2-folded');
      assert.equal(fold?.['foldCountVerdict'], 'under',
        'the count of the folded chat is under the line by more than the band');
      assert.equal(fold?.['tier3Decision'], 'next-billed-reading');
      assert.equal(records.filter(record => record['kind'] === 't3-summarized').length, 0,
        'tier 3 waits for the reading billed after the fold');
      assert.equal(kit.pruneAsks(), 1, 'one forced tier-1 ask');
      assert.equal(kit.compactionAsks(), 0, 'no paid call in the fold\'s own step');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

function adr0104ProbeContext(withServices: boolean): DshMountContext {
  const meter = { measure: () => ({ totalTokens: 150_000 }) };
  const compactor = { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
  return {
    on: () => undefined,
    get: (name: string) => !withServices ? undefined
      : name === 'tokenMeter' ? meter : name === 'compaction' ? compactor : undefined,
  } as DshMountContext;
}

async function adr0104Policy(sessions: ReadonlyMap<string, RacoonsSessionEntry>,
  sessionId: string, windowTokens: number | null): Promise<Record<string, unknown>> {
  const response = await handlePolicyRequest({
    sessions,
    storageRoot: null,
    configWindowTokens: windowTokens,
    tiered: true,
  config: { pruneThresholdTokens: 100_000, tieredCompaction: HISTORIC_TIERED },
    readPolicy: () => { throw new Error('this test has no policy storage'); },
    savePolicy: () => { throw new Error('this test never writes policy'); },
  }, new Request(`http://127.0.0.1/cremator/policy?session=${encodeURIComponent(sessionId)}`));
  assert.equal(response.status, 200);
  return await response.json() as Record<string, unknown>;
}

test('ADR-0104: a header maxTokens overrides the model default at a configured window',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-adr0104-header-'));
    const kit = tierLlm('keepall');
    let modelInfoCalls = 0;
    kit.llm.resolveModelInfo = async () => {
      modelInfoCalls += 1;
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 8_192 };
    };
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      estimateMessage: hostEstimateMessage,
    });
    try {
      const session = makeMockSession('sess-adr0104-header');
      session.requestHeader = () => ({
        config: { provider: 'mock', model: 'mock-model', maxTokens: 44_000 },
        tools: [{ name: 'read', description: 'Read a file' }],
      });
      for (let t = 1; t <= 20; t += 1) session.appendTurn(t, 1, `seed${t}`, 10_000);
      const opened = await mount.sessionFor('sess-adr0104-header', session);
      assert.equal(modelInfoCalls, 1, 'the default ask goes out once at the open');
      assert.equal(opened.hostDefaultMaxTokens, 0, 'no value is invented at the open');
      await new Promise((done) => setTimeout(done, 20));
      mount.applySessionPolicyNow(session.id);
      const afterAnswer = mount.sessions.get(session.id);
      assert.equal(afterAnswer?.hostDefaultMaxTokens, 8_192,
        'the stored answer is in force at the next boundary');
      assert.equal(opened.hostReservedCompletionTokens, 44_000,
        'the header value wins over the model default');
      assert.equal(opened.hostReservedKnown, true);
      assert.equal(opened.triggerView().hostPointTokens, 90_464);
      const policy = await adr0104Policy(mount.sessions, session.id, 200_000);
      assert.equal((policy['trigger'] as Record<string, unknown>)['reservedCompletionTokens'], 44_000,
        'the panel receives the actual reply reserve behind the earlier dsh point');
      const effective = policy['effective'] as Record<string, unknown>;
      assert.equal(effective['t3Tokens'], 140_000,
        'ADR-0112: the reported T3 is the 70% tier line');
      assert.equal(effective['t3MaxPercent'], 99,
        'the reported ceiling is the range ceiling');

      const stepped = await mount.runStep(session, { turn: 21, step: 1 });
      assert.equal(stepped.entry.hostReservedCompletionTokens, 44_000);
      assert.equal(stepped.entry.triggerView().hostPointTokens, 90_464);
      assert.equal(modelInfoCalls, 1, 'the boundary adds no host call');
      const point = await createHostCompactionProbe(adr0104ProbeContext(true), kit.llm,
        (provider, model) => mount.storedWindowOf(provider, model),
        (provider, model) => mount.storedCompletionDefaultOf(provider, model))(
        session, { reading: null, windowTokens: null });
      assert.equal(point.found, true);
      if (point.found) assert.equal(point.thresholdTokens, 90_464);
      assert.equal(modelInfoCalls, 1, 'the probe adds no host call: the store already answers');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0139: at a configured window the open, the step and the probe share one ask for the pair',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-adr0139-one-ask-'));
    const kit = tierLlm('keepall');
    let asks = 0;
    const held: { land: () => void } = { land: () => {} };
    kit.llm.resolveModelInfo = () => {
      asks += 1;
      return new Promise((resolve) => {
        held.land = () => resolve({ context: { contextWindow: 200_000 }, defaultMaxTokens: 8_192 });
      });
    };
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      estimateMessage: hostEstimateMessage,
    });
    try {
      const session = makeMockSession('sess-adr0139-one-ask');
      session.requestHeader = () => ({
        config: { provider: 'mock', model: 'mock-model' },
        tools: [{ name: 'read', description: 'Read a file' }],
      });
      for (let t = 1; t <= 20; t += 1) session.appendTurn(t, 1, `seed${t}`, 10_000);
      const probe = createHostCompactionProbe(adr0104ProbeContext(true), kit.llm,
        (provider, model) => mount.storedWindowOf(provider, model),
        (provider, model) => mount.storedCompletionDefaultOf(provider, model));
      await mount.sessionFor(session.id, session);
      assert.equal(asks, 1, 'the open asks once and does not wait');
      assert.deepEqual(await probe(session, { reading: null, windowTokens: null }),
        { found: false, reason: 'host-window-unknown' },
      'the probe stands aside and sends no second ask');
      assert.equal(asks, 1, 'one ask for the pair');
      const first = await mount.runStep(session, { turn: 21, step: 1 });
      assert.equal(first.entry.hostDefaultMaxTokens, 0, 'nothing is in force yet, and nothing is invented');
      assert.equal(asks, 1, 'the step sends no second ask either');
      held.land();
      for (let turns = 0; turns < 50 && mount.modelWindows.size === 0; turns += 1) {
        await new Promise<void>((done) => setImmediate(done));
      }
      assert.equal(mount.modelWindows.get('mock\u0000mock-model'), 200_000,
        "the pair's own window is stored with the answer");
      const point = await probe(session, { reading: null, windowTokens: null });
      assert.equal(point.found, true, 'the probe reads the stored answer');
      if (point.found) assert.equal(point.thresholdTokens, 126_272,
        'the stored completion budget is taken off the point');
      const next = await mount.runStep(session, { turn: 22, step: 1 });
      assert.equal(next.entry.hostDefaultMaxTokens, 8_192,
        'the completion limit is in force at the next step');
      assert.equal(next.entry.triggerView().hostPointTokens, 126_272);
      assert.equal(asks, 1, 'still one ask for the pair');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0104: a model switch re-resolves the default once and recomputes the cap',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-adr0104-switch-'));
    const kit = tierLlm('keepall');
    let currentModel = 'mock-model';
    let currentDefault = 8_192;
    const lookups: string[] = [];
    kit.llm.resolveModelInfo = async () => {
      lookups.push(currentModel);
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: currentDefault };
    };
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      estimateMessage: hostEstimateMessage,
    });
    try {
      const session = makeMockSession('sess-adr0104-switch');
      session.requestHeader = () => ({
        config: { provider: 'mock', model: currentModel },
        tools: [{ name: 'read', description: 'Read a file' }],
      });
      for (let t = 1; t <= 20; t += 1) session.appendTurn(t, 1, `seed${t}`, 10_000);
      const opened = await mount.sessionFor('sess-adr0104-switch', session);
      assert.deepEqual(lookups, ['mock-model']);
      assert.equal(opened.triggerView().hostPointTokens, null,
        'no host point at the open, before the answer');

      const sameRoute = await mount.runStep(session, { turn: 21, step: 1 });
      assert.deepEqual(lookups, ['mock-model'], 'the boundary reuses the open answer');
      assert.equal(sameRoute.entry.triggerView().hostPointTokens, 126_272);

      currentModel = 'second-model';
      currentDefault = 16_384;
      const switched = await mount.runStep(session, { turn: 22, step: 1 });
      assert.deepEqual(lookups, ['mock-model', 'second-model']);
      assert.equal(switched.entry.windowTokens, 200_000,
        'the configured window stays authoritative');
      assert.equal(switched.entry.hostReservedCompletionTokens, 8_192,
        'the switch step keeps the value in force');
      assert.equal(switched.entry.hostDefaultMaxTokens, 8_192,
        'the completion limit while the answer is pending is the value in force, not zero');
      await new Promise(resolve => setTimeout(resolve, 20));
      const afterSwitch = await mount.runStep(session, { turn: 23, step: 1 });
      assert.equal(afterSwitch.entry.hostReservedCompletionTokens, 16_384,
        'the stored answer lands on the next boundary');
      assert.equal(afterSwitch.entry.triggerView().hostPointTokens, 118_080);
      const policy = await adr0104Policy(mount.sessions, session.id, 200_000);
      const effective = policy['effective'] as Record<string, unknown>;
      assert.equal(effective['t3Tokens'], 140_000,
        'ADR-0112: the T3 line is the 70% tier line in every model switch');
      assert.equal(effective['t3MaxPercent'], 99,
        'the reported ceiling is the range ceiling');

      currentModel = 'mock-model';
      currentDefault = 8_192;
      const back = await mount.runStep(session, { turn: 23, step: 1 });
      assert.deepEqual(lookups, ['mock-model', 'second-model'],
        'the per-model cache answers the switch back');
      assert.equal(back.entry.triggerView().hostPointTokens, 126_272);
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1170: the cremated carrier adds raw tier sums, survives unrelated writes, and drops the fork copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-cremated-store-'));
  try {
    const sessionId = 'sess-carrier';
    const target = resolveSessionStorage(root, sessionId);
    const roundPath = join(dirname(target.databasePath), PRUNE_ROUND_FILE);
    const records: RacoonsJournalRecord[] = [];
    const journal = (kind: RacoonsJournalRecord['kind'], fields: Record<string, unknown>) => {
      records.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord);
    };
    const zero = { shadowed: 0, replacement: 0, superseded: 0, removals: 0 };
    const zeros = { sessionId, t2: zero, t3: zero, atMs: 0 };

    assert.deepEqual(readCrematedSums(target, sessionId, journal), zeros);

    assert.equal(addCrematedSums(target, sessionId, 't2',
      { shadowed: 48, replacement: 8, superseded: 0, removals: 3 }, journal, 1_000), true);
    assert.equal(addCrematedSums(target, sessionId, 't2',
      { shadowed: 12, replacement: 4, superseded: 2, removals: 1 }, journal, 1_500), true);
    assert.equal(addCrematedSums(target, sessionId, 't3',
      { shadowed: 24, replacement: 6, superseded: 8, removals: 2 }, journal, 2_000), true);
    const carried = {
      sessionId,
      t2: { shadowed: 60, replacement: 12, superseded: 2, removals: 4 },
      t3: { shadowed: 24, replacement: 6, superseded: 8, removals: 2 },
      atMs: 2_000,
    };
    assert.deepEqual(readCrematedSums(target, sessionId, journal), carried);

    writePruneRound(target, 4, journal, sessionId, {
      lastFireUsage: 120_000, belowSinceFire: false, baselinePending: false,
    });
    assert.deepEqual(readCrematedSums(target, sessionId, journal), carried);

    const withUnknown = JSON.parse(readFileSync(roundPath, 'utf8')) as {
      cremated?: Record<string, unknown>;
    };
    writeFileSync(roundPath, JSON.stringify({ ...withUnknown,
      cremated: { ...withUnknown.cremated, unknownKey: 'drop-me' } }), 'utf8');
    writePruneRound(target, 5, journal, sessionId, null);
    assert.deepEqual(readCrematedSums(target, sessionId, journal), carried);
    const rebuilt = JSON.parse(readFileSync(roundPath, 'utf8')) as { cremated?: Record<string, unknown> };
    assert.equal(rebuilt.cremated?.['unknownKey'], undefined);

    writeFileSync(roundPath, JSON.stringify({ round: 1,
      cremated: { ...carried, sessionId: 'sess-parent' } }), 'utf8');
    assert.deepEqual(readCrematedSums(target, sessionId, journal), zeros);
    writePruneRound(target, 2, journal, sessionId, null);
    const afterForeign = JSON.parse(readFileSync(roundPath, 'utf8')) as Record<string, unknown>;
    assert.equal('cremated' in afterForeign, false);

    assert.equal(addCrematedSums(target, sessionId, 't2',
      { shadowed: 48, replacement: 8, superseded: 0, removals: 3 }, journal, 3_000), true);
    writePruneRound(target, 0, journal, sessionId, null, undefined, undefined, undefined, true);
    assert.deepEqual(readCrematedSums(target, sessionId, journal), zeros);
    const afterReset = JSON.parse(readFileSync(roundPath, 'utf8')) as Record<string, unknown>;
    assert.equal('cremated' in afterReset, false);

    writeFileSync(roundPath, JSON.stringify({ round: 1,
      cremated: { sessionId, t2: { shadowed: 5 }, t3: zero, atMs: 1 } }), 'utf8');
    const beforeRefusals = records.length;
    assert.deepEqual(readCrematedSums(target, sessionId, journal), zeros);
    assert.ok(records.slice(beforeRefusals).some(r =>
      r.kind === 'prune-round-error' && r['fact'] === 'cremated'), 'the malformed block is named');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1170: a malformed cremated carrier is carried, never zeroed, and refuses an add', () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-cremated-partial-'));
  try {
    const sessionId = 'sess-partial-carrier';
    const target = resolveSessionStorage(root, sessionId);
    const roundPath = join(dirname(target.databasePath), PRUNE_ROUND_FILE);
    const records: RacoonsJournalRecord[] = [];
    const journal = (kind: RacoonsJournalRecord['kind'], fields: Record<string, unknown>) => {
      records.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord);
    };
    const zero = { shadowed: 0, replacement: 0, superseded: 0, removals: 0 };
    const malformed = { sessionId, t2: { shadowed: 5 }, t3: zero, atMs: 1 };
    mkdirSync(dirname(target.databasePath), { recursive: true });
    writeFileSync(roundPath, JSON.stringify({ round: 1, cremated: malformed }), 'utf8');

    assert.deepEqual(readCrematedTierRead(target, sessionId, journal),
      { t2: zero, t3: zero, partial: true });

    writePruneRound(target, 2, journal, sessionId, null);
    assert.deepEqual(readCrematedTierRead(target, sessionId, journal),
      { t2: zero, t3: zero, partial: true }, 'the next read is still partial, not absent');
    const afterRound = JSON.parse(readFileSync(roundPath, 'utf8')) as {
      readonly cremated?: unknown;
    };
    assert.deepEqual(afterRound.cremated, malformed, 'the malformed block rides the round write');

    const beforeAdd = readFileSync(roundPath, 'utf8');
    const beforeErrors = records.length;
    assert.equal(addCrematedSums(target, sessionId, 't2',
      { shadowed: 48, replacement: 8, superseded: 0, removals: 3 }, journal, 3_000), false);
    assert.equal(readFileSync(roundPath, 'utf8'), beforeAdd, 'the carrier is byte-unchanged');
    assert.ok(records.slice(beforeErrors).some(r =>
      r.kind === 'prune-round-error' && r['fact'] === 'cremated'
      && String(r['reason']).includes('partial carrier')), 'the refused add names the partial carrier');

    const valid = { sessionId, t2: zero, t3: zero, atMs: 2_000, unknownKey: 'drop-me' };
    writeFileSync(roundPath, JSON.stringify({ round: 3, cremated: valid }), 'utf8');
    writePruneRound(target, 3, journal, sessionId, null);
    const normalized = JSON.parse(readFileSync(roundPath, 'utf8')) as {
      readonly cremated?: Record<string, unknown>;
    };
    assert.deepEqual(normalized.cremated, { sessionId, t2: zero, t3: zero, atMs: 2_000 },
      'a valid block is rebuilt, unknown key dropped');
    assert.equal(readCrematedTierRead(target, sessionId, journal).partial, false);
    assert.equal(addCrematedSums(target, sessionId, 't2',
      { shadowed: 10, replacement: 2, superseded: 0, removals: 1 }, journal, 4_000), true);
    assert.deepEqual(readCrematedSums(target, sessionId, journal), {
      sessionId,
      t2: { shadowed: 10, replacement: 2, superseded: 0, removals: 1 },
      t3: zero,
      atMs: 4_000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1170: a landed tier 2 fold carries its exact raw byte sums', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-cremated-t2-'));
  const records: RacoonsJournalRecord[] = [];
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: '' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  let hostReading = 50_000;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (r) => { records.push(r); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => ({ found: true, reading: hostReading,
      thresholdTokens: 100_000, windowTokens: 200_000, source: 'host' }),
  });
  try {
    const session = makeMockSession('sess-cremated-t2');
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    assert.equal(initial.entry.pruneTrigger.tierState.t2Queued, false,
      'ADR-0129: a bare reading arms nothing');
    mount.observe(session, session.emitUsage(120_000, 26, 1));
    await mount.runStep(session, { turn: 26, step: 2 });
    await mount.runStep(session, { turn: 26, step: 3 });
    assert.equal(initial.entry.pruneTrigger.tierState.t2Queued, true,
      'the pass result over the line is the hold');
    await mount.runStep(session, { turn: 27, step: 1 });
    mount.observe(session, session.emitUsage(105_000, 27, 1));
    await mount.runStep(session, { turn: 28, step: 1 });
    mount.observe(session, session.emitUsage(95_000, 28, 1));
    await mount.runStep(session, { turn: 29, step: 1 });
    mount.observe(session, session.emitUsage(50_000, 29, 1));
    await mount.runStep(session, { turn: 30, step: 1 });
    mount.observe(session, session.emitUsage(130_000, 30, 1));
    await mount.runStep(session, { turn: 31, step: 1 });
    mount.observe(session, session.emitUsage(125_000, 31, 1));
    await mount.runStep(session, { turn: 32, step: 1 });
    hostReading = 110_000;
    await mount.runStep(session, { turn: 33, step: 1 });

    const t2Line = records.find(r => r.kind === 't2-folded');
    assert.ok(t2Line !== undefined, 'the queued tier 2 landed at the host hijack');
    assert.equal(records.filter(r => r.kind === 't3-summarized').length, 0);
    const foldedNode = session.surfaceNodes
      .map(seq => session.eventAt!(seq))
      .find(event => String(event?.type) === 'user/message'
        && (event?.data as Record<string, unknown>)['source'] !== undefined
        && ((event?.data as Record<string, unknown>)['source'] as Record<string, unknown>)['kind']
          === 'compact-checkpoint'
        && ((event?.data as Record<string, unknown>)['source'] as Record<string, unknown>)['plugin']
          === 'cremator');
    assert.ok(foldedNode !== undefined, 'the folded replacement stands on the surface');
    const facts = (foldedNode.data as Record<string, unknown>)['racoonsBytes'] as {
      readonly shadowedByteCount: number; readonly replacementByteCount: number;
      readonly supersededReplacementBytes: number; readonly removalCount: number;
    };
    assert.equal(typeof facts, 'object');
    const target = resolveSessionStorage(root, session.id);
    const carrier = readCrematedSums(target, session.id);
    assert.equal(carrier.sessionId, session.id);
    assert.deepEqual(carrier.t2, {
      shadowed: facts.shadowedByteCount,
      replacement: facts.replacementByteCount,
      superseded: facts.supersededReplacementBytes,
      removals: facts.removalCount,
    }, 'the carrier holds the landed row\'s own raw facts');
    assert.equal(carrier.t2.removals, t2Line['shadowedNodes']);
    assert.deepEqual(carrier.t3, { shadowed: 0, replacement: 0, superseded: 0, removals: 0 });
    assert.ok(Number.isSafeInteger(carrier.atMs) && carrier.atMs > 0);

    const stored = JSON.parse(readFileSync(
      join(dirname(target.databasePath), PRUNE_ROUND_FILE), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(stored['cremated'], carrier);
    assert.deepEqual(Object.keys(carrier).sort(), ['atMs', 'sessionId', 't2', 't3']);
    assert.deepEqual(Object.keys(carrier.t2).sort(),
      ['removals', 'replacement', 'shadowed', 'superseded']);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1170: a refused tier 2 fold adds nothing and a landed tier 3 keeps separate sums', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-cremated-t3-'));
  const records: RacoonsJournalRecord[] = [];
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: '' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  let hostReading = 50_000;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (r) => { records.push(r); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => ({ found: true, reading: hostReading,
      thresholdTokens: 100_000, windowTokens: 200_000, source: 'host' }),
  });
  try {
    const session = makeMockSession('sess-cremated-t3');
    for (let t = 1; t <= 25; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const initial = await mount.runStep(session, { turn: 26, step: 1 });
    assert.equal(initial.entry.pruneTrigger.tierState.t2Queued, false,
      'ADR-0129: a bare reading arms nothing');
    mount.observe(session, session.emitUsage(120_000, 26, 1));
    await mount.runStep(session, { turn: 26, step: 2 });
    await mount.runStep(session, { turn: 26, step: 3 });
    assert.equal(initial.entry.pruneTrigger.tierState.t2Queued, true,
      'the pass result over the line is the hold');
    await mount.runStep(session, { turn: 27, step: 1 });
    mount.observe(session, session.emitUsage(105_000, 27, 1));
    await mount.runStep(session, { turn: 28, step: 1 });
    mount.observe(session, session.emitUsage(95_000, 28, 1));
    await mount.runStep(session, { turn: 29, step: 1 });
    mount.observe(session, session.emitUsage(50_000, 29, 1));
    await mount.runStep(session, { turn: 30, step: 1 });
    mount.observe(session, session.emitUsage(130_000, 30, 1));
    await mount.runStep(session, { turn: 31, step: 1 });
    mount.observe(session, session.emitUsage(125_000, 31, 1));
    await mount.runStep(session, { turn: 32, step: 1 });
    const originalAppend = session.append;
    let foldRefused = false;
    session.append = (type, data, options = {}) => {
      const source = (data as Record<string, unknown>)['source'] as Record<string, unknown> | undefined;
      if (type === 'user/message' && options['surfaceOp'] !== undefined
        && source?.['kind'] === 'compact-checkpoint' && source['plugin'] === 'cremator') {
        foldRefused = true;
        throw new Error('test: the tier-2 replacement is refused');
      }
      return originalAppend(type, data, options);
    };
    hostReading = 110_000;
    await mount.runStep(session, { turn: 33, step: 1 });

    assert.equal(foldRefused, true, 'the tier-2 replacement was refused');
    assert.equal(records.filter(r => r.kind === 't2-folded').length, 0, 'no tier-2 row landed');
    assert.equal(records.find(r => r.kind === 't2-fold-skipped')?.['reason'], 'append-failed');
    const t3Line = records.find(r => r.kind === 't3-summarized');
    assert.ok(t3Line !== undefined, 'tier 3 runs at once on the untouched surface');
    const summaryNode = session.surfaceNodes
      .map(seq => session.eventAt!(seq))
      .find(event => String(event?.type) === 'user/message'
        && (event?.data as Record<string, unknown>)['source'] !== undefined
        && ((event?.data as Record<string, unknown>)['source'] as Record<string, unknown>)['kind']
          === 'cremator-summary');
    assert.ok(summaryNode !== undefined, 'the summary replacement stands on the surface');
    const facts = (summaryNode.data as Record<string, unknown>)['racoonsBytes'] as {
      readonly shadowedByteCount: number; readonly replacementByteCount: number;
      readonly supersededReplacementBytes: number; readonly removalCount: number;
    };
    const target = resolveSessionStorage(root, session.id);
    const carrier = readCrematedSums(target, session.id);
    assert.deepEqual(carrier.t2, { shadowed: 0, replacement: 0, superseded: 0, removals: 0 },
      'the refused tier-2 splice added nothing');
    assert.deepEqual(carrier.t3, {
      shadowed: facts.shadowedByteCount,
      replacement: facts.replacementByteCount,
      superseded: facts.supersededReplacementBytes,
      removals: facts.removalCount,
    }, 'tier 3 keeps its own sums');
    assert.equal(carrier.t3.removals, t3Line['shadowedNodes']);
    assert.equal(carrier.t3.superseded, 0, 'the first summary supersedes no replacement');
    assert.equal(carrier.sessionId, session.id);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1200: a provider-error resume does not re-fire the applied cap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-issue1200-resume-'));
  const sessionId = 'sess-issue1200-resume';
  const records: RacoonsJournalRecord[] = [];
  const kit = tierLlm('keepall');

  const fired = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
  fired.setHostPointTokens(134_464);
  fired.noteT1Completed();
  assert.deepEqual(fired.observeTier(134_464),
    { fired: false, tier: null, reason: 'baseline' });
  const latch = fired.snapshot();
  assert.equal(latch.pointFireConsumed, undefined,
    'ADR-0126: the retired cap mark is not written into the latch');
  const target = resolveSessionStorage(root, sessionId);
  writePruneRound(target, 2, journalSink(records), sessionId,
    withTriggerScale(latch, 'host'));

  let hostReading = 135_464;
  const mount = createRacoonsMount({
    config: resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 100_000,
      tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
    }),
    storage: resolveStorage(undefined, root),
    llm: kit.llm,
    journal: record => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      return { found: true, reading: hostReading, thresholdTokens: 134_464,
        windowTokens: 200_000, source: 'host' };
    },
  });
  try {
    const session = makeMockSession(sessionId);
    for (let turn = 1; turn <= 20; turn += 1) {
      session.appendTurn(turn, 1, `seed ${turn}`, 10_000);
    }
    records.length = 0;
    const step = await mount.runStep(session, { turn: 21, step: 1 });
    assert.equal(step.entry.pruneTrigger.tierState.t1Count, latch.t1Count,
      'the resumed first host row fires no tier 1');
    const row = records.find(record => record['kind'] === 'prune-threshold');
    assert.ok(row !== undefined, 'the boundary judges the first host row');
    assert.equal(row['crossed'], false, '+1,000 on a 100,000 bar stands down');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ADR-0126: the next-fire display is baseline + bar under the stop line; the host point caps nothing', () => {
  const open = t1TargetOf(40_000, 100_000, 200_000);
  assert.deepEqual(open, { rearmAt: 139_999, capped: true },
    'the point moves nothing; the stop line bounds the target to one under it');
  const stopped = t1TargetOf(60_000, 100_000, 200_000);
  assert.deepEqual(stopped, { rearmAt: 139_999, capped: true },
    'the 70% stop line bounds the target to one under it, and it is the only bound left');
});

test('ISSUE-1351: the first host-billed row re-bases a local baseline upward', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-rebase-up-'));
  const records: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (record) => { records.push(record); },
  });
  try {
    const session = makeMockSession('sess-rebase-up');
    for (let t = 1; t <= 3; t += 1) session.appendTurn(t, 1, 'seed');
    const step = await mount.runStep(session, { turn: 4, step: 1 });
    const entry = step.entry;
    entry.latchBaselineScale = 'local';
    entry.pruneTrigger.restore({
      ...entry.pruneTrigger.snapshot(),
      lastFireUsage: 40_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      baselineFromEstimate: true,
    });
    records.length = 0;
    mount.observe(session, session.emitUsage(72_000, 4, 1));
    await mount.runStep(session, { turn: 5, step: 1 });
    assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, 72_000,
      'the first billed reading replaced the estimate baseline');
    assert.equal(entry.pruneTrigger.snapshot().baselineFromEstimate, undefined,
      'and the baseline it left is a billed one');
    assert.equal(records.filter(r => r.kind === 'prune-threshold'
      && r['crossed'] === true).length, 0, '72,000 is not a fire point on a 100,000 bar');
    assert.deepEqual(t1TargetOf(entry.pruneTrigger.snapshot().lastFireUsage, 100_000, 200_000),
      { rearmAt: 139_999, capped: true }, 'the fire point follows the billed baseline, one under the line');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1438: an exact-on-line growth point moves one token over the tier line',
  { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1438-'));
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 40_000,
      tieredCompaction: { ...DEFAULT_TIERED_COMPACTION, tierLineRatio: 0.5 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
    });
    try {
      assert.deepEqual(t1TargetOf(60_000, 40_000, 200_000, 100_000),
        { rearmAt: 100_001, capped: false },
        'the wrapper forwards the line and clears the exact growth point');
      assert.deepEqual(t1TargetOf(20_000, 40_000, 200_000, 100_000),
        { rearmAt: 60_000, capped: false }, 'a growth point off the line is unchanged');

      const session = makeMockSession('sess-issue-1438');
      const entry = await mount.sessionFor(session.id, session);
      entry.pruneTrigger.restore({
        ...entry.pruneTrigger.snapshot(),
        lastFireUsage: 60_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: null,
        baselineFromEstimate: true,
      });
      assert.equal(entry.triggerView().rearmAt, 100_001,
        'the live popover view names the point one token over the line');

      const rows: RacoonsJournalRecord[] = [];
      const outcome = await runTieredBoundary({
        entry,
        turn: 1,
        step: 2,
        reading: null,
        estimate: { contentTokens: 0, prefixTokens: 0, totalTokens: 0 },
        prefix: null,
        windowSource: 'config',
        target: resolveSessionStorage(root, session.id),
        journal: (kind, fields) => { rows.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord); },
      });
      assert.equal(outcome.rearmAt, 100_001, 'the boundary decision names the same point');
      const row = rows.find(record => record.kind === 'prune-threshold');
      assert.equal(row?.['rearmAt'], 100_001,
        'the journal row the boundary writes carries the point');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1438: a single-tier latch draws no tier-line target',
  { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1438-single-'));
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 40_000,
      tieredCompaction: false,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
    });
    try {
      const session = makeMockSession('sess-issue-1438-single');
      const entry = await mount.sessionFor(session.id, session);
      entry.pruneTrigger.applySessionPolicy({
        enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: 0.5,
      });
      entry.pruneTrigger.restore({
        ...entry.pruneTrigger.snapshot(),
        lastFireUsage: 60_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: null,
      });
      assert.equal(entry.pruneTrigger.tierLineTokens, null,
        'a single-tier latch has no tier line for the dock to clear');
      assert.equal(entry.triggerView().rearmAt, 100_000,
        'the dock draws the ordinary growth point, not a synthesized line target');
      const decision = entry.pruneTrigger.observeTier(100_000);
      assert.equal(decision.fired, true, 'the trigger fires at the ordinary draw');
      assert.equal(decision.tier, 't1');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ADR-0139: the popover view says when the window is not known and names the default window', { timeout: 15_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-view-window-known-'));
  const settle: { release: (() => void) | null } = { release: null };
  const llm: DshLlmService = {
    async *stream(): AsyncIterable<DshLlmChunk> {
      yield { type: 'finish', reason: 'stop' };
    },
    resolveModelInfo: () => new Promise((resolve) => {
      settle.release = () => resolve({ context: { contextWindow: 400_000 } });
    }),
  };
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: null,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
  });
  try {
    const session = makeMockSession('sess-view-window-known');
    session.requestHeader = () => ({
      config: { provider: 'mock', model: 'm' },
      tools: [{ name: 'read', description: 'Read a file' }],
    });
    const first = await mount.runStep(session, { turn: 1, step: 1 });
    assert.equal(first.entry.windowTokens, null, 'nothing is known on the first step');
    const unknown = first.entry.triggerView();
    assert.equal(unknown.windowKnown, false, 'the view says the window is not known');
    assert.equal(unknown.defaultWindowTokens, 200_000, 'and names the default window');
    assert.equal(unknown.rearmAt, null, 'no next fire is named while the window is not known');

    settle.release?.();
    await new Promise(resolve => setTimeout(resolve, 10));
    const known = (await mount.runStep(session, { turn: 2, step: 1 })).entry.triggerView();
    assert.equal('windowKnown' in known, false, 'a known window adds no flag');
    assert.equal('defaultWindowTokens' in known, false, 'and names no default');

    const configuredRoot = mkdtempSync(join(tmpdir(), 'cremator-view-window-configured-'));
    const configuredConfig = resolvePluginConfig({
      crematorStorageRoot: configuredRoot,
      contextWindowTokens: 400_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const configuredMount = createRacoonsMount({
      config: configuredConfig,
      storage: resolveStorage(undefined, configuredConfig.crematorStorageRoot),
      llm,
    });
    try {
      const configured = makeMockSession('sess-view-window-configured');
      configured.requestHeader = () => ({
        config: { provider: 'mock', model: 'm' },
        tools: [{ name: 'read', description: 'Read a file' }],
      });
      const step = await configuredMount.runStep(configured, { turn: 1, step: 1 });
      const view = step.entry.triggerView();
      assert.equal(step.entry.windowTokens, 400_000, 'the configured window is the one in force');
      assert.equal('windowKnown' in view, false,
        'a configured window is known, so no flag and no default mark');
      assert.equal('defaultWindowTokens' in view, false, 'and no default window is named');
    } finally {
      await configuredMount.close();
      rmSync(configuredRoot, { recursive: true, force: true });
    }
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1395: a changed window reaches a live latch and re-arms it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-window-adopt-'));
  const records: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 100_000,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (record) => { records.push(record); },
  });
  try {
    const session = makeMockSession('sess-window-adopt');
    for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const opened = await mount.sessionFor('sess-window-adopt', session);
    const entry = opened;
    await mount.runStep(session, { turn: 9, step: 1 });
    assert.equal(entry.windowTokens, 400_000, 'the mount started on the old window');
    entry.pruneTrigger.restore({ lastFireUsage: 160_000, belowSinceFire: false,
      baselinePending: false, baselineReason: 'pass', t1Count: 0, t2Count: 0,
      t1Failed45: false, t2Queued: false });
    assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, 160_000,
      'a baseline was measured under the old window');

    const adopted = mount.adoptConfig({ ...config, contextWindowTokens: 200_000 });
    assert.deepEqual(adopted, { changed: true, window: 200_000 });
    assert.equal(entry.windowTokens, 200_000, 'the live entry takes the new window');
    assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, null,
      'the ladder re-armed: no baseline is carried across the window change');
    assert.equal(entry.pruneTrigger.snapshot().baselinePending, true,
      'the next reading is the new window\'s cold baseline');
    const rearmRow = records.find(record => record.kind === 'window-changed');
    assert.ok(rearmRow !== undefined, 'the re-arm is journaled');
    assert.equal(rearmRow['from'], 400_000);
    assert.equal(rearmRow['to'], 200_000);

    await mount.runStep(session, { turn: 10, step: 1 });
    assert.equal(entry.triggerView().hostPointTokens, 134_464,
      'the boundary recomputed the host point from the new window, not 400,000');
    assert.deepEqual(mount.adoptConfig({ ...config, contextWindowTokens: 200_000 }),
      { changed: false, window: 200_000 }, 'an unchanged config re-arms nothing');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1395: a cleared window reaches a live latch and takes the host\'s answer',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-window-adopt-clear-'));
    const records: RacoonsJournalRecord[] = [];
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 400_000,
      pruneThresholdTokens: 100_000,
    });
    const kit = tierLlm('keepall');
    kit.llm.resolveModelInfo = async () => ({
      context: { contextWindow: 128_000 }, defaultMaxTokens: 8_192,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      llm: kit.llm,
      judgeRoute: { provider: 'mock', model: 'mock-model' },
      journal: (record) => { records.push(record); },
    });
    try {
      const session = makeMockSession('sess-window-adopt-clear');
      for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
      const entry = await mount.sessionFor('sess-window-adopt-clear', session);
      await mount.runStep(session, { turn: 9, step: 1 });
      await mount.runStep(session, { turn: 10, step: 1 });
      for (let spins = 0; spins < 50 && !mount.modelWindows.has('mock\u0000mock-model');
        spins += 1) {
        await new Promise<void>((done) => setImmediate(done));
      }
      assert.equal(entry.windowTokens, 400_000, 'the configured window is in force');

      const adopted = mount.adoptConfig({ ...config, contextWindowTokens: null });
      assert.deepEqual(adopted, { changed: true, window: null },
        'a clear is a change the mount adopts');
      assert.equal(entry.windowTokens, 128_000,
        'the entry takes the host answer the store held for its route');
      assert.equal(entry.pruneTrigger.snapshot().baselinePending, true,
        'the next reading is the cleared surface\'s cold baseline');
      const rows = records.filter(record => record.kind === 'window-changed');
      const cleared = rows.find(row => row['from'] === 400_000 && row['to'] === null);
      assert.ok(cleared !== undefined, 'the clear is journaled');
      assert.equal(cleared['reason'], 'joined-config');
      assert.ok(rows.some(row => row['from'] === null && row['to'] === 128_000
        && row['windowSource'] === 'host-model-info'),
        'the taken answer is journaled the way the boundary names it');
      assert.deepEqual(mount.adoptConfig({ ...config, contextWindowTokens: null }),
        { changed: false, window: null }, 'a second clear changes nothing');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1395: a cleared window with no model-info seam leaves the entry windowless',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-window-adopt-clear-noseam-'));
    const records: RacoonsJournalRecord[] = [];
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 400_000,
      pruneThresholdTokens: 100_000,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      judgeRoute: { provider: 'mock', model: 'mock-model' },
      journal: (record) => { records.push(record); },
    });
    try {
      const session = makeMockSession('sess-window-adopt-clear-noseam');
      for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
      const entry = await mount.sessionFor('sess-window-adopt-clear-noseam', session);
      await mount.runStep(session, { turn: 9, step: 1 });
      await mount.runStep(session, { turn: 10, step: 1 });
      assert.equal(entry.windowTokens, 400_000, 'the configured window is in force');

      const adopted = mount.adoptConfig({ ...config, contextWindowTokens: null });
      assert.deepEqual(adopted, { changed: true, window: null });
      assert.equal(entry.windowTokens, null,
        'no stored answer to take: the entry stands windowless');
      const rows = records.filter(record => record.kind === 'window-changed');
      assert.equal(rows.length, 1, 'the clear is the only window row');
      const row = rows[0];
      assert.ok(row !== undefined);
      assert.equal(row['from'], 400_000);
      assert.equal(row['to'], null);
      assert.equal(row['reason'], 'joined-config');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1394: the popover reads the latch verdict, not the compaction option', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-verdict-option-'));
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 500_000,
    pruneThresholdTokens: 60_000,
    tieredCompaction: { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.2, tierLineRatio: 0.2 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
  });
  try {
    const session = makeMockSession('sess-verdict-option');
    for (let t = 1; t <= 6; t += 1) session.appendTurn(t, 1, `seed${t}`, 20_000);
    const entry = await mount.sessionFor('sess-verdict-option', session);
    entry.pruneTrigger.restore({ lastFireUsage: 120_000, belowSinceFire: false,
      baselinePending: false, baselineReason: 'pass', t1Count: 1, t2Count: 1,
      t1Failed45: true, t2Queued: true });
    assert.equal(entry.pruneTrigger.t1Held, true, 'the latch holds the verdict');

    const on = entry.triggerView();
    assert.equal(on.stoodDown, true, 'the verdict reaches the dock');
    assert.equal(on.foldArmed, true, 'the queued fold still runs, at the host point');
    assert.equal(on.foldAtTokens, on.hostPointTokens);
    assert.equal(on.rearmAt, 180_000, 'the number the trigger refuses is 120,000 + 60,000');
    assert.deepEqual(entry.pruneTrigger.observeTier(180_000),
      { fired: false, tier: null, reason: 'queued-tier-2' },
      'ISSUE-1358: the trigger names the queued fold that refuses the drawn number');

    entry.pruneTrigger.applySessionPolicy({ enabled: true, t1Tokens: null,
      t2PostPassRatio: null, tierLineRatio: null, stopAutoTriggerNearCompaction: false });
    const off = entry.triggerView();
    assert.equal(off.stoodDown, true, 'the verdict does not depend on the option');
    assert.equal('foldArmed' in off, false, 'and no fold row promises a point the hold blocks');
    assert.deepEqual(entry.pruneTrigger.observeTier(180_000),
      { fired: false, tier: null, reason: 'stood-down' },
      'the trigger refuses the same number with the option off');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1396: the dock draws the host point the boundary handed the latch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-host-point-view-'));
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneThresholdTokens: 100_000,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => ({ found: true, reading: 150_000,
      thresholdTokens: 123_456, windowTokens: 200_000, source: 'host' }),
  });
  try {
    const session = makeMockSession('sess-host-point-view');
    for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, `seed${t}`, 15_000);
    const entry = await mount.sessionFor('sess-host-point-view', session);
    await mount.runStep(session, { turn: 9, step: 1 });
    const view = entry.triggerView();
    assert.equal(entry.pruneTrigger.hostPointTokens, 123_456,
      'the boundary handed the latch the probe\'s own point');
    assert.equal(view.hostPointTokens, 123_456,
      'and the dock draws that point, not the documented-defaults one');
    assert.equal(view.hostPointSource, 'host');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1444, ADR-0129: a pre-0129 decision row still reads and changes no decision',
  async () => {
    const oldRow: TierDecision = {
      fired: false, tier: null, reason: 'stood-down', t2Armed: 'tier-line',
    };
    const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-pre0129-'));
    const records: RacoonsJournalRecord[] = [];
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      tieredCompaction: HISTORIC_TIERED,
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage(undefined, config.crematorStorageRoot),
      journal: (record) => { records.push(record); },
    });
    const session = makeMockSession('sess-pre0129-row');
    for (let t = 1; t <= 3; t += 1) session.appendTurn(t, 1, 'seed');
    try {
      const entry = await mount.sessionFor(session.id, session);
      mount.observe(session, session.emitUsage(105_000, 4, 1));
      assert.equal(entry.latchBaselineScale, null, 'no baseline scale stands yet');
      const target = resolveSessionStorage(root, session.id);
      entry.pruneTrigger.observeTier = () => oldRow;
      const outcome = await runTieredBoundary({
        entry,
        turn: 4, step: 2,
        reading: 105_000,
        estimate: { contentTokens: 104_000, prefixTokens: 1_000, totalTokens: 105_000 },
        prefix: null,
        windowSource: 'config',
        target,
        journal: (kind, fields) => {
          records.push({ kind, atMs: 1, ...fields } as RacoonsJournalRecord);
        },
      });
      assert.deepEqual(outcome.decision, oldRow, 'the old row reads through the boundary');
      const row = records.find(record => record.kind === 'prune-threshold');
      assert.ok(row !== undefined, 'the boundary journals the reading');
      assert.equal(row['tierReason'], 'stood-down', 'the row keeps the decision reason');
      assert.equal(row['tier'], null, 'the row keeps the decision tier');
      assert.equal(row['crossed'], false, 'a stood-down decision crosses nothing');
      assert.equal('t2Armed' in row, false, 'the row names no arm');
      assert.equal(entry.latchBaselineScale, null,
        'the retired arm sets no baseline scale');
      assert.equal(readPruneTriggerState(target), null, 'the retired arm writes no round');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1395 face 2: a changed host answer for one pair reaches every running session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-window-face2-'));
  const records: RacoonsJournalRecord[] = [];
  let answer = 320_000;
  let calls = 0;
  const llm: DshLlmService = {
    async *stream(): AsyncIterable<DshLlmChunk> {
      yield { type: 'finish', reason: 'stop' };
    },
    resolveModelInfo: async () => {
      calls += 1;
      return { context: { contextWindow: answer } };
    },
  };
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: null,
    pruneThresholdTokens: 100_000,
    tieredCompaction: HISTORIC_TIERED,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (record) => { records.push(record); },
  });
  const currentWindow = (entry: RacoonsSessionEntry): number | null => entry.windowTokens;
  try {
    const first = makeMockSession('sess-window-face2-first');
    const second = makeMockSession('sess-window-face2-second');
    for (let t = 1; t <= 4; t += 1) {
      first.appendTurn(t, 1, `seed${t}`, 10_000);
      second.appendTurn(t, 1, `seed${t}`, 10_000);
    }
    const firstEntry = await mount.sessionFor(first.id, first);
    for (let i = 0; i < 100
      && mount.modelWindows.get('mock\u0000mock-model') !== 320_000; i += 1) {
      await new Promise<void>((done) => setImmediate(done));
    }
    assert.equal(mount.modelWindows.get('mock\u0000mock-model'), 320_000,
      'the first running session took the host answer');
    const secondEntry = await mount.sessionFor(second.id, second);

    await mount.runStep(first, { turn: 5, step: 1 });
    await mount.runStep(second, { turn: 5, step: 1 });
    assert.equal(firstEntry.windowTokens, 320_000, 'both sessions run the first answer');
    assert.equal(secondEntry.windowTokens, 320_000, 'both sessions run the first answer');

    answer = 200_000;
    await mount.runStep(first, { turn: 6, step: 1 });
    for (let i = 0; i < 100 && currentWindow(firstEntry) !== 200_000; i += 1) {
      await new Promise<void>((done) => setImmediate(done));
    }
    assert.equal(currentWindow(firstEntry), 200_000,
      'the changed answer reaches the session whose turn asked');
    assert.equal(currentWindow(secondEntry), 200_000,
      'the other running session of the pair takes the same answer with no restart');
    assert.equal(mount.modelWindows.get('mock\u0000mock-model'), 200_000,
      'the one store holds the new answer');
    const changed = records.filter(record => record.kind === 'window-changed');
    for (const sessionId of [first.id, second.id]) {
      const row = changed.filter(record => record['sessionId'] === sessionId
        && record['from'] === 320_000 && record['to'] === 200_000).at(-1);
      assert.ok(row !== undefined, `the changed-answer row names session ${sessionId}`);
      assert.equal(row['from'], 320_000, 'the row names the window it left');
      assert.equal(row['to'], 200_000, 'and the window it took');
    }
    assert.ok(calls >= 3, 'the pair in force is asked again on the next turn');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function flushAsync(): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  }
}

test('ISSUE-1320: a boundary rechecks the pass flag after the host probe', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-tiered-race-1320-'));
  const records: RacoonsJournalRecord[] = [];
  let pruneAsks = 0;
  let onAsk: () => void = () => {};
  const askOpened = new Promise<void>((resolve) => { onAsk = resolve; });
  let askGate: Promise<void> = Promise.resolve();
  let releaseAsk: () => void = () => {};
  const holdNextAsk = (): void => {
    askGate = new Promise<void>((resolve) => { releaseAsk = resolve; });
  };
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const text = lastAskText(options);
      if (text.includes('maps every index above to its decision')) {
        pruneAsks += 1;
        onAsk();
        await askGate;
        const indices = askIndices(text);
        yield { type: 'text-delta', index: 0,
          text: '{' + indices.map(index => '"' + String(index) + '":{"keepall":true}').join(',') + '}' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      yield { type: 'finish', reason: 'stop' };
    },
  };
  let probeCalls = 0;
  let onFirstProbe: () => void = () => {};
  const firstProbeReached = new Promise<void>((resolve) => { onFirstProbe = resolve; });
  let probeGate: Promise<void> = Promise.resolve();
  let releaseProbe: () => void = () => {};
  let holdProbe = false;
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    pruneAskGrammar: '3option',
    tieredCompaction: { ...HISTORIC_TIERED, keepReasoningTurns: 4 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    llm,
    journal: (record) => { records.push(record); },
    estimateMessage: hostEstimateMessage,
    hostCompaction: async () => {
      probeCalls += 1;
      if (holdProbe) {
        holdProbe = false;
        onFirstProbe();
        await probeGate;
      }
      return hijackPointAt(190_000);
    },
  });
  try {
    const session = makeMockSession('sess-race-1320');
    for (let t = 1; t <= 8; t += 1) session.appendTurn(t, 1, 'tiny', 200);
    await mount.runStep(session, { turn: 9, step: 1 });
    mount.observe(session, session.emitUsage(105_000, 9, 1));
    await mount.runStep(session, { turn: 10, step: 1 });
    session.appendTurn(11, 10, 'race', 40_000);

    probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    holdNextAsk();
    holdProbe = true;
    const first = mount.runStep(session, { turn: 11, step: 1 });
    first.catch(() => {});
    await firstProbeReached;
    const command = mount.beginCremate(session.id, 'marker-1320', 'command-1320');
    assert.ok(command !== null, 'the command registered while the probe holds the flag free');
    if (command === null) return;
    command.result.catch(() => {});
    const second = mount.runStep(session, { turn: 12, step: 1 },
      new AbortController().signal, 'marker-1320');
    second.catch(() => {});
    let askDeadline: ReturnType<typeof setTimeout> | undefined;
    const askSeen = await Promise.race([
      askOpened.then(() => true),
      new Promise<boolean>((resolve) => {
        askDeadline = setTimeout(() => resolve(false), 5000);
      }),
    ]);
    if (askDeadline !== undefined) clearTimeout(askDeadline);
    assert.equal(askSeen, true, 'the command boundary reaches its ask');
    assert.equal(pruneAsks, 1, 'the command boundary sent the only ask so far');

    releaseProbe();
    await flushAsync();
    assert.equal(pruneAsks, 1, 'the first boundary reserved nothing and sent no second ask');
    assert.ok(records.some(record => record['reason'] === 'pass-running'),
      'the refused boundary journals the busy reason');

    releaseAsk();
    await Promise.all([first, second]);
    let expireTimer: ReturnType<typeof setTimeout> | undefined;
    const expire = new Promise<'pending'>((resolve) => {
      expireTimer = setTimeout(() => resolve('pending'), 10_000);
    });
    const settled = await Promise.race([command.result, expire]).finally(() => {
      if (expireTimer !== undefined) clearTimeout(expireTimer);
    });
    assert.notEqual(settled, 'pending', 'the command settles once its ask closes');

    mount.observe(session, session.emitUsage(150_000, 12, 1));
    await mount.runStep(session, { turn: 13, step: 1 });
    assert.equal(pruneAsks, 2, 'a later boundary runs a pass once the active pass ended');
  } finally {
    releaseProbe();
    releaseAsk();
    mount.abandonCremateWaits('sess-race-1320', 'the race case released the command');
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1399: a saved bar above the window is refused again at the boundary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-bar-above-window-'));
  const sessionId = 'sess-bar-above';
  new SessionPolicyStore().write(root, sessionId, { pruneThresholdTokens: 300_000 });
  const records: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 200_000,
    tieredCompaction: false,
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage(undefined, config.crematorStorageRoot),
    journal: (record) => { records.push(record); },
  });
  try {
    const session = makeMockSession(sessionId);
    for (let t = 1; t <= 4; t += 1) session.appendTurn(t, 1, 'tiny', 200);
    await mount.runStep(session, { turn: 5, step: 1 });
    const refused = records.find(record => record['kind'] === 'session-bar-refused');
    assert.ok(refused !== undefined, 'the boundary journaled the refused session bar');
    assert.equal(refused['sessionId'], sessionId);
    assert.match(String(refused['message']), /300000 is above its context window 200000/u);
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});
runSuite("test/tiered-compaction.test.ts");
