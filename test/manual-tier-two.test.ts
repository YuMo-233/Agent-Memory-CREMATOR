
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import { MANUAL_T2_LABEL } from '../src/cremate-command.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { runHijackPoint } from '../src/tiered-compaction.js';
import type { ForcedT1Outcome } from '../src/tiered-compaction.js';
import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountSession, RacoonsJournalRecord,
  RacoonsSessionEntry,
} from '../src/plugin.js';

const WINDOW = 200_000;

function ladderKeeping(keepReasoningTurns: number): TieredCompactionConfig {
  return { ...DEFAULT_TIERED_COMPACTION, keepReasoningTurns };
}

function estimateMessage(msg: unknown): number {
  return Math.ceil((JSON.stringify(msg) ?? '').length / 4);
}

function makeSession(id: string, turns: number): DshMountSession {
  interface Event {
    readonly type: string;
    readonly seq: number;
    readonly data: unknown;
    readonly surfaceOp?: unknown;
  }
  const log: Event[] = [];
  const surfaceNodes: number[] = [];
  let replaceGeneration = 0;
  let contentGeneration = 0;

  const append = (type: string, data: unknown, options: Record<string, unknown> = {}) => {
    const seq = log.length;
    const surfaceOp = options['surfaceOp'];
    if (surfaceOp === 'append') {
      surfaceNodes.push(seq);
      contentGeneration += 1;
    } else if (typeof surfaceOp === 'object' && surfaceOp !== null) {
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
    const event: Event = Object.freeze({
      type, seq, data, ...(surfaceOp === undefined ? {} : { surfaceOp }),
    });
    log.push(event);
    return event;
  };

  append('system/message', {
    message: {
      id: 'sys-0',
      role: 'system',
      content: [{ type: 'text', text: 'System instructions for a coding agent.' }],
    },
  }, { surfaceOp: 'append' });

  for (let turn = 1; turn <= turns; turn += 1) {
    const callId = `call-${String(turn)}`;
    const argsText = JSON.stringify({ file_path: `src/turn-${String(turn)}.ts` });
    append('turn/start', { turn });
    append('step/start', { turn, step: 1 });
    append('user/message', {
      id: `u-${String(turn)}`,
      role: 'user',
      content: [{ type: 'text', text: `Task step ${String(turn)}` }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    append('assistant/message', {
      turn,
      step: 1,
      message: {
        id: `a-${String(turn)}`,
        role: 'assistant',
        content: [
          { type: 'reasoning', text: `Thinking about turn ${String(turn)}.` },
          { type: 'tool-call', id: callId, name: 'read', arguments: argsText },
        ],
        source: { kind: 'model', provider: 'mock', model: 'mock-model' },
      },
    }, { surfaceOp: 'append' });
    append('tool/call', { turn, step: 1, callId, name: 'read', arguments: argsText });
    const body = Array.from({ length: 500 }, (_, index) =>
      `line ${String(index + 1)} payload of turn ${String(turn)} ${'x'.repeat(32)}`).join('\n');
    append('tool/result', {
      turn,
      step: 1,
      message: {
        id: `r-${String(turn)}`,
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text: body }],
        source: { kind: 'tool', callId },
      },
    }, { surfaceOp: 'append' });
    append('turn/end', { turn });
  }

  const session = {
    id,
    get seq() { return log.length; },
    get log() { return log; },
    get surface() { return { nodes: surfaceNodes, replaceGeneration, contentGeneration }; },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage: (event: Event | undefined) => {
      if (event === undefined) return null;
      const data = event.data as Record<string, unknown> | undefined;
      if (!data) return null;
      if (event.type === 'user/message') return data;
      if (event.type === 'system/message' || event.type === 'assistant/message'
        || event.type === 'tool/result' || event.type === 'developer/message') {
        return data['message'] ?? null;
      }
      return null;
    },
    requestHeader: () => ({
      config: { provider: 'mock', model: 'mock-model' },
      tools: [{ name: 'read', description: 'Read a file' }],
    }),
    append,
  };
  return session as unknown as DshMountSession;
}

interface ManualRun {
  readonly records: RacoonsJournalRecord[];
  readonly trigger: PruneWindowTrigger;
  readonly written: boolean;
  readonly summaries: number;
  readonly outcome: Awaited<ReturnType<typeof runHijackPoint>>;
}

async function runFold(input: {
  readonly reading: number;
  readonly queued: boolean;
  readonly tiered?: TieredCompactionConfig;
  readonly turns?: number;
  readonly manual: boolean;
  readonly forcedReading?: number;
}): Promise<ManualRun> {
  const records: RacoonsJournalRecord[] = [];
  let summaries = 0;
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      assert.notEqual(options['purpose'], undefined, 'any model call is a tier 3');
      summaries += 1;
      yield { type: 'text-delta', index: 0, text: 'tier three body' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const tiered = input.tiered ?? DEFAULT_TIERED_COMPACTION;
  const trigger = new PruneWindowTrigger(WINDOW, 100_000, tiered);
  trigger.restore({
    lastFireUsage: input.reading,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: 'post-t1',
    t1Count: 1,
    t2Count: 0,
    t1Failed45: true,
    t2Queued: input.queued,
  });
  const entry = {
    sessionId: 'sess-manual',
    pruneRounds: 0,
    pruneTrigger: trigger,
    latchBaselineScale: 'host',
    copyOriginBySeq: new Map<number, number>(),
    keptUnits: new Map(),
    compactionGeneration: 0,
    billedPromptTokens: null,
  } as unknown as RacoonsSessionEntry;
  const session = makeSession('sess-manual', input.turns ?? 14);
  const estimate = { contentTokens: input.reading, prefixTokens: 0,
    totalTokens: input.reading };
  const journal = (kind: string, fields: Record<string, unknown>): void => {
    records.push({ kind, atMs: 1, ...fields } as unknown as RacoonsJournalRecord);
  };
  const forcedT1 = input.forcedReading === undefined ? {} : {
    runForcedT1: async (): Promise<ForcedT1Outcome> => ({
      ok: true, reading: input.forcedReading ?? null, source: 'host' }),
  };
  const outcome = await runHijackPoint({
    session,
    entry,
    tiered,
    turn: 1,
    step: 1,
    reading: input.reading,
    estimate,
    prefix: null,
    llm,
    target: undefined,
    journal,
    syncPass: () => {},
    measureRequest: () => estimate,
    estimateMessage,
    hijack: { reading: input.reading, thresholdTokens: input.reading,
      windowTokens: WINDOW, source: 'fallback' },
    ...forcedT1,
    ...(input.manual ? { manual: { label: MANUAL_T2_LABEL } } : {}),
  });
  return { records, trigger,
    written: records.some(record => record.kind === 't2-folded'),
    summaries, outcome };
}

function predictionOf(records: RacoonsJournalRecord[]): Record<string, unknown> {
  const row = records.find(record => record.kind === 'tier-hijack'
    || record.kind === 'cremate-command');
  assert.notEqual(row, undefined, 'the fold wrote its decision row');
  const copy: Record<string, unknown> = { ...(row as unknown as Record<string, unknown>) };
  delete copy['kind'];
  delete copy['atMs'];
  delete copy['item'];
  delete copy['queued'];
  return copy;
}

function otherRows(records: RacoonsJournalRecord[]): Record<string, unknown>[] {
  return records
    .filter(record => record.kind !== 'tier-hijack' && record.kind !== 'cremate-command')
    .map(record => {
      const copy: Record<string, unknown> = { ...(record as unknown as Record<string, unknown>) };
      delete copy['atMs'];
      delete copy['compactionId'];
      return copy;
    });
}

test('a press with no queued tier 2 still writes the fold it reaches', async () => {
  const run = await runFold({ reading: 150_000, queued: false, tiered: ladderKeeping(4),
    manual: true });
  assert.equal(run.written, true, 'the fold is written without a queue');
  assert.equal(run.outcome.tier, 't2');
  assert.equal(run.records.filter(record => record.kind === 't2-folded').length, 1,
    'the fold row is the hijack\'s own');
});

test('a press writes one cremate-command row and no tier-hijack row', async () => {
  const run = await runFold({ reading: 150_000, queued: false, tiered: ladderKeeping(4),
    manual: true });
  const command = run.records.find(record => record.kind === 'cremate-command');
  assert.notEqual(command, undefined, 'the press is journaled by its own kind');
  assert.equal(command?.['item'], MANUAL_T2_LABEL, 'the row carries the item\'s words');
  assert.equal(command?.['decision'], 'write-t2');
  assert.equal(run.records.find(record => record.kind === 'tier-hijack'), undefined,
    'no host point ran, so no prediction row is written');
});

test('a press spends a queued tier 2 instead of folding twice', async () => {
  const run = await runFold({ reading: 150_000, queued: true, tiered: ladderKeeping(4),
    manual: true });
  assert.equal(run.written, true);
  assert.equal(run.trigger.tierTwoQueued, false, 'the queue is spent');
  const command = run.records.find(record => record.kind === 'cremate-command');
  assert.equal(command?.['queued'], true, 'the row says a queue stood');
});

test('ISSUE-1310: a reading under the fold\'s own price leaves the saved number the fold\'s', async () => {
  const run = await runFold({ reading: 1_000, queued: false, tiered: ladderKeeping(4),
    manual: true });
  assert.equal(run.written, true, 'the fold is written whatever the reading is');
  const row = run.records.find(record => record.kind === 't2-folded');
  const price = Number(row?.['shadowedTokenCount']) - Number(row?.['replacementTokenCount']);
  assert.ok(price > 0, 'the fold removes more than its text adds');
  assert.equal(run.outcome.manual?.postFoldTokens, 0, 'the priced depth floors at zero');
  assert.equal(run.outcome.manual?.savedTokens, price, 'the saving is the fold\'s own price');
  assert.notEqual(run.outcome.manual?.savedTokens, 1_000, 'it is not the reading less zero');
  assert.ok((run.outcome.manual?.wholeChatTokens ?? 0) > 0,
    'the counted depth stands at once though the priced projection is zero');
  assert.notEqual(run.outcome.manual?.wholeChatTokens, run.outcome.manual?.postFoldTokens,
    'the card\'s number is the count, not the projection');
});

test('ISSUE-1310: the whole chat is counted when the fold is priced, against a hand-computed kept tail', async () => {
  const run = await runFold({ reading: 150_000, queued: false, tiered: ladderKeeping(1),
    manual: true, turns: 4 });
  assert.equal(run.written, true, 'the fold is written');
  const row = run.records.find(record => record.kind === 't2-folded');
  assert.deepEqual(row?.['shadowedRange'], { start: 3, end: 24 },
    'the span runs to the last turn\'s user row');
  const foldText = Number(row?.['replacementTokenCount']);
  assert.ok(foldText > 0, 'the fold text is priced');
  assert.equal(run.outcome.manual?.wholeChatTokensSource, 'host-meter',
    'the count names its counter');
  assert.equal(run.outcome.manual?.wholeChatTokens, foldText + 7_695,
    'the depth is the fold text plus the hand-counted kept tail');
  const command = run.records.find(record => record.kind === 'cremate-command');
  assert.equal(command?.['wholeChatTokens'], foldText + 7_695, 'the row carries the card number');
});

test('ISSUE-1301: a press and the host point leave the same latch and the same rows',
  async () => {
    const surface = { reading: 150_000, queued: true, tiered: ladderKeeping(4),
      forcedReading: 120_000 };
    const automatic = await runFold({ ...surface, manual: false });
    const press = await runFold({ ...surface, manual: true });
    assert.equal(automatic.written, true, 'the host point writes its fold');
    assert.equal(press.written, true, 'the press writes the same fold');
    assert.deepEqual(press.trigger.snapshot(), automatic.trigger.snapshot(),
      'one stored latch, scale included, for both callers');
    assert.deepEqual(predictionOf(press.records), predictionOf(automatic.records),
      'the decision row carries the same fields; only the item\'s words differ');
    assert.deepEqual(otherRows(press.records), otherRows(automatic.records),
      'every other row is the same row');
    assert.equal(press.records.filter(record => record.kind === 'cremate-command').length, 1,
      'the press adds its one command row');
    assert.equal(automatic.records.filter(record => record.kind === 'cremate-command').length,
      0, 'the host point adds none');
  });

test('ADR-0132: a press the tier-2 line refuses still folds; the host point writes its fold too',
  async () => {
    const surface = { reading: 195_000, queued: true, tiered: ladderKeeping(12),
      forcedReading: 195_000 };
    const automatic = await runFold({ ...surface, manual: false });
    const press = await runFold({ ...surface, manual: true });
    assert.equal(automatic.written, true,
      'the host point writes its fold whenever the quote is good');
    assert.equal(automatic.records.find(record => record.kind === 'tier-hijack')?.['decision'],
      'write-t2', 'its row names the write, not a spend');
    const fold = automatic.records.find(record => record.kind === 't2-folded');
    assert.equal(fold?.['foldCountVerdict'], 'over');
    assert.equal(fold?.['tier3Decision'], 'runs-in-hijack');
    assert.equal(automatic.outcome.tier, 't3', 'the count bought the summary at once');
    assert.equal(automatic.summaries, 1, 'one paid call, in the fold\'s own step');
    assert.equal(press.written, true,
      'a press folds whatever the fold can fold, whatever the line says');
    assert.equal(press.summaries, 0, 'a press buys no model call, whatever the count says');
    assert.equal(press.outcome.tier, 't2');
    assert.equal(press.records.filter(record => record.kind === 't2-folded').length, 1,
      'the fold row is written');
    const pressFold = press.records.find(record => record.kind === 't2-folded');
    assert.equal(pressFold?.['foldCount'], fold?.['foldCount'],
      'both callers count the same folded chat');
    assert.equal(pressFold?.['foldCountVerdict'], 'over', 'the row states the count as it is');
    assert.equal(pressFold?.['tier3Decision'], 'next-billed-reading');
    assert.equal(press.records.find(record => record.kind === 'cremate-command')?.['decision'],
      'write-t2', 'the press\'s own row names the write');
  });

test('ADR-0132: a press whose tier-1 pass alone sufficed folds anyway', async () => {
  const surface = { reading: 150_000, queued: true, tiered: ladderKeeping(4),
    forcedReading: 50_000 };
  const automatic = await runFold({ ...surface, manual: false });
  const press = await runFold({ ...surface, manual: true });
  assert.equal(automatic.written, false, 'the host point writes no fold under the line');
  assert.equal(automatic.summaries, 0, 'and buys no summary either');
  assert.equal(automatic.records.find(record => record.kind === 'tier-hijack')?.['decision'],
    't1-sufficient', 'the host point\'s row names the tier-1 pass alone');
  assert.equal(press.written, true, 'the press folds on the surface that pass left');
  const command = press.records.find(record => record.kind === 'cremate-command');
  assert.equal(command?.['decision'], 'write-t2', 'the press\'s row names the write');
  assert.equal(command?.['t1Sufficient'], true,
    'and names that the tier-1 pass alone sufficed');
  assert.equal(press.records.filter(record => record.kind === 't2-folded').length, 1,
    'the fold row is written');
  assert.equal(press.summaries, 0, 'the fold buys no model call');
});

test('ADR-0132: a fold the tier-3 share reaches is written by the host point and by a press', async () => {
  const tiered = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.6,
    tierLineRatio: 0.2, keepReasoningTurns: 4 };
  const surface = { reading: 150_000, queued: false, tiered, forcedReading: 150_000 };
  const automatic = await runFold({ ...surface, manual: false });
  const press = await runFold({ ...surface, manual: true });
  assert.equal(automatic.written, true,
    'the host point writes its fold whenever the quote is good');
  assert.equal(automatic.outcome.tier, 't2', 'the fold is its rung');
  assert.equal(automatic.summaries, 0, 'the tier-3 call waits for a measured reading');
  assert.equal(press.written, true, 'a press writes the fold whatever the tier-3 share says');
  assert.equal(press.outcome.tier, 't2', 'the fold is its rung');
  assert.equal(press.summaries, 0, 'no tier-3 call starts from a press');
  const row = press.records.find(record => record.kind === 'cremate-command');
  assert.equal(row?.['item'], MANUAL_T2_LABEL, 'the row names the item that asked');
  assert.equal(row?.['decision'], 'write-t2', 'the row names the write');
  assert.equal(row?.['escalation'], 't3-line', 'the row names the priced escalation');
  assert.equal(row?.['nextDecision'], 'measured-reading',
    'the row says the measured reading decides tier 3 next');
  assert.equal(press.records.filter(record => record.kind === 't2-fold-skipped').length, 0,
    'no skipped fold is journaled');
});

test('ADR-0129: the host point runs the chain with no queue, whatever the last pass left', async () => {
  const records: RacoonsJournalRecord[] = [];
  const tiered = DEFAULT_TIERED_COMPACTION;
  const trigger = new PruneWindowTrigger(WINDOW, 100_000, tiered);
  trigger.restore({ lastFireUsage: 150_000, belowSinceFire: false, baselinePending: false,
    baselineReason: 'post-t1', t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: false });
  const entry = { sessionId: 'sess-hijack', pruneRounds: 0, pruneTrigger: trigger,
    latchBaselineScale: 'host', copyOriginBySeq: new Map<number, number>(),
    keptUnits: new Map(), compactionGeneration: 0, billedPromptTokens: null,
  } as unknown as RacoonsSessionEntry;
  const estimate = { contentTokens: 150_000, prefixTokens: 0, totalTokens: 150_000 };
  const journal = (kind: string, fields: Record<string, unknown>): void => {
    records.push({ kind, atMs: 1, ...fields } as unknown as RacoonsJournalRecord);
  };
  const outcome = await runHijackPoint({
    session: makeSession('sess-hijack', 14), entry, tiered, turn: 1, step: 1,
    reading: 150_000, estimate, prefix: null, llm: undefined, target: undefined,
    journal,
    syncPass: () => {}, measureRequest: () => estimate, estimateMessage,
    hijack: { reading: 150_000, thresholdTokens: 150_000, windowTokens: WINDOW,
      source: 'host' },
  });
  assert.equal(outcome.tier, 't2', 'the point runs the chain with no queue');
  assert.ok(records.length > 0, 'the chain journals its own rows');
});

test('ISSUE-1301 D1: a press step writes no crossing and runs its own tier-1 pass',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-manual-t2-d1-'));
    const records: { kind: string; [field: string]: unknown }[] = [];
    const session = makeSession('session-manual-t2-d1', 2);
    const calls: unknown[] = [];
    const mount = createRacoonsMount({
      config: resolvePluginConfig({
        barBytes: 64,
        contextWindowTokens: WINDOW,
        tieredCompaction: { ...DEFAULT_TIERED_COMPACTION, pruneThresholdTokens: 64,
          keepReasoningTurns: 2 },
      }),
      storage: resolveStorage({ root }, root),
      journal: (record) => { records.push({ ...record }); },
      llm: {
        stream: async function * (options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
          calls.push(options);
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      const entry = await mount.sessionFor(session.id, session);
      for (const event of (session as unknown as { log: unknown[] }).log) {
        mount.observe(session, event as never);
      }
      mount.syncTranscript(entry, session);
      const wait = mount.beginCremate(session.id, 'marker-t2', 'command-t2');
      assert.notEqual(wait, null, 'the T2 press registered its request');
      await mount.runStep(session, { turn: 3, step: 1 },
        new AbortController().signal, 'marker-t2', 't2');
      assert.equal(records.filter(record => record['kind'] === 'prune-threshold').length, 0,
        'the press step ran no ladder observation, so no crossing was written');
      assert.equal(records.filter(record => record['kind'] === 'tier-hijack-t1').length, 1,
        "the press's own tier-1 pass ran instead, once");
      assert.equal(records.filter(record => record['kind'] === 'cremate-command').length, 1,
        'the press wrote its own decision row');
      await mount.runStep(session, { turn: 4, step: 1 }, new AbortController().signal);
      assert.equal(records.filter(record => record['kind'] === 'prune-threshold').length, 1,
        "the next ordinary step observes the surface the press's pass left");
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

runSuite('test/manual-tier-two.test.ts');

