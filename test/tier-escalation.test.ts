
import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import { quoteT2Fold, runHijackPoint } from '../src/tiered-compaction.js';
import { countFoldedChat } from '../src/folded-chat-count.js';
import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountSession, RacoonsJournalRecord,
  HostCompactionPoint, RacoonsSessionEntry,
} from '../src/plugin.js';

const WINDOW = 200_000;
const READING = 150_000;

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

interface HijackRun {
  readonly records: RacoonsJournalRecord[];
  readonly trigger: PruneWindowTrigger;
  readonly decision: string | undefined;
  readonly summaries: number;
  readonly session: DshMountSession;
}

async function runQueuedHijack(input: {
  readonly tiered: TieredCompactionConfig;
  readonly reading: number;
  readonly hostPointTokens: number;
  readonly turns?: number;
  readonly t1PassFinished?: boolean;
  readonly queued?: boolean;
  readonly probeHostCount?: (fallbackReading: number) => Promise<HostCompactionPoint>;
  readonly press?: boolean;
  readonly uncountable?: boolean;
}): Promise<HijackRun> {
  const records: RacoonsJournalRecord[] = [];
  let summaries = 0;
  const llm: DshLlmService = {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      assert.equal(options['purpose'], 'compaction', 'only tier 3 calls a model');
      summaries += 1;
      yield { type: 'text-delta', index: 0, text: 'tier three body' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const trigger = new PruneWindowTrigger(WINDOW, 100_000, input.tiered);
  const queued = input.queued ?? true;
  trigger.restore({
    lastFireUsage: input.reading,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: 'post-t1',
    t1Count: 1,
    t2Count: 0,
    t1Failed45: queued,
    t2Queued: queued,
  });
  assert.equal(trigger.tierTwoQueued, queued, 'the record\'s queue is what the restart carries');
  const entry = {
    sessionId: 'sess-escalation',
    pruneRounds: 0,
    pruneTrigger: trigger,
    latchBaselineScale: 'host',
    copyOriginBySeq: new Map<number, number>(),
    keptUnits: new Map(),
    compactionGeneration: 0,
    billedPromptTokens: null,
  } as unknown as RacoonsSessionEntry;
  const made = makeSession('sess-escalation', input.turns ?? 14);
  const session = input.uncountable === true
    ? Object.create(made, { requestHeader: { value: () => undefined } }) as DshMountSession
    : made;
  const estimate = { contentTokens: input.reading, prefixTokens: 0, totalTokens: input.reading };
  const journal = (kind: string, fields: Record<string, unknown>): void => {
    records.push({ kind, atMs: 1, ...fields } as unknown as RacoonsJournalRecord);
  };
  await runHijackPoint({
    session,
    entry,
    tiered: input.tiered,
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
    hijack: {
      reading: input.reading,
      thresholdTokens: input.hostPointTokens,
      windowTokens: WINDOW,
      source: 'host',
    },
    ...(input.t1PassFinished === true ? { t1PassFinished: true } : {}),
    ...(input.probeHostCount === undefined ? {} : { probeHostCount: input.probeHostCount }),
    ...(input.press === true ? { manual: { label: 'T2 cremate now' } } : {}),
  });
  const hijack = records.find(record => record.kind === 'tier-hijack');
  return {
    records, trigger, summaries, session,
    decision: hijack?.['decision'] as string | undefined,
  };
}

function postFoldOf(tiered: TieredCompactionConfig): number {
  const quote = quoteT2Fold({
    session: makeSession('sess-quote', 14),
    tiered,
    turn: 1,
    step: 1,
    estimateMessage,
  });
  assert.equal(quote.ok, true, 'the fixture has a foldable span');
  if (!quote.ok) throw new Error('unreachable');
  return READING - (quote.shadowedTokenCount - quote.replacementTokenCount);
}

function foldRowOf(run: HijackRun): Record<string, unknown> {
  const fold = run.records.find(record => record.kind === 't2-folded');
  assert.ok(fold !== undefined, 'the fold is written');
  return fold as unknown as Record<string, unknown>;
}

const KEPT_FOUR = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.6, keepReasoningTurns: 4 };

test('a fold leaving the count over the tier-3 line by more than the band runs tier 3 inside the hijack (ADR-0129 decision 5)', async () => {
  const tiered = { ...KEPT_FOUR, tierLineRatio: 0.17 };
  const run = await runQueuedHijack({ tiered, reading: READING, hostPointTokens: 300_000 });
  assert.equal(run.decision, 'write-t2', 'the fold is written first, whatever the count says');
  const fold = foldRowOf(run);
  assert.equal(fold['foldCountSource'], 'kept-rows');
  assert.ok((fold['foldCount'] as number) >= 37_401, 'the count is over the line by more than the band');
  assert.equal(fold['foldCountLine'], 34_001);
  assert.equal(fold['foldCountBand'], 3_400);
  assert.equal(fold['foldCountVerdict'], 'over');
  assert.equal(fold['tier3Decision'], 'runs-in-hijack');
  const t3 = run.records.find(record => record.kind === 'tier-hijack' && record['tier'] === 't3');
  assert.ok(t3 !== undefined, 'the summary writes its own decision row');
  assert.equal(t3['decision'], 'run-t3');
  assert.equal(t3['reason'], 'fold-count-over-line');
  assert.equal(t3['source'], 'local', 'the count is the product\'s own, not a host reading');
  assert.equal(t3['reading'], fold['foldCount'], 'the summary is bought on the count');
  assert.equal(run.summaries, 1, 'the paid call runs in the fold\'s own step');
  assert.ok(run.records.some(record => record.kind === 't3-summarized'));
  const state = run.trigger.snapshot();
  assert.equal(state.t2Count, 0, 'the summary consumed the ladder, as any tier 3 does');
  assert.equal(run.trigger.tierThreePending, false, 'nothing is owed to the next boundary');
  assert.equal(state.baselinePending, false, 'the summary\'s own result is the baseline');
});

test('a fold leaving the count under the tier-3 line by more than the band runs no tier 3, and the next bill decides (ADR-0129 decision 5)', async () => {
  const tiered = { ...KEPT_FOUR, tierLineRatio: 0.25 };
  const run = await runQueuedHijack({ tiered, reading: READING, hostPointTokens: 300_000 });
  assert.equal(run.decision, 'write-t2');
  const fold = foldRowOf(run);
  const count = countFoldedChat(run.session);
  assert.ok(count.ok, 'the folded surface can be counted');
  assert.equal(fold['foldCount'], count.tokens, 'the row carries the count of the folded chat');
  assert.equal(fold['foldCountLine'], 50_001);
  assert.equal(fold['foldCountBand'], 5_000);
  assert.equal(fold['foldCountVerdict'], 'under');
  assert.equal(fold['tier3Decision'], 'next-billed-reading',
    'the bill confirms the count even when it is under by more than the band');
  assert.equal(fold['hostCountSource'], 'not-asked', 'no probe was given, and none was invented');
  assert.equal(run.summaries, 0, 'tier 3 never runs');
  assert.ok(!run.records.some(record => record.kind.startsWith('t3-')));
  const state = run.trigger.snapshot();
  assert.equal(state.t2Count, 1);
  assert.equal(state.baselinePending, true, 'the next bill is the fold\'s measured result');
  assert.equal(state.baselineReason, 'post-t2');
});

test('a count inside the band runs no tier 3 now; the next bill decides (ADR-0129 decision 5)', async () => {
  const tiered = { ...KEPT_FOUR, tierLineRatio: 0.2 };
  const postFold = postFoldOf(tiered);
  assert.ok(postFold < 120_001 && postFold >= 40_001,
    `the priced depth must stay under the tier-2 line and over the tier-3 line (${String(postFold)})`);
  const run = await runQueuedHijack({ tiered, reading: READING, hostPointTokens: 300_000 });
  const hijack = run.records.find(record => record.kind === 'tier-hijack');
  assert.ok(hijack !== undefined);
  assert.equal(hijack['postFoldTokens'], postFold, 'the dry depth is the one the quote priced');
  assert.equal(hijack['t3SoftLine'], 40_001);
  assert.equal(hijack['escalation'], 't3-line',
    'the priced escalation is still reported on the row');
  assert.equal(run.decision, 'write-t2');
  const fold = foldRowOf(run);
  assert.equal(fold['foldCountBand'], 4_000);
  assert.equal(fold['foldCountVerdict'], 'within-band');
  assert.equal(fold['tier3Decision'], 'next-billed-reading');
  assert.equal(run.summaries, 0);
  assert.equal(run.trigger.snapshot().t2Count, 1);
});

test('the host probe\'s count is written on the fold\'s row as a cross-check and decides nothing (ADR-0129 decision 5)', async () => {
  const tiered = { ...KEPT_FOUR, tierLineRatio: 0.25 };
  const answering = await runQueuedHijack({
    tiered, reading: READING, hostPointTokens: 300_000,
    probeHostCount: async () => ({ found: true, reading: 999_999, thresholdTokens: 320_000,
      windowTokens: WINDOW, source: 'host' }),
  });
  const fold = foldRowOf(answering);
  assert.equal(fold['hostCount'], 999_999);
  assert.equal(fold['hostCountSource'], 'host');
  assert.equal(fold['foldCountVerdict'], 'under');
  assert.equal(answering.summaries, 0, 'the host\'s count buys nothing');

  const failing = await runQueuedHijack({
    tiered, reading: READING, hostPointTokens: 300_000,
    probeHostCount: async () => { throw new Error('probe down'); },
  });
  const failed = foldRowOf(failing);
  assert.equal(failed['hostCount'], null);
  assert.equal(failed['hostCountSource'], 'threw');
  assert.equal(failed['hostCountReason'], 'probe down');
  assert.equal(failed['foldCountVerdict'], 'under');
  assert.equal(failing.summaries, 0);
});

test('a count that cannot be taken is named on the row and the next bill decides (ADR-0129 decision 5)', async () => {
  const tiered = { ...KEPT_FOUR, tierLineRatio: 0.17 };
  const run = await runQueuedHijack({
    tiered, reading: READING, hostPointTokens: 300_000, uncountable: true,
  });
  assert.equal(run.decision, 'write-t2', 'the fold is still written');
  const fold = foldRowOf(run);
  assert.equal(fold['foldCount'], null);
  assert.equal(fold['foldCountSource'], 'none');
  assert.equal(fold['foldCountReason'], 'no-request-header');
  assert.equal(fold['foldCountVerdict'], 'unavailable');
  assert.equal(fold['tier3Decision'], 'next-billed-reading');
  assert.equal(run.summaries, 0);
  const state = run.trigger.snapshot();
  assert.equal(state.baselinePending, true);
  assert.equal(state.baselineReason, 'post-t2', 'the next bill decides, as before the count');
});

test('a press starts no tier 3 from a count over the line; the next bill decides for it (ADR-0132)', async () => {
  const tiered = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.6, tierLineRatio: 0.17,
    keepReasoningTurns: 12 };
  const automatic = await runQueuedHijack({ tiered, reading: READING, hostPointTokens: 300_000 });
  assert.equal(foldRowOf(automatic)['foldCountVerdict'], 'over');
  assert.equal(foldRowOf(automatic)['tier3Decision'], 'runs-in-hijack');
  assert.equal(automatic.summaries, 1);

  const press = await runQueuedHijack({
    tiered, reading: READING, hostPointTokens: 300_000, press: true,
  });
  assert.equal(press.decision, undefined, 'a press writes no `tier-hijack` row');
  assert.ok(press.records.some(record => record.kind === 'cremate-command'));
  const fold = foldRowOf(press);
  assert.equal(fold['foldCountVerdict'], 'over', 'the row states the count as it is');
  assert.equal(fold['tier3Decision'], 'next-billed-reading', 'a press buys no summary');
  assert.equal(press.summaries, 0);
});

test('a post-pass total under the tier-2 share ends the ladder at the host point (rule 3)', async () => {
  const tiered = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.45, tierLineRatio: 0.9,
    keepReasoningTurns: 4 };
  const run = await runQueuedHijack({
    tiered, reading: 85_000, hostPointTokens: 80_000, t1PassFinished: true, queued: false,
  });
  assert.equal(run.decision, 't1-sufficient',
    'the pass reached the share, so no fold and no summary run at the host point either');
  assert.equal(run.records.filter(record => record.kind === 't2-folded').length, 0,
    'no fold row is written');
  assert.equal(run.records.filter(record => record.kind === 't2-fold-skipped').length, 0,
    'the dry fold is never priced');
  assert.equal(run.summaries, 0);
  assert.ok(!run.records.some(record => record.kind.startsWith('t3-')));
});

test('a post-pass total under the tier-2 share and under the host point stands down (rule 3 control)',
  async () => {
    const tiered = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.45, tierLineRatio: 0.9,
      keepReasoningTurns: 4 };
    const run = await runQueuedHijack({
      tiered, reading: 85_000, hostPointTokens: 90_000, t1PassFinished: true, queued: false,
    });
    assert.equal(run.decision, 't1-sufficient');
    assert.equal(run.records.filter(record => record.kind === 't2-folded').length, 0);
    assert.ok(!run.records.some(record => record.kind.startsWith('t3-')));
    assert.equal(run.summaries, 0);
  });

test('a post-fold total under the tier-3 share writes the fold at the host point too (rule 3)',
  async () => {
    const tiered = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.6, tierLineRatio: 0.95,
      keepReasoningTurns: 4 };
    const postFold = postFoldOf(tiered);
    assert.ok(postFold >= 60_000,
      `the fixture must leave the fold at or over the point (${String(postFold)} >= 60,000)`);

    const run = await runQueuedHijack({ tiered, reading: READING, hostPointTokens: 60_000 });
    const hijack = run.records.find(record => record.kind === 'tier-hijack');
    assert.ok(hijack !== undefined);
    assert.equal(hijack['escalation'], undefined, 'the host point is no escalation reason');
    assert.equal(run.decision, 'write-t2');
    assert.equal(run.records.find(record => record.kind === 't2-fold-skipped'), undefined,
      'no skip line stands');
    assert.equal(run.records.filter(record => record.kind === 't2-folded').length, 1);
    assert.equal(run.summaries, 0, 'tier 3 never runs');
  });

runSuite('test/tier-escalation.test.ts');

