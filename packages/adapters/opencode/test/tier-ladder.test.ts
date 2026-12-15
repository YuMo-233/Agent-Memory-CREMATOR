
import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import {
  DEFAULT_TIERED_COMPACTION, PruneWindowTrigger, summaryInstruction,
  t1FireTargetOf,
} from '@cremator/core';
import type { PruneWindowTriggerState, TieredCompactionConfig } from '@cremator/core';
import type { OpencodeGenerateOutput, OpencodeMessage } from '../src/host.js';
import type { DurableTierState } from '../src/mount-state.js';
import { tierFoldMessageId, tierSummaryMessageId } from '../src/tier-config.js';
import { nextFireTextOf } from '../src/policy-menu.js';
import { EMPTY_SESSION_POLICY, policyView, t2LineOf, tierLineOf } from '../src/tier-policy.js';
import {
  estimateMessagesTokens, evaluateAndApplyTierBoundary, resolveTierReading,
} from '../src/tier-ladder.js';
import { emptyTierState, messageContentHash } from '../src/tier-state.js';
import {
  buildT3PrefixFromLastMessages, matchAndApplyT3GenerateHook,
  normalizeT3SummaryReply, runOpencodeT3Summary,
} from '../src/tier-summary.js';
import type { OpencodeT3InFlight } from '../src/tier-summary.js';
import {
  assistantMessage, message, reasoning, sessionId, text, textResult,
  toolCall, toolMessage, toolResult, userMessage,
} from './fixtures.js';

interface JournalRecord {
  readonly kind: string;
  readonly fields: Record<string, unknown>;
}

const WINDOW_TOKENS = 200_000;

const TEST_TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
  keepReasoningTurns: 2,
});

function makeTurn(index: number, resultBody: string): OpencodeMessage[] {
  return [
    userMessage(`u${index}`, [text(`Step ${index}: inspect file ${index}.`)]),
    assistantMessage(`a${index}`, [
      reasoning(`Thinking through step ${index}.`),
      toolCall(`c${index}`, 'read', { filePath: `src/file-${index}.ts` }),
    ]),
    toolMessage(`t${index}`, [toolResult(`c${index}`, 'read', textResult(resultBody))]),
  ];
}

function makeShrinkableConversation(turnCount: number, largeUpTo = 2): OpencodeMessage[] {
  const out: OpencodeMessage[] = [];
  for (let i = 1; i <= turnCount; i += 1) {
    const body = i <= largeUpTo ? `line-${i}: ${'X'.repeat(6000)}` : `small result ${i}`;
    out.push(...makeTurn(i, body));
  }
  return out;
}

function textOf(msg: OpencodeMessage | undefined): string {
  if (msg === undefined) return '';
  return msg.content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('');
}

function primedTrigger(state: PruneWindowTriggerState): PruneWindowTrigger {
  const trigger = new PruneWindowTrigger(
    WINDOW_TOKENS,
    TEST_TIERED.pruneThresholdTokens,
    TEST_TIERED,
  );
  trigger.restore(state);
  return trigger;
}


test('matchAndApplyT3GenerateHook splices prefix + host prompt once and ignores non-matching calls', () => {
  const prompt = summaryInstruction(1);
  const prefix: readonly OpencodeMessage[] = [
    userMessage('p1', [text('initial task')]),
    assistantMessage('p2', [text('worked on it')]),
  ];
  const hostPromptMsg = userMessage('host_prompt', [text(prompt)]);

  const inFlight: OpencodeT3InFlight = {
    prompt,
    prefixMessages: prefix,
    prefixConfirmed: false,
    startedHostCompactionGeneration: 0,
  };
  const outgoing: OpencodeMessage[] = [
    userMessage('stale_raw', [text('should be replaced')]),
    assistantMessage('stale_reply', [text('also replaced')]),
    hostPromptMsg,
  ];
  const matched = matchAndApplyT3GenerateHook(inFlight, outgoing);
  assert.equal(matched, true);
  assert.equal(inFlight.prefixConfirmed, true);
  assert.equal(outgoing.length, prefix.length + 1, 'prompt appears once, never doubled');
  assert.deepEqual(outgoing, [...prefix, hostPromptMsg]);
  assert.equal(
    outgoing.filter(m => textOf(m) === prompt).length,
    1,
    'sentinel prompt is present exactly once',
  );

  const wrongInFlight: OpencodeT3InFlight = {
    prompt,
    prefixMessages: prefix,
    prefixConfirmed: false,
    startedHostCompactionGeneration: 0,
  };
  const wrongMessages: OpencodeMessage[] = [
    userMessage('m1', [text('hello')]),
    userMessage('m2', [text('not the sentinel prompt')]),
  ];
  const wrongSnapshot = structuredClone(wrongMessages);
  assert.equal(matchAndApplyT3GenerateHook(wrongInFlight, wrongMessages), false);
  assert.equal(wrongInFlight.prefixConfirmed, false);
  assert.deepEqual(wrongMessages, wrongSnapshot);

  const nullMessages: OpencodeMessage[] = [userMessage('m1', [text('hello')]), hostPromptMsg];
  const nullSnapshot = structuredClone(nullMessages);
  assert.equal(matchAndApplyT3GenerateHook(null, nullMessages), false);
  assert.deepEqual(nullMessages, nullSnapshot);

  const emptyMessages: OpencodeMessage[] = [];
  assert.equal(matchAndApplyT3GenerateHook(wrongInFlight, emptyMessages), false);
  assert.equal(wrongInFlight.prefixConfirmed, false);

  for (const nonUser of [
    assistantMessage('a_echo', [text(prompt)]),
    message('system', 'sys_echo', [text(prompt)]),
    toolMessage('t_echo', [text(prompt)]),
  ]) {
    const roleInFlight: OpencodeT3InFlight = {
      prompt,
      prefixMessages: prefix,
      prefixConfirmed: false,
      startedHostCompactionGeneration: 0,
    };
    const roleOutgoing: OpencodeMessage[] = [
      userMessage('m1', [text('earlier')]),
      nonUser,
    ];
    const roleSnapshot = structuredClone(roleOutgoing);
    assert.equal(matchAndApplyT3GenerateHook(roleInFlight, roleOutgoing), false);
    assert.equal(roleInFlight.prefixConfirmed, false);
    assert.deepEqual(roleOutgoing, roleSnapshot);
  }
});

test('buildT3PrefixFromLastMessages slices strictly before anchor and refuses null or bad anchor', () => {
  const m0 = userMessage('m0', [text('zero')]);
  const m1 = assistantMessage('m1', [text('one')]);
  const m2 = userMessage('m2', [text('two')]);
  const m3 = assistantMessage('m3', [text('three')]);
  const last = [m0, m1, m2, m3];

  const ok = buildT3PrefixFromLastMessages(last, 'm2');
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.prefixMessages, [m0, m1]);
  }

  assert.deepEqual(
    buildT3PrefixFromLastMessages(null, 'm2'),
    { ok: false, reason: 'no-last-array' },
  );
  assert.deepEqual(
    buildT3PrefixFromLastMessages(last, 'missing_id'),
    { ok: false, reason: 'anchor-not-in-last' },
  );
  assert.deepEqual(
    buildT3PrefixFromLastMessages(last, 'm0'),
    { ok: false, reason: 'anchor-not-in-last' },
    'anchor at index 0 leaves nothing to summarize',
  );
});

test('normalizeT3SummaryReply wraps bare text, preserves wrapped text, and refuses empty or truncated replies', () => {
  const wrapped = normalizeT3SummaryReply(2, '  Summary of src/app.ts  ');
  assert.deepEqual(wrapped, {
    ok: true,
    text: '<cremator-summary part="2">\nSummary of src/app.ts\n</cremator-summary>',
  });

  const alreadyWrappedInput = '<cremator-summary part="1">\nAlready canonical.\n</cremator-summary>';
  const alreadyWrapped = normalizeT3SummaryReply(1, `  ${alreadyWrappedInput}  `);
  assert.deepEqual(alreadyWrapped, { ok: true, text: alreadyWrappedInput });

  assert.deepEqual(
    normalizeT3SummaryReply(1, '   \n\t  '),
    { ok: false, reason: 'empty-summary' },
  );
  assert.deepEqual(
    normalizeT3SummaryReply(1, ''),
    { ok: false, reason: 'empty-summary' },
  );
  assert.deepEqual(
    normalizeT3SummaryReply(1, '<cremator-summary part="1">\nCut off mid-sentence'),
    { ok: false, reason: 'truncated-summary' },
  );
});

test('runOpencodeT3Summary happy path confirms prefix, wraps summary, returns usage/cost, and clears in-flight', async () => {
  const prefix: readonly OpencodeMessage[] = [
    userMessage('u1', [text('Build feature X')]),
    assistantMessage('a1', [text('Implemented X')]),
  ];
  const inFlightTrace: (OpencodeT3InFlight | null)[] = [];
  let activeInFlight: OpencodeT3InFlight | null = null;
  let capturedOutgoing: OpencodeMessage[] | null = null;

  const result = await runOpencodeT3Summary({
    sessionId,
    part: 1,
    prefixMessages: prefix,
    startedHostCompactionGeneration: 2,
    currentHostCompactionGeneration: () => 2,
    setInFlight: (state) => {
      activeInFlight = state;
      inFlightTrace.push(state);
    },
    callGenerate: async (prompt): Promise<OpencodeGenerateOutput> => {
      assert.equal(prompt, summaryInstruction(1));
      assert.ok(activeInFlight !== null, 'in-flight state is published before generate');
      const outgoing: OpencodeMessage[] = [
        userMessage('raw_untrimmed', [text('old')]),
        userMessage('gen_prompt', [text(prompt)]),
      ];
      assert.equal(matchAndApplyT3GenerateHook(activeInFlight, outgoing), true);
      capturedOutgoing = outgoing;
      return {
        text: 'Preserved task: Build feature X.',
        tokens: { input: 1200, output: 95 },
        cost: 0.0042,
      };
    },
  });

  assert.deepEqual(result, {
    ok: true,
    text: '<cremator-summary part="1">\nPreserved task: Build feature X.\n</cremator-summary>',
    usage: { input: 1200, output: 95 },
    cost: 0.0042,
  });
  assert.ok(capturedOutgoing !== null);
  assert.equal((capturedOutgoing as OpencodeMessage[]).length, prefix.length + 1);
  assert.equal(inFlightTrace.length, 2);
  assert.ok(inFlightTrace[0] !== null);
  assert.equal(inFlightTrace[1], null, 'in-flight cleared in finally');
  assert.equal(activeInFlight, null);
});

test('runOpencodeT3Summary fails closed on prefix-unconfirmed, compaction-stale, and generate-error', async () => {
  const prefix: readonly OpencodeMessage[] = [userMessage('u1', [text('Task')])];

  {
    let active: OpencodeT3InFlight | null = null;
    const result = await runOpencodeT3Summary({
      sessionId,
      part: 1,
      prefixMessages: prefix,
      startedHostCompactionGeneration: 0,
      currentHostCompactionGeneration: () => 0,
      setInFlight: (state) => { active = state; },
      callGenerate: async () => ({
        text: '<cremator-summary part="1">\nLooks valid but unconfirmed.\n</cremator-summary>',
        usage: { promptTokens: 500 },
        cost: 0.001,
      }),
    });
    assert.deepEqual(result, {
      ok: false,
      reason: 'prefix-unconfirmed',
      usage: { promptTokens: 500 },
      cost: 0.001,
    });
    assert.equal(active, null, 'in-flight cleared after prefix-unconfirmed');
  }

  {
    let active: OpencodeT3InFlight | null = null;
    let hostCompactionGen = 5;
    const result = await runOpencodeT3Summary({
      sessionId,
      part: 1,
      prefixMessages: prefix,
      startedHostCompactionGeneration: hostCompactionGen,
      currentHostCompactionGeneration: () => hostCompactionGen,
      setInFlight: (state) => { active = state; },
      callGenerate: async (prompt) => {
        const outgoing = [userMessage('gen_p', [text(prompt)])];
        assert.equal(matchAndApplyT3GenerateHook(active, outgoing), true);
        hostCompactionGen += 1;
        return { text: 'Summary after host compaction.', tokens: { input: 300 }, cost: 0.002 };
      },
    });
    assert.deepEqual(result, {
      ok: false,
      reason: 'compaction-stale',
      usage: { input: 300 },
      cost: 0.002,
    });
    assert.equal(active, null, 'in-flight cleared after compaction-stale');
  }

  {
    let active: OpencodeT3InFlight | null = null;
    const result = await runOpencodeT3Summary({
      sessionId,
      part: 1,
      prefixMessages: prefix,
      startedHostCompactionGeneration: 0,
      currentHostCompactionGeneration: () => 0,
      setInFlight: (state) => { active = state; },
      callGenerate: async () => {
        throw new Error('ask deadline exceeded');
      },
    });
    assert.deepEqual(result, {
      ok: false,
      reason: 'generate-error',
      message: 'ask deadline exceeded',
      usage: undefined,
      cost: undefined,
    });
    assert.equal(active, null, 'in-flight cleared after generate-error');
  }
});

test('runOpencodeT3Summary maps a malformed generate reply to empty-summary, never a throw', async () => {
  const prefix: readonly OpencodeMessage[] = [userMessage('u1', [text('Task')])];
  const shapes: readonly unknown[] = [undefined, null, {}, { text: 42 }, { text: null }];
  for (const shape of shapes) {
    let active: OpencodeT3InFlight | null = null;
    const result = await runOpencodeT3Summary({
      sessionId,
      part: 1,
      prefixMessages: prefix,
      startedHostCompactionGeneration: 0,
      currentHostCompactionGeneration: () => 0,
      setInFlight: (state) => { active = state; },
      callGenerate: async (prompt) => {
        const outgoing: OpencodeMessage[] = [userMessage('gen_p', [text(prompt)])];
        assert.equal(matchAndApplyT3GenerateHook(active, outgoing), true);
        return shape as OpencodeGenerateOutput;
      },
    });
    assert.deepEqual(result, {
      ok: false,
      reason: 'empty-summary',
      usage: undefined,
      cost: undefined,
    }, `reply shape ${JSON.stringify(shape) ?? 'undefined'} maps to empty-summary`);
    assert.equal(active, null, 'in-flight cleared after the empty-summary skip');
  }
});


test('resolveTierReading prefers fresh wire reading and falls back to scaled local when stale', () => {
  const base = emptyTierState();

  const fresh = resolveTierReading({
    wireTokens: 120_000,
    currentRevision: 'rev_1',
    tiers: { ...base, liveRevision: 'rev_1' },
    localEstimate: 100_000,
  });
  assert.deepEqual(fresh, {
    reading: 120_000,
    scale: 'wire',
    localEstimate: 100_000,
    wirePerLocal: 1.2,
  });

  const postSplice = resolveTierReading({
    wireTokens: 150_000,
    currentRevision: 'rev_1',
    tiers: { ...base, liveRevision: null, wirePerLocal: 1.25 },
    localEstimate: 40_000,
  });
  assert.deepEqual(postSplice, {
    reading: 50_000,
    scale: 'local',
    localEstimate: 40_000,
    wirePerLocal: 1.25,
  });

  const mismatch = resolveTierReading({
    wireTokens: 150_000,
    currentRevision: 'rev_2',
    tiers: { ...base, liveRevision: 'rev_1', wirePerLocal: 1.5 },
    localEstimate: 30_001,
  });
  assert.deepEqual(mismatch, {
    reading: Math.round(30_001 * 1.5),
    scale: 'local',
    localEstimate: 30_001,
    wirePerLocal: 1.5,
  });

  const noRatio = resolveTierReading({
    wireTokens: 150_000,
    currentRevision: 'rev_2',
    tiers: { ...base, liveRevision: null, wirePerLocal: null },
    localEstimate: 25_000,
  });
  assert.deepEqual(noRatio, {
    reading: 25_000,
    scale: 'local',
    localEstimate: 25_000,
    wirePerLocal: null,
  });

  const withExplicitDenominator = resolveTierReading({
    wireTokens: 60_000,
    currentRevision: 'rev_k',
    tiers: { ...base, liveRevision: 'rev_k', wirePerLocal: 1.0 },
    localEstimate: 250_000,
    wireLocalEstimate: 50_000,
  });
  assert.deepEqual(withExplicitDenominator, {
    reading: 60_000,
    scale: 'wire',
    localEstimate: 250_000,
    wirePerLocal: 1.2,
  });

  const nullDenominator = resolveTierReading({
    wireTokens: 60_000,
    currentRevision: 'rev_k',
    tiers: { ...base, liveRevision: 'rev_k', wirePerLocal: 1.4 },
    localEstimate: 50_000,
    wireLocalEstimate: null,
  });
  assert.equal(nullDenominator.wirePerLocal, 1.4);

  const zeroWireWithPrior = resolveTierReading({
    wireTokens: 0,
    currentRevision: 'rev_k',
    tiers: { ...base, liveRevision: 'rev_k', wirePerLocal: 1.35 },
    localEstimate: 50_000,
    wireLocalEstimate: 50_000,
  });
  assert.deepEqual(zeroWireWithPrior, {
    reading: 0,
    scale: 'wire',
    localEstimate: 50_000,
    wirePerLocal: 1.35,
  });

  const zeroWireWithoutPrior = resolveTierReading({
    wireTokens: 0,
    currentRevision: 'rev_k',
    tiers: { ...base, liveRevision: 'rev_k', wirePerLocal: null },
    localEstimate: 50_000,
    wireLocalEstimate: 50_000,
  });
  assert.equal(zeroWireWithoutPrior.wirePerLocal, null);
});

test('evaluateAndApplyTierBoundary is inert when windowTokens is null and refuses message-ids-absent', async () => {
  {
    const messages = makeShrinkableConversation(4);
    const snapshot = structuredClone(messages);
    const tiers = { ...emptyTierState(), liveRevision: 'rev_1' };
    const trigger = new PruneWindowTrigger(null, TEST_TIERED.pruneThresholdTokens, TEST_TIERED);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers,
      windowTokens: null,
      pruneTrigger: trigger,
      wireTokens: 150_000,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.deepEqual(outcome, {
      fired: false,
      tier: null,
      t1Crossed: false,
      spliced: false,
      owedSummary: null,
      tiers,
    });
    assert.deepEqual(messages, snapshot);
    assert.equal(persisted.length, 0);
    assert.equal(journaled.length, 0);
  }

  {
    const messages: OpencodeMessage[] = [
      userMessage('u1', [text('has id')]),
      message('assistant', undefined, [text('missing id')]),
    ];
    const snapshot = structuredClone(messages);
    const tiers = { ...emptyTierState(), liveRevision: 'rev_1' };
    const trigger = new PruneWindowTrigger(
      WINDOW_TOKENS,
      TEST_TIERED.pruneThresholdTokens,
      TEST_TIERED,
    );
    const initialTriggerSnap = trigger.snapshot();
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers,
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 120_000,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.deepEqual(outcome, {
      fired: false,
      tier: null,
      t1Crossed: false,
      spliced: false,
      owedSummary: null,
      tiers,
    });
    assert.deepEqual(messages, snapshot);
    assert.equal(persisted.length, 0);
    assert.deepEqual(trigger.snapshot(), initialTriggerSnap, 'trigger was not observed');
    assert.equal(journaled.length, 1);
    assert.equal(journaled[0]?.kind, 'prune-threshold');
    assert.equal(journaled[0]?.fields['skippedReason'], 'message-ids-absent');
    assert.equal(journaled[0]?.fields['window'], WINDOW_TOKENS);
  }
});

test('the tier-1 bar is not clamped to the 70% line on a small window (ADR-0112)', async () => {
  const messages = makeShrinkableConversation(4, 2);
  const tiers: DurableTierState = { ...emptyTierState(), liveRevision: 'rev_1' };
  const trigger = new PruneWindowTrigger(128_000, 100_000, TEST_TIERED);
  const journaled: JournalRecord[] = [];

  const outcome = await evaluateAndApplyTierBoundary({
    sessionId,
    messages,
    tiers,
    windowTokens: 128_000,
    pruneTrigger: trigger,
    wireTokens: 89_600,
    currentRevision: 'rev_1',
    persistTiers: () => {},
    journal: (kind, fields) => { journaled.push({ kind, fields }); },
  });

  assert.equal(outcome.fired, false,
    'the reading at the 89,600 line is below the 100,000 bar, so it stands down');
  assert.equal(outcome.tier, null);
  assert.equal(outcome.t1Crossed, false);
  const line = journaled.find(entry => entry.kind === 'prune-threshold');
  assert.ok(line !== undefined, 'the stand-down is journalled');
  assert.equal(line.fields['threshold'], 100_000, 'the bar is not clamped to the 89,600 line');
  assert.equal(line.fields['tier'], null);
  assert.equal(line.fields['tierReason'], 'below-bar');
  assert.equal(line.fields['t1Count'], 0);
});

test('evaluateAndApplyTierBoundary queues tier 2 at the post-T1 miss and fires only tier 1 at a crossing', async () => {
  const messages = makeShrinkableConversation(4, 2);
  const trigger = new PruneWindowTrigger(
    WINDOW_TOKENS,
    TEST_TIERED.pruneThresholdTokens,
    TEST_TIERED,
  );
  const persisted: DurableTierState[] = [];
  const journaled: JournalRecord[] = [];

  const baseDeps = {
    sessionId,
    windowTokens: WINDOW_TOKENS,
    pruneTrigger: trigger,
    persistTiers: (next: DurableTierState) => { persisted.push(next); },
    journal: (kind: string, fields: Record<string, unknown>) => { journaled.push({ kind, fields }); },
  };

  const t1InitialTiers: DurableTierState = { ...emptyTierState(), liveRevision: 'rev_1' };
  const t1Outcome = await evaluateAndApplyTierBoundary({
    ...baseDeps,
    messages,
    tiers: t1InitialTiers,
    wireTokens: 100_000,
    currentRevision: 'rev_1',
  });

  assert.equal(t1Outcome.fired, true);
  assert.equal(t1Outcome.tier, 't1');
  assert.equal(t1Outcome.t1Crossed, true);
  assert.equal(t1Outcome.spliced, false);
  assert.equal(persisted.length, 1);
  assert.equal(t1Outcome.tiers.trigger.t1Count, 1);
  assert.ok(
    t1Outcome.tiers.wirePerLocal !== null && t1Outcome.tiers.wirePerLocal > 0,
    'wirePerLocal recorded from fresh wire reading',
  );
  const t1Journal = journaled.find(e => e.kind === 'prune-threshold');
  assert.ok(t1Journal !== undefined);
  assert.equal(t1Journal.fields['tier'], 't1');
  assert.equal(t1Journal.fields['tierReason'], 't1');
  assert.equal(t1Journal.fields['crossed'], true);
  assert.equal(t1Journal.fields['t1Count'], 1);
  assert.equal(t1Journal.fields['t2Count'], 0);
  assert.equal(t1Journal.fields['t1Failed45'], false);

  trigger.noteT1Completed();
  journaled.length = 0;

  const baselineOutcome = await evaluateAndApplyTierBoundary({
    ...baseDeps,
    messages,
    tiers: { ...t1Outcome.tiers, liveRevision: 'rev_2' },
    wireTokens: 95_000,
    currentRevision: 'rev_2',
  });
  assert.equal(baselineOutcome.fired, false);
  assert.equal(baselineOutcome.tier, null);
  assert.equal(baselineOutcome.t1Crossed, false);
  assert.equal(baselineOutcome.spliced, false);
  assert.equal(trigger.tierState.t1Failed45, true, 'post-T1 fill > 45% arms the queue');
  assert.equal(trigger.tierState.t2Queued, true, 'tier 2 is queued, not run');
  assert.equal(persisted.length, 2, 'consumed post-T1 baseline persisted');

  journaled.length = 0;
  const beforeCrossingLength = messages.length;
  const crossingOutcome = await evaluateAndApplyTierBoundary({
    ...baseDeps,
    messages,
    tiers: { ...baselineOutcome.tiers, liveRevision: 'rev_3' },
    wireTokens: 105_000,
    currentRevision: 'rev_3',
  });

  assert.equal(crossingOutcome.fired, false, 'one bar above 95,000 is past the stop line');
  assert.equal(crossingOutcome.tier, null);
  assert.equal(crossingOutcome.t1Crossed, false);
  assert.equal(crossingOutcome.spliced, false, 'no tier-2 or tier-3 splice at a stand-down');
  assert.equal(messages.length, beforeCrossingLength, 'the surface is untouched');
  assert.equal(trigger.tierState.t2Queued, true, 'the queue waits for the compaction hook');
  const crossingJournal = journaled.find(e => e.kind === 'prune-threshold');
  assert.ok(crossingJournal !== undefined);
  assert.equal(crossingJournal.fields['tier'], null);
  assert.equal(crossingJournal.fields['t2Queued'], true, 'the boundary line carries the queue');
  assert.equal(journaled.some(e => e.kind === 't2-folded'), false, 'no fold row at the boundary');
  assert.equal(journaled.some(e => e.kind === 't3-summarized'), false,
    'no summary row at the boundary');
});

test('a primed queue at a crossing fires tier 1 only and the ladder plans no fold', async () => {
  const t2PrimedState: PruneWindowTriggerState = {
    lastFireUsage: 39_000,
    belowSinceFire: true,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 0,
    t1Failed45: true,
  };
  const shapes: readonly (() => OpencodeMessage[])[] = [
    () => makeTurn(1, 'X'.repeat(6000)),
    () => [
      userMessage('u1', [text('a')]),
      assistantMessage('a1', [{ type: 'reasoning', text: 'b' }]),
      userMessage('u2', [text('c')]),
      assistantMessage('a2', [{ type: 'reasoning', text: 'd' }]),
      userMessage('u3', [text('e')]),
      assistantMessage('a3', [{ type: 'reasoning', text: 'f' }]),
    ],
  ];
  for (const makeMessages of shapes) {
    const messages = makeMessages();
    const snapshot = structuredClone(messages);
    const trigger = primedTrigger(t2PrimedState);
    trigger.applySessionPolicy({
      enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
      stopAutoTriggerNearCompaction: false,
    });
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1' },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 139_000,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, true);
    assert.equal(outcome.tier, 't1', 'a crossing fires tier 1, never tier 2');
    assert.equal(outcome.t1Crossed, true);
    assert.equal(outcome.spliced, false, 'no tier-2 or tier-3 splice at a crossing');
    assert.deepEqual(messages, snapshot, 'the surface is untouched');
    assert.equal(trigger.tierTwoQueued, true,
      'the carried queue stands; the crossing fires because the option is off');
    assert.equal(persisted.length, 1, 'the crossing persists the trigger');
    assert.equal(journaled.some(e => e.kind === 't2-fold-skipped'), false,
      'the refused fold shapes are never planned at a crossing');
    assert.equal(journaled.some(e => e.kind === 't2-folded'), false,
      'a crossing writes no fold row');
  }
});

test('at the 70% line with a bar below it the ladder stands down while the host point is ahead, and never summarizes', async () => {
  const lineState: PruneWindowTriggerState = {
    lastFireUsage: 50_000,
    belowSinceFire: true,
    baselinePending: false,
    baselineReason: null,
    t1Count: 0,
    t2Count: 1,
    t1Failed45: false,
  };

  {
    const messages = makeShrinkableConversation(4, 2);
    const snapshot = structuredClone(messages);
    const trigger = primedTrigger(lineState);
    trigger.setHostPointTokens(160_000);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1' },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 145_000,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, false);
    assert.equal(outcome.tier, null);
    assert.equal(outcome.spliced, false);
    assert.deepEqual(messages, snapshot);
    assert.equal(persisted.length, 0, 'a bare at-line reading writes nothing');
    assert.equal(trigger.tierTwoQueued, false, 'the line arms no queue');
    assert.equal(trigger.snapshot().lastFireUsage, 50_000,
      'the reading is not consumed as a baseline');
    assert.equal(trigger.snapshot().belowSinceFire, true,
      'the excursion mark the reading did not consume stands');
    assert.equal(trigger.tierState.t1Failed45, false,
      'no tier-1 pass ran, so the 45% miss stays false');
    assert.equal(outcome.tiers.summaries.length, 0);
    const threshold = journaled.find(e => e.kind === 'prune-threshold');
    assert.ok(threshold !== undefined);
    assert.equal(threshold.fields['tierReason'], 'stood-down');
    assert.equal('t2Armed' in threshold.fields, false, 'the row names no arming path');
    assert.equal(threshold.fields['t2Queued'], false, 'and carries no armed queue');
    assert.equal(threshold.fields['scale'], 'wire',
      'the stand-down row carries the reading scale');
    assert.equal(threshold.fields['t1Count'], 0, 'the stand-down gives no tier-1 count');
    assert.equal(threshold.fields['t2Count'], 1, 'and no tier-2 count');
    assert.equal(journaled.some(e => e.kind === 't3-summary-skipped'), false);
    assert.equal(journaled.some(e => e.kind === 't3-compact-ask'), false);
  }

  {
    const messages = makeShrinkableConversation(4, 2);
    const snapshot = structuredClone(messages);
    const trigger = primedTrigger(lineState);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1' },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 145_000,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, true);
    assert.equal(outcome.tier, 't1', 'the boundary takes tier 1, never tier 2');
    assert.equal(outcome.spliced, false, 'no tier-2 or tier-3 splice at the boundary');
    assert.deepEqual(messages, snapshot, 'the surface is untouched');
    assert.equal(persisted.length, 1, 'the fire persists the trigger');
    assert.equal(trigger.snapshot().lastFireUsage, 145_000, 'the reading is the new baseline');
    assert.equal(trigger.tierState.t1Count, 1, 'one tier-1 pass now runs');
    const threshold = journaled.find(e => e.kind === 'prune-threshold');
    assert.ok(threshold !== undefined);
    assert.equal(threshold.fields['tierReason'], 't1', 'the row names the fire');
    assert.equal(threshold.fields['crossed'], true);
    assert.equal(journaled.some(e => e.kind === 't3-summary-skipped'), false);
    assert.equal(journaled.some(e => e.kind === 't3-compact-ask'), false);
  }

  {
    const messages = makeShrinkableConversation(4, 2);
    const snapshot = structuredClone(messages);
    const trigger = primedTrigger({ ...lineState, lastFireUsage: 30_000 });
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1' },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 130_000,
      currentRevision: 'rev_1',
      persistTiers: () => {},
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, true);
    assert.equal(outcome.tier, 't1', 'one bar above the baseline fires tier 1 only');
    assert.equal(outcome.spliced, false);
    assert.deepEqual(messages, snapshot);
    assert.equal(journaled.some(e => e.kind === 't3-summary-skipped'), false);
    assert.equal(journaled.some(e => e.kind === 't3-summarized'), false);
  }
});


test('ADR-0129: an at-line reading with no queue arms nothing and writes nothing',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const localEstimate = estimateMessagesTokens(messages);
    const ratio = Math.ceil((WINDOW_TOKENS * 0.70) / localEstimate);
    const reading = Math.round(localEstimate * ratio);
    assert.ok(reading >= Math.ceil(WINDOW_TOKENS * 0.70),
      'the scaled local reading is at or above the 70% line');
    const trigger = new PruneWindowTrigger(
      WINDOW_TOKENS, TEST_TIERED.pruneThresholdTokens, TEST_TIERED,
    );
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1', wirePerLocal: ratio },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: null,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, false, 'the line arms nothing, and fires nothing');
    assert.equal(outcome.tier, null);
    assert.equal(outcome.t1Crossed, false);
    assert.equal(outcome.spliced, false, 'the stand-down touches no surface');
    assert.equal(trigger.tierTwoQueued, false, 'the line arms no queue');
    assert.equal(trigger.snapshot().lastFireUsage, null,
      'the reading is not consumed as a baseline');
    assert.equal(trigger.snapshot().belowSinceFire, false,
      'and no excursion mark is written either way');
    assert.equal(trigger.tierState.t1Failed45, false, 'no tier-1 pass ran');
    assert.equal(trigger.tierState.t1Count, 0, 'the stand-down gives no tier-1 count');
    assert.equal(trigger.tierState.t2Count, 0, 'and no tier-2 count');
    assert.equal(persisted.length, 0, 'a bare at-line reading writes nothing');
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assert.ok(row !== undefined, 'the boundary journals its row');
    assert.equal(row.fields['tier'], null);
    assert.equal(row.fields['tierReason'], 'stood-down');
    assert.equal(row.fields['crossed'], false);
    assert.equal('t2Armed' in row.fields, false, 'the row names no arming path');
    assert.equal(row.fields['t2Queued'], false, 'and carries no armed queue');
    assert.equal(row.fields['t1Failed45'], false);
    assert.equal(row.fields['scale'], 'local', 'a local baseline is tagged as such');
    assert.equal(row.fields['estimatedTokens'], reading);
  });

test('ADR-0129: a repeat at the same depth writes nothing and arms no queue', async () => {
  const messages = makeShrinkableConversation(4, 2);
  const trigger = new PruneWindowTrigger(
    WINDOW_TOKENS, TEST_TIERED.pruneThresholdTokens, TEST_TIERED,
  );
  const persisted: DurableTierState[] = [];
  const journaled: JournalRecord[] = [];
  let tiers: DurableTierState = { ...emptyTierState(), liveRevision: 'rev_1' };
  const observe = async (wireTokens: number) => {
    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers,
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });
    tiers = outcome.tiers;
    return outcome;
  };

  await observe(145_000);
  assert.equal(trigger.tierTwoQueued, false, 'the line arms no queue');
  assert.equal(persisted.length, 0, 'a bare at-line reading writes nothing');
  journaled.length = 0;
  await observe(145_000);
  assert.equal(trigger.snapshot().lastFireUsage, null, 'no baseline is written');
  assert.equal(persisted.length, 0, 'a repeat at the same depth writes nothing either');
  assert.equal('t2Armed' in (journaled[0]?.fields ?? {}), false,
    'the repeat row carries no arm marker');
  assert.equal(journaled[0]?.fields['tierReason'], 'stood-down');
  await observe(100);
  assert.equal(journaled.at(-1)?.fields['tierReason'], 'below-bar');
  journaled.length = 0;
  const crossed = await observe(130_000);
  assert.equal(crossed.fired, true, 'one bar of growth over the low fires tier 1');
  assert.equal(crossed.tier, 't1');
  assert.equal(trigger.tierTwoQueued, false, 'and the fire arms nothing by itself');
});

test('ADR-0129: a restart restores the stored queue without re-arming it', async () => {
  const messages = makeShrinkableConversation(4, 2);
  const stored: DurableTierState = {
    ...emptyTierState(),
    liveRevision: 'rev_1',
    trigger: {
      lastFireUsage: 145_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: true,
      t2Queued: true,
    },
  };
  assert.equal(stored.trigger?.t2Queued, true, 'the pass left the queue armed');
  assert.equal(stored.trigger?.t1Failed45, true, 'and the miss that holds it');

  const restored = primedTrigger(stored.trigger!);
  assert.equal(restored.tierTwoQueued, true, 'the armed queue survives the restart');
  assert.equal(restored.snapshot().lastFireUsage, 145_000,
    'the pass baseline survives the restart');
  assert.equal(restored.snapshot().belowSinceFire, false);
  assert.equal(restored.tierState.t1Failed45, true, 'and so does the hold');

  const afterRestart: DurableTierState[] = [];
  const journaled: JournalRecord[] = [];
  await evaluateAndApplyTierBoundary({
    sessionId,
    messages,
    tiers: stored,
    windowTokens: WINDOW_TOKENS,
    pruneTrigger: restored,
    wireTokens: 145_000,
    currentRevision: 'rev_1',
    persistTiers: (next) => { afterRestart.push(next); },
    journal: (kind, fields) => { journaled.push({ kind, fields }); },
  });
  assert.equal('t2Armed' in (journaled[0]?.fields ?? {}), false,
    'the restored baseline is consumed, not re-armed');
  assert.equal(afterRestart.length, 0, 'a plain stand-down writes nothing');
  assert.equal(restored.tierTwoQueued, true, 'the queue is still there for the hijack');
  assert.equal(restored.consumeT2Queue(), true,
    'the restored queue is spendable by the compaction hook');
});

test('ISSUE-1358: a held reading under the tier line journals the hold, not stood-down',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const trigger = primedTrigger({
      lastFireUsage: 145_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 1,
      t2Count: 0,
      t1Failed45: true,
      t2Queued: true,
    });
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];
    await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1' },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 139_999,
      currentRevision: 'rev_1',
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assert.ok(row !== undefined, 'the boundary journals its row');
    assert.equal(row.fields['tierReason'], 'queued-tier-2',
      'the row names the armed hold');
    assert.equal(row.fields['t2Queued'], true, 'and the queue it names is stored');
    assert.equal(row.fields['tier'], null, 'tier 1 does not fire');
    assert.equal(row.fields['crossed'], false);
    assert.equal(persisted.length, 0, 'a stand-down under the hold writes nothing');
  });

test('ISSUE-1171: a restart keeps the below-bar excursion that arms the next at-line reading',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const trigger = primedTrigger({
      lastFireUsage: 145_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
    });
    const persisted: DurableTierState[] = [];
    let tiers: DurableTierState = { ...emptyTierState(), liveRevision: 'rev_1' };
    const journaled: JournalRecord[] = [];
    const observe = async (wireTokens: number): Promise<void> => {
      const outcome = await evaluateAndApplyTierBoundary({
        sessionId,
        messages,
        tiers,
        windowTokens: WINDOW_TOKENS,
        pruneTrigger: trigger,
        wireTokens,
        currentRevision: 'rev_1',
        persistTiers: (next) => { persisted.push(next); },
        journal: (kind, fields) => { journaled.push({ kind, fields }); },
      });
      tiers = outcome.tiers;
    };

    await observe(100);
    assert.equal(trigger.snapshot().belowSinceFire, true, 'the excursion is on the latch');
    assert.equal(journaled.at(-1)?.fields['tierReason'], 'below-bar');
    assert.equal(persisted.length, 1, 'the false->true transition is durable');
    const excursion = persisted[0];
    assert.equal(excursion?.trigger.belowSinceFire, true, 'the excursion is stored');
    assert.equal(excursion?.trigger.lastFireUsage, 100,
      'ADR-0121: the below-bar reading is the low point, so it is the baseline now');
    assert.equal(excursion?.trigger.t2Queued, false, 'the excursion arms nothing yet');
    await observe(100);
    assert.equal(persisted.length, 1, 'a repeated below-bar reading writes nothing');

    const restored = primedTrigger(excursion.trigger);
    assert.equal(restored.snapshot().belowSinceFire, true, 'the excursion survives the restart');
    assert.equal(restored.snapshot().lastFireUsage, 100, 'and so does the lowered baseline');
    assert.equal(restored.tierTwoQueued, false);

    const firedPersists: DurableTierState[] = [];
    const firedJournal: JournalRecord[] = [];
    const fired = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: excursion,
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: restored,
      wireTokens: 120_000,
      currentRevision: 'rev_1',
      persistTiers: (next) => { firedPersists.push(next); },
      journal: (kind, fields) => { firedJournal.push({ kind, fields }); },
    });
    assert.equal(fired.fired, true, 'one bar of growth over the low fires tier 1');
    assert.equal(fired.tier, 't1');
    const row = firedJournal.find(entry => entry.kind === 'prune-threshold');
    assert.equal(row?.fields['tierReason'], 't1');
    assert.equal('t2Armed' in (row?.fields ?? {}), false,
      'the fire carries no arm marker');
    assert.equal(firedPersists.length, 1, 'the fire is durable');
    assert.equal(firedPersists[0]?.trigger.belowSinceFire, false,
      'the fire consumes the restored excursion');
  });


const WIRE_REVISION = 'rev_1';

async function observeWire(input: {
  readonly trigger: PruneWindowTrigger;
  readonly messages: OpencodeMessage[];
  readonly tiers: DurableTierState;
  readonly wireTokens: number;
  readonly windowTokens?: number;
  readonly persisted: DurableTierState[];
  readonly journaled: JournalRecord[];
}): Promise<Awaited<ReturnType<typeof evaluateAndApplyTierBoundary>>> {
  return await evaluateAndApplyTierBoundary({
    sessionId,
    messages: input.messages,
    tiers: input.tiers,
    windowTokens: input.windowTokens ?? WINDOW_TOKENS,
    pruneTrigger: input.trigger,
    wireTokens: input.wireTokens,
    currentRevision: WIRE_REVISION,
    persistTiers: (next) => { input.persisted.push(next); },
    journal: (kind, fields) => { input.journaled.push({ kind, fields }); },
  });
}

function assertWireRow(row: JournalRecord | undefined, reading: number): void {
  assert.ok(row !== undefined, 'the boundary journals its prune-threshold row');
  assert.equal(row.kind, 'prune-threshold');
  assert.equal(row.fields['scale'], 'wire',
    'the reading is the host/wire scale of the matching revision, not a local fallback');
  assert.equal(row.fields['estimatedTokens'], reading,
    'the resolved reading is the host input count');
  assert.equal(row.fields['wireTokens'], reading);
  assert.equal(row.fields['currentRevision'], WIRE_REVISION);
  assert.notEqual(row.fields['localEstimate'], reading,
    'the local estimate differs from the host count, so the wire scale is load-bearing');
}

test('ISSUE-1436: a 200k 65% -> 80% jump fires at the host point',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const trigger = primedTrigger({
      lastFireUsage: 40_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      rebuildBaseline: true,
    });
    trigger.setHostPointTokens(134_464);
    assert.equal(trigger.threshold, 100_000, 'the bar stays under the capped line');
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];
    let tiers: DurableTierState = { ...emptyTierState(), liveRevision: WIRE_REVISION };

    const low = await observeWire({
      trigger, messages, tiers, wireTokens: 130_000, persisted, journaled,
    });
    tiers = low.tiers;
    assert.equal(low.fired, false, 'the 65% reading fires nothing');
    assert.equal(low.tier, null);
    const lowRow = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(lowRow, 130_000);
    assert.equal(lowRow?.fields['tierReason'], 'no-growth');
    assert.equal('t2Armed' in (lowRow?.fields ?? {}), false);
    assert.equal(lowRow?.fields['t2Queued'], false);
    assert.equal(persisted.length, 0, 'a no-growth reading writes nothing');
    assert.equal(trigger.tierTwoQueued, false);

    journaled.length = 0;
    const high = await observeWire({
      trigger, messages, tiers, wireTokens: 160_000, persisted, journaled,
    });
    assert.equal(high.fired, true, 'the 80% reading fires tier 1 at the point');
    assert.equal(high.tier, 't1');
    assert.equal(high.t1Crossed, true);
    assert.equal(high.spliced, false);
    const highRow = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(highRow, 160_000);
    assert.equal(highRow?.fields['tierReason'], 't1',
      'the host point is behind, so the stop line does not stand the fire down');
    assert.equal(highRow?.fields['crossed'], true);
    assert.equal(highRow?.fields['t2Queued'], false, 'a fire arms nothing');
    assert.equal(trigger.tierTwoQueued, false);
    assert.equal(trigger.snapshot().lastFireUsage, 160_000,
      'the fired reading is the cycle baseline');
    assert.equal(trigger.tierState.t1Count, 1, 'one tier-1 fire happened');
    assert.equal(trigger.tierState.t1Failed45, false);
    assert.equal(persisted.length, 1, 'the fire is persisted');
  });

test('ISSUE-1436: a 400k 320,000 reading at the host point queues for the armed fold',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const trigger = new PruneWindowTrigger(
      400_000, TEST_TIERED.pruneThresholdTokens, TEST_TIERED,
    );
    trigger.setHostPointTokens(318_080);
    trigger.noteT2FoldCompleted();
    assert.deepEqual(trigger.observeTier(218_080),
      { fired: false, tier: null, reason: 'baseline' },
      'the fold\'s measured result is the next baseline');
    assert.equal(trigger.tierThreePending, true,
      '218,080 is over the fold\'s line, so the summary is owed');
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await observeWire({
      trigger,
      messages,
      tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION },
      windowTokens: 400_000,
      wireTokens: 320_000,
      persisted,
      journaled,
    });
    assert.equal(outcome.fired, false, 'the armed fold holds the fire');
    assert.equal(outcome.tier, 't3', 'the fold\'s owed summary is the rung');
    assert.equal(outcome.t1Crossed, false);
    assert.deepEqual(outcome.owedSummary, { reading: 320_000, scale: 'host' },
      'and it is bought on this measured reading');
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(row, 320_000);
    assert.equal(row?.fields['window'], 400_000);
    assert.equal(row?.fields['skipAt'], 280_000,
      'the 70% stop line is the displayed target; the point caps nothing');
    assert.equal(row?.fields['tierReason'], 'queued-tier-2',
      'the host point is behind, so the queue holds the fire');
    assert.equal(row?.fields['t2Queued'], true,
      'the fold\'s own result at 218,080 is over the 45% line, so the queue stands (ADR-0129 decision 5)');
    assert.equal(trigger.tierTwoQueued, true);
    assert.equal(trigger.snapshot().lastFireUsage, 218_080,
      'the fold\'s result is the baseline; the 320,000 reading is not consumed');
    assert.equal(trigger.tierState.t1Count, 0);
    assert.equal(trigger.tierState.t1Failed45, false);
    assert.equal(persisted.length, 1,
      'the owed summary and the consumed baseline are durable (ISSUE-336)');
    assert.equal(persisted[0]?.trigger.t3Pending, true,
      'a restart still owes the summary the fold bought');
  });

test('ISSUE-1355: a fold at or under the line owes no summary', async () => {
  const messages = makeShrinkableConversation(4, 2);
  const trigger = new PruneWindowTrigger(
    400_000, TEST_TIERED.pruneThresholdTokens, TEST_TIERED);
  trigger.noteT2FoldCompleted();
  assert.deepEqual(trigger.observeTier(100_000),
    { fired: false, tier: null, reason: 'baseline' });
  assert.equal(trigger.tierThreePending, false,
    '100,000 is under the 180,001 line, so the hold is released');
  const persisted: DurableTierState[] = [];
  const journaled: JournalRecord[] = [];
  const outcome = await observeWire({
    trigger, messages, tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION },
    windowTokens: 400_000, wireTokens: 100_000, persisted, journaled,
  });
  assert.equal(outcome.owedSummary, null, 'no summary is owed');
  assert.equal(outcome.tier, null, 'and no rung is named');
  assert.equal(outcome.fired, false);
  const row = journaled.find(entry => entry.kind === 'prune-threshold');
  assert.equal(row?.fields['t3Pending'], false, 'the row names no debt');
  assert.equal(trigger.tierThreePending, false);
  for (const next of persisted) {
    assert.equal(next.trigger.t3Pending, false, 'nothing durable owes a summary');
  }
});

test('ISSUE-1355: the summary a fold owes is spent once', async () => {
  const messages = makeShrinkableConversation(4, 2);
  const trigger = new PruneWindowTrigger(
    400_000, TEST_TIERED.pruneThresholdTokens, TEST_TIERED);
  trigger.noteT2FoldCompleted();
  trigger.observeTier(218_080);
  assert.equal(trigger.tierThreePending, true, 'the fold owes one summary');
  trigger.noteT3HijackAttempted();
  const persisted: DurableTierState[] = [];
  const journaled: JournalRecord[] = [];
  const outcome = await observeWire({
    trigger, messages, tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION },
    windowTokens: 400_000, wireTokens: 320_000, persisted, journaled,
  });
  assert.equal(outcome.owedSummary, null, 'the next request owes nothing');
  assert.equal(outcome.tier, 't1',
    'and the ordinary growth fire runs free of a debt that was already spent');
});

test('ADR-0129: a cold or pass pending baseline at 140,000 arms nothing and writes nothing',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    for (const seam of ['cold', 'pass'] as const) {
      const trigger = primedTrigger({
        lastFireUsage: 40_000,
        belowSinceFire: false,
        baselinePending: false,
        baselineReason: null,
        t1Count: 0,
        t2Count: 0,
        t1Failed45: false,
        t2Queued: false,
      });
      trigger.setHostPointTokens(134_464);
      if (seam === 'cold') trigger.noteColdBoundary();
      else trigger.notePassCompleted();
      const persisted: DurableTierState[] = [];
      const journaled: JournalRecord[] = [];

      const outcome = await observeWire({
        trigger,
        messages,
        tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION },
        wireTokens: 140_000,
        persisted,
        journaled,
      });
      assert.equal(outcome.spliced, false);
      const row = journaled.find(entry => entry.kind === 'prune-threshold');
      assertWireRow(row, 140_000);
      assert.equal(trigger.tierTwoQueued, false);
      assert.equal(trigger.snapshot().lastFireUsage, 140_000,
        `${seam}: the pending baseline is the at-line reading`);
      assert.equal(trigger.snapshot().baselinePending, false,
        `${seam}: the pending baseline is consumed by this observation`);
      assert.equal(persisted.length, 1,
        `${seam}: the consumed pending baseline is durable (ISSUE-336)`);
      assert.equal(persisted[0]?.trigger.t2Queued, false,
        `${seam}: and it arms no queue`);
      assert.equal(persisted[0]?.trigger.lastFireUsage, 140_000);
      if (seam === 'cold') {
        assert.equal(outcome.fired, false, 'cold: a pending baseline never fires');
        assert.equal(outcome.tier, null);
        assert.equal(outcome.t1Crossed, false);
        assert.equal(row?.fields['tierReason'], 'baseline');
        assert.equal('t2Armed' in (row?.fields ?? {}), false,
          'cold: the bare at-line row carries no arm marker');
        assert.equal(row?.fields['t2Queued'], false);
        assert.equal(row?.fields['t1Failed45'], false, 'cold: no tier-1 pass ran');
      } else {
        assert.equal(outcome.fired, true, 'pass: a result at the line takes the turn');
        assert.equal(outcome.tier, 't1', 'pass: tier 1 fires, never tier 2');
        assert.equal(outcome.t1Crossed, true);
        assert.equal(row?.fields['tierReason'], 't1', 'pass: the row names the fire');
        assert.equal(row?.fields['t1Count'], 1);
        assert.equal(trigger.tierState.t1Count, 1, 'pass: one tier-1 pass now runs');
        assert.equal(persisted[0]?.trigger.t1Count, 1, 'pass: the fire is durable');
      }
    }
  });

test('ISSUE-1436: a fire over the stop line re-arms only on a bar of new growth',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const trigger = primedTrigger({
      lastFireUsage: 40_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      rebuildBaseline: true,
    });
    trigger.setHostPointTokens(134_464);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];
    let tiers: DurableTierState = { ...emptyTierState(), liveRevision: WIRE_REVISION };

    const fired = await observeWire({
      trigger, messages, tiers, wireTokens: 160_000, persisted, journaled,
    });
    tiers = fired.tiers;
    assert.equal(fired.fired, true, 'the 80% reading fires tier 1 at the point');
    assert.equal(fired.tier, 't1');
    assert.equal(trigger.tierTwoQueued, false, 'the fire arms no queue');
    assert.equal(persisted.length, 1, 'the fire is persisted');
    assert.equal(trigger.snapshot().lastFireUsage, 160_000,
      'the fired reading is the cycle baseline');

    journaled.length = 0;
    const retry = await observeWire({
      trigger, messages, tiers, wireTokens: 160_000, persisted, journaled,
    });
    assert.equal(retry.fired, false, 'the same depth does not fire twice');
    assert.equal(retry.tier, null);
    assert.equal(retry.t1Crossed, false);
    assertWireRow(journaled.find(entry => entry.kind === 'prune-threshold'), 160_000);
    assert.equal(journaled[0]?.fields['tierReason'], 'stood-down',
      'the next fire waits a bar of growth above 160,000');
    assert.equal('t2Armed' in (journaled[0]?.fields ?? {}), false,
      'a same-depth retry carries no arm marker');
    assert.equal(journaled[0]?.fields['t2Queued'], false);
    assert.equal(trigger.tierTwoQueued, false, 'the retry arms nothing');
    assert.equal(trigger.snapshot().lastFireUsage, 160_000,
      'and keeps the fired baseline');
    assert.equal(persisted.length, 1, 'a same-depth retry writes nothing');
  });

test('ADR-0126: a bar-is-line tier-1 fire needs one bar of growth above the baseline',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const barAtLine: TieredCompactionConfig = {
      ...TEST_TIERED,
      tierLineRatio: 0.5,
      pruneThresholdTokens: 100_000,
    };
    const trigger = new PruneWindowTrigger(200_000, 100_000, barAtLine);
    assert.equal(trigger.threshold, 100_000, 'the configured bar equals the 50% line');
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    trigger.restore({
      lastFireUsage: 39_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      rebuildBaseline: true,
    });
    const outcome = await observeWire({
      trigger,
      messages,
      tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION },
      wireTokens: 139_000,
      persisted,
      journaled,
    });
    assert.equal(outcome.fired, true, 'one bar of growth over the baseline fires under the line');
    assert.equal(outcome.tier, 't1');
    assert.equal(outcome.t1Crossed, true);
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(row, 139_000);
    assert.equal(row?.fields['tierReason'], 't1-tier-line');
    assert.equal(row?.fields['t2Queued'], false,
      'the at-line fire writes no queue on its own row');
    assert.equal('t2Armed' in (row?.fields ?? {}), false, 'a fire carries no arm marker');
    assert.equal(trigger.tierTwoQueued, false, 'the fire arms nothing by itself');
    assert.equal(trigger.tierState.t1Count, 1);
    assert.equal(trigger.tierState.t1Failed45, false);
    assert.equal(persisted.length, 1);

    trigger.noteT1Completed();
    journaled.length = 0;
    const afterPass = await observeWire({
      trigger,
      messages,
      tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION },
      wireTokens: 139_000,
      persisted,
      journaled,
    });
    assert.equal(afterPass.fired, false, 'the post-pass reading is a baseline, not a fire');
    assert.equal(afterPass.tier, null);
    const postRow = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(postRow, 139_000);
    assert.equal(postRow?.fields['tierReason'], 'baseline');
    assert.equal(postRow?.fields['t2Queued'], true,
      'the post-pass reading over the tier-2 line arms the queue');
    assert.equal(trigger.tierTwoQueued, true);
    assert.equal(trigger.tierState.t1Failed45, true, 'the pass left the depth over the share');
    assert.equal(persisted.length, 2, 'the arm persists with the trigger state');
    assert.equal(persisted[1]?.trigger.t2Queued, true);
    assert.equal(trigger.consumeT2Queue(), true, 'the queue the pass armed is spendable');
  });


test('ADR-0104: a 200k host row re-bases a locally tagged baseline instead of firing',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const localEstimate = estimateMessagesTokens(messages);
    const localRatio = 80_000 / localEstimate;
    const trigger = primedTrigger({
      lastFireUsage: 80_000,
      belowSinceFire: true,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      baselineFromEstimate: true,
    });
    trigger.setHostPointTokens(134_464);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await observeWire({
      trigger,
      messages,
      tiers: {
        ...emptyTierState(),
        liveRevision: WIRE_REVISION,
        wirePerLocal: localRatio,
        baselineScale: 'local',
      },
      wireTokens: 144_000,
      persisted,
      journaled,
    });

    assert.equal(outcome.fired, false, 'the first host row re-bases instead of firing');
    assert.equal(outcome.tier, null);
    assert.equal(outcome.t1Crossed, false);
    assert.equal(outcome.spliced, false);
    assert.equal(trigger.snapshot().lastFireUsage, 144_000,
      'the host row is the new baseline');
    assert.equal(trigger.snapshot().belowSinceFire, false,
      'a consumed baseline is not an excursion');
    assert.equal(trigger.snapshot().baselinePending, false, 'the re-base is consumed by this observation');
    assert.equal(trigger.snapshot().t2Queued, false, 'the at-line reading arms no queue');
    assert.equal(trigger.tierState.t1Count, 0, 'no tier-1 pass ran');
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(row, 144_000);
    assert.equal(row?.fields['tierReason'], 'baseline');
    assert.equal('t2Armed' in (row?.fields ?? {}), false, 'the row names no arming path');
    assert.equal(row?.fields['t2Queued'], false);
    assert.equal(row?.fields['postPassStopAt'], 90_001,
      'the tiered row journals the 45% soft line, not the single-tier 55%');
    assert.equal(row?.fields['baselineScale'], 'host', 'the row names the new baseline scale');
    assert.equal(row?.fields['rebased'], true, 'the row names the re-base');
    assert.equal(outcome.tiers.baselineScale, 'host');
    assert.equal(persisted.length, 1,
      'the re-based baseline is durable; the at-line reading arms nothing on it');
    assert.equal(persisted[0]?.trigger.t2Queued, false);
    assert.equal(persisted[0]?.trigger.lastFireUsage, 144_000);
  });

test('ADR-0104: a 400k host row re-bases a locally tagged baseline instead of firing',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const localEstimate = estimateMessagesTokens(messages);
    const trigger = new PruneWindowTrigger(
      400_000, TEST_TIERED.pruneThresholdTokens, TEST_TIERED,
    );
    trigger.setHostPointTokens(320_000);
    trigger.restore({
      lastFireUsage: 180_000,
      belowSinceFire: true,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      baselineFromEstimate: true,
    });
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await observeWire({
      trigger,
      messages,
      tiers: {
        ...emptyTierState(),
        liveRevision: WIRE_REVISION,
        wirePerLocal: 180_000 / localEstimate,
        baselineScale: 'local',
      },
      wireTokens: 280_000,
      windowTokens: 400_000,
      persisted,
      journaled,
    });

    assert.equal(outcome.fired, false, 'the host row re-bases at 280,000 too');
    assert.equal(outcome.tier, null);
    assert.equal(outcome.t1Crossed, false);
    assert.equal(trigger.snapshot().lastFireUsage, 280_000);
    assert.equal(trigger.snapshot().belowSinceFire, false);
    assert.equal(trigger.snapshot().t2Queued, false, 'the at-line reading arms no queue');
    assert.equal(trigger.tierState.t1Count, 0);
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(row, 280_000);
    assert.equal(row?.fields['window'], 400_000);
    assert.equal(row?.fields['tierReason'], 'baseline');
    assert.equal('t2Armed' in (row?.fields ?? {}), false, 'the row names no arming path');
    assert.equal(row?.fields['postPassStopAt'], 180_001,
      'the 400k tiered row journals the 45% soft line');
    assert.equal(row?.fields['baselineScale'], 'host');
    assert.equal(row?.fields['rebased'], true);
    assert.equal(outcome.tiers.baselineScale, 'host');
    assert.equal(persisted.length, 1,
      'the re-based baseline is durable; the at-line reading arms nothing on it');
    assert.equal(persisted[0]?.trigger.t2Queued, false);
    assert.equal(persisted[0]?.trigger.lastFireUsage, 280_000);
    assert.equal(persisted[0]?.baselineScale, 'host');
  });

test('ISSUE-1351: a host row re-bases a local baseline upward below the line',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const localEstimate = estimateMessagesTokens(messages);
    const trigger = primedTrigger({
      lastFireUsage: 80_000,
      belowSinceFire: true,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
      baselineFromEstimate: true,
    });
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await observeWire({
      trigger,
      messages,
      tiers: {
        ...emptyTierState(),
        liveRevision: WIRE_REVISION,
        wirePerLocal: 80_000 / localEstimate,
        baselineScale: 'local',
      },
      wireTokens: 120_000,
      persisted,
      journaled,
    });

    assert.equal(outcome.fired, false, 'no fire at 120,000 on a 100,000 bar');
    assert.equal(outcome.t1Crossed, false);
    assert.equal(trigger.snapshot().lastFireUsage, 120_000,
      'the host row replaced the estimate baseline, not lowered against it');
    assert.equal(trigger.snapshot().baselineFromEstimate, undefined,
      'and the baseline it left is a host one');
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assertWireRow(row, 120_000);
    assert.equal(row?.fields['tierReason'], 'baseline');
    assert.equal(row?.fields['rebased'], true, 'the row names the re-base');
    assert.equal(row?.fields['baselineScale'], 'host');
    assert.equal(persisted[0]?.trigger.lastFireUsage, 120_000,
      'the re-based baseline is durable');
    assert.equal(persisted[0]?.baselineScale, 'host');
  });

test('ISSUE-1436: an untagged or host-tagged baseline fires at the 144,000 host row',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const { baselineScale: _absent, ...untagged } = emptyTierState();
    const tags: readonly (DurableTierState['baselineScale'])[] = [undefined, 'host'];
    for (const tag of tags) {
      const trigger = primedTrigger({
        lastFireUsage: 80_000,
        belowSinceFire: true,
        baselinePending: false,
        baselineReason: null,
        t1Count: 0,
        t2Count: 0,
        t1Failed45: false,
        t2Queued: false,
      });
      trigger.setHostPointTokens(134_464);
      const persisted: DurableTierState[] = [];
      const journaled: JournalRecord[] = [];
      const tiers: DurableTierState = {
        ...(tag === undefined ? untagged : { ...emptyTierState(), baselineScale: tag }),
        liveRevision: WIRE_REVISION,
      };

      const outcome = await observeWire({
        trigger, messages, tiers, wireTokens: 144_000, persisted, journaled,
      });

      assert.equal(outcome.fired, true,
        `${String(tag)}: no re-base, and the host point fires the turn`);
      assert.equal(outcome.tier, 't1');
      assert.equal(outcome.t1Crossed, true);
      assert.equal(trigger.snapshot().lastFireUsage, 144_000,
        'the fired reading is the cycle baseline');
      assert.equal(trigger.snapshot().t2Queued, false, 'the fire arms no queue');
      assert.equal(trigger.tierState.t1Count, 1, 'one tier-1 pass ran');
      const row = journaled.find(entry => entry.kind === 'prune-threshold');
      assertWireRow(row, 144_000);
      assert.equal(row?.fields['tierReason'], 't1',
        'the host point is behind, so the stop line does not stand the fire down');
      assert.equal('t2Armed' in (row?.fields ?? {}), false, 'the row names no arming path');
      assert.equal(row?.fields['t2Queued'], false);
      assert.equal(row?.fields['rebased'], false);
      assert.equal(row?.fields['baselineScale'], 'host',
        'the fire sets the host reading\'s own scale');
      assert.equal(outcome.tiers.baselineScale, 'host');
      assert.equal(persisted.length, 1, 'the fire is persisted');
    }
  });

test('Stale-row guard: a stale wire row is a local reading and teaches no ratio',
  async () => {
    const readingTiers = {
      ...emptyTierState(), liveRevision: 'rev-1', wirePerLocal: 1.5,
    };
    const stale = resolveTierReading({
      wireTokens: 144_000,
      wireRowStale: true,
      currentRevision: 'rev-1',
      tiers: readingTiers,
      localEstimate: 80_000,
    });
    assert.deepEqual(stale, {
      reading: 120_000, scale: 'local', localEstimate: 80_000, wirePerLocal: 1.5,
    }, 'the stale row is not the reading and does not learn the ratio');
    const fresh = resolveTierReading({
      wireTokens: 144_000,
      currentRevision: 'rev-1',
      tiers: readingTiers,
      localEstimate: 80_000,
    });
    assert.deepEqual(fresh, {
      reading: 144_000, scale: 'wire', localEstimate: 80_000, wirePerLocal: 1.8,
    }, 'the same row without the stale flag would be wire at 1.8');

    const messages = makeShrinkableConversation(4, 2);
    const localEstimate = estimateMessagesTokens(messages);
    const trigger = primedTrigger({
      lastFireUsage: 40_000,
      belowSinceFire: true,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
    });
    trigger.setHostPointTokens(134_464);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: WIRE_REVISION, wirePerLocal: 1.5 },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: 144_000,
      wireRowStale: true,
      currentRevision: WIRE_REVISION,
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, false, 'the stale row cannot reach the 134,464 cap');
    assert.equal(trigger.snapshot().lastFireUsage, 40_000,
      'the stale row is not the baseline');
    assert.equal(outcome.tiers.wirePerLocal, 1.5,
      'the ratio is the stored one, not 144,000 / localEstimate');
    assert.equal(persisted.length, 0, 'nothing durable was written');
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assert.ok(row !== undefined);
    assert.equal(row.fields['scale'], 'local');
    assert.equal(row.fields['estimatedTokens'], Math.round(localEstimate * 1.5));
    assert.equal(row.fields['wireTokens'], 144_000, 'the raw stale row stays in the row');
    assert.equal(row.fields['wireRowStale'], true);
    assert.equal(row.fields['rebased'], false);
  });

test('ADR-0104: a local reading after a host baseline is still observed',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const localEstimate = estimateMessagesTokens(messages);
    const trigger = primedTrigger({
      lastFireUsage: 145_000,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
    });
    trigger.setHostPointTokens(134_464);
    const persisted: DurableTierState[] = [];
    const journaled: JournalRecord[] = [];

    const outcome = await evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: {
        ...emptyTierState(),
        liveRevision: WIRE_REVISION,
        wirePerLocal: 123 / localEstimate,
        baselineScale: 'host',
      },
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      wireTokens: null,
      currentRevision: WIRE_REVISION,
      persistTiers: (next) => { persisted.push(next); },
      journal: (kind, fields) => { journaled.push({ kind, fields }); },
    });

    assert.equal(outcome.fired, false);
    assert.equal(trigger.snapshot().lastFireUsage, 145_000,
      'the host baseline is not replaced by a local reading');
    assert.equal(trigger.snapshot().belowSinceFire, true,
      'the local reading was observed and set the excursion');
    assert.equal(outcome.tiers.baselineScale, 'host',
      'a below-bar local reading does not re-tag the host baseline');
    const row = journaled.find(entry => entry.kind === 'prune-threshold');
    assert.ok(row !== undefined);
    assert.equal(row.fields['scale'], 'local');
    assert.equal(row.fields['estimatedTokens'], 123);
    assert.equal(row.fields['tierReason'], 'below-bar');
    assert.equal(row.fields['rebased'], false, 'only a wire reading can re-base');
    assert.equal(row.fields['baselineScale'], 'host');
    assert.equal(persisted.length, 1, 'the excursion is durable');
    assert.equal(persisted[0]?.baselineScale, 'host', 'the persisted tag is unchanged');
  });

test('ISSUE-1407: the menu draws the stand-down instead of a fire number', () => {
  const mount = Object.freeze({
    enabled: true, pruneThresholdTokens: 40_000, t2PostPassRatio: 0.4, tierLineRatio: 0.4,
  });
  const base = {
    mount,
    policy: EMPTY_SESSION_POLICY,
    windowTokens: 200_000,
    hostPointTokens: 160_000,
    lastFireUsage: 80_500,
    foldArmed: false,
  };
  const up = policyView(base);
  assert.equal(up.stoodDown, undefined, 'a standing tier 1 reports no stand-down');
  assert.equal(up.nextFireTokens, 120_500, 'and names the fire one bar above the baseline');
  assert.equal(nextFireTextOf(up), 'Next T1 fire: 120,500 tokens');

  const down = policyView({ ...base, stoodDown: true });
  assert.equal(down.stoodDown, true, 'the verdict is reported');
  assert.equal(down.nextFireTokens, undefined, 'a stood-down tier 1 names no number');
  const text = nextFireTextOf(down);
  assert.ok(text !== null && text.includes('stood down'), 'the row names the state');
  assert.ok(text !== null && text.includes('compaction point'),
    'and the point the fold waits for');
  assert.equal(/[0-9][0-9,]{2,}/.test(text ?? ''), false, 'no token count is drawn');
  assert.ok((nextFireTextOf(down, 'zh') ?? '').includes('停火'), 'and the zh row names it too');

  const armed = policyView({
    ...base,
    stoodDown: true,
    foldArmed: true,
    policy: { ...EMPTY_SESSION_POLICY, stopAutoTriggerNearCompaction: false },
  });
  assert.equal(armed.foldAtCompactionPoint, true, 'the fold waits for the compaction point');
  assert.equal(armed.foldAtTokens, 160_000, 'and names that point');
});

test('ISSUE-1419: the menu names the fire core will make, capped under the stop line', () => {
  const mount = Object.freeze({
    enabled: true, pruneThresholdTokens: 40_000, t2PostPassRatio: 0.4, tierLineRatio: 0.4,
  });
  const base = {
    mount,
    policy: EMPTY_SESSION_POLICY,
    windowTokens: 200_000,
    hostPointTokens: 160_000,
    lastFireUsage: 120_000,
    foldArmed: false,
  };
  assert.equal(t1FireTargetOf(120_000, 40_000, 200_000)?.at, 139_999,
    'core fires at the last reading strictly under the line');
  const view = policyView(base);
  assert.equal(view.nextFireTokens, 139_999,
    'the menu names the fire, not the stand-down line');
  const off = policyView({
    ...base,
    foldArmed: true,
    policy: { ...EMPTY_SESSION_POLICY, stopAutoTriggerNearCompaction: false },
  });
  assert.equal(off.foldAtTokens, 139_999, 'and the fold point inherits the same cap');
  assert.equal(policyView({ ...base, lastFireUsage: null }).nextFireTokens, 40_000,
    'a cold ladder names the bar');

  for (const window of [200_000, 333_333]) {
    const tierLine = Math.ceil(window * 0.4);
    for (const baseline of [null, 0, 80_500, 120_000, 139_999, 140_000, 200_000]) {
      const expected = t1FireTargetOf(baseline, 40_000, window, tierLine)?.at;
      assert.equal(policyView({ ...base, windowTokens: window, lastFireUsage: baseline })
        .nextFireTokens, expected, `window ${window}, baseline ${String(baseline)}`);
    }
  }
});
test('ISSUE-1407: the re-base pends a baseline without releasing the fold a pass armed', async () => {
  const ladder = Object.freeze({
    ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.4, tierLineRatio: 0.4, keepReasoningTurns: 2,
  });
  const messages = makeShrinkableConversation(4, 1);
  const trigger = new PruneWindowTrigger(200_000, 40_000, ladder);
  const boundary = async (reading: number) => evaluateAndApplyTierBoundary({
    sessionId,
    messages,
    tiers: { ...emptyTierState(), liveRevision: 'rev_1', baselineScale: 'local' },
    windowTokens: 200_000,
    pruneTrigger: trigger,
    wireTokens: reading,
    currentRevision: 'rev_1',
    persistTiers: () => {},
    journal: () => {},
  });
  trigger.noteT1Completed();
  const first = await boundary(90_000);
  assert.equal(first.fired, false, 'the pass result is a baseline, not a fire');
  assert.equal(trigger.tierTwoQueued, true, 'the post-pass reading over the line queues the fold');
  assert.equal(trigger.t1StoodDown, true, 'and the pass stood tier 1 down');
  const rebased = await boundary(90_500);
  assert.equal(rebased.fired, false, 'the re-base fires nothing');
  assert.equal(trigger.snapshot().lastFireUsage, 90_500, 'the host reading became the baseline');
  assert.equal(trigger.tierTwoQueued, true, 'and the fold the pass armed is still queued');
  assert.equal(trigger.tierState.t1Failed45, true, 'with the miss that armed it');
  assert.equal(trigger.t1StoodDown, true, 'and the verdict the pass left stands');
  assert.equal(trigger.tierState.t1Count, 0, 'no counter moved');
});


test(
  'ISSUE-1426: the row that follows a pass through a stale wire row arms no hold',
  async () => {
    const messages = makeShrinkableConversation(4, 2);
    const trigger = new PruneWindowTrigger(
      WINDOW_TOKENS,
      TEST_TIERED.pruneThresholdTokens,
      TEST_TIERED,
    );
    const journaled: JournalRecord[] = [];
    const baseDeps = {
      sessionId,
      messages,
      windowTokens: WINDOW_TOKENS,
      pruneTrigger: trigger,
      persistTiers: () => {},
      journal: (kind: string, fields: Record<string, unknown>) => { journaled.push({ kind, fields }); },
    };
    const fired = await evaluateAndApplyTierBoundary({
      ...baseDeps,
      tiers: { ...emptyTierState(), liveRevision: "rev_1" },
      wireTokens: 100_000,
      currentRevision: "rev_1",
    });
    assert.equal(fired.fired, true, "the pass fires on a billed row");
    trigger.noteT1Completed();
    journaled.length = 0;
    const stale = await evaluateAndApplyTierBoundary({
      ...baseDeps,
      tiers: { ...fired.tiers, liveRevision: "rev_2" },
      wireTokens: 104_897,
      wireRowStale: true,
      currentRevision: "rev_2",
    });
    const row = journaled.find(e => e.kind === "prune-threshold");
    assert.ok(row !== undefined, "the boundary journaled its row");
    assert.equal(row.fields["scale"], "local", "the row is an estimate, not a bill");
    assert.equal(row.fields["wireRowStale"], true, "its wire row is stale");
    assert.ok(Number(row.fields["estimatedTokens"]) > 90_001,
      "and the estimate is over the pass line");
    assert.equal(row.fields["tierReason"], "baseline", "the row is the pass result");
    assert.equal(row.fields["t2Queued"], false, "an estimate arms no fold");
    assert.equal(row.fields["t1Failed45"], false, "and stamps no post-pass verdict");
    assert.equal(trigger.t1StoodDown, false, "and stands nothing down");
    const billed = await evaluateAndApplyTierBoundary({
      ...baseDeps,
      tiers: { ...stale.tiers, liveRevision: "rev_3" },
      wireTokens: 74_643,
      currentRevision: "rev_3",
    });
    assert.equal(billed.fired, false);
    assert.equal(trigger.tierTwoQueued, false, "the billed result arms nothing either");
    assert.equal(trigger.snapshot().lastFireUsage, 74_643, "and it is the measured baseline");
  },
);

runSuite('packages/adapters/opencode/test/tier-ladder.test.ts');

test('ADR-0129: the armed fold holds the request-time tier-1 crossing, and off fires it', async () => {
  const ladder = Object.freeze({
    ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.4, tierLineRatio: 0.4, keepReasoningTurns: 2,
  });
  const messages = makeShrinkableConversation(4, 1);

  const boundary = async (trigger: PruneWindowTrigger, reading: number, persist: (next: DurableTierState) => void) =>
    evaluateAndApplyTierBoundary({
      sessionId,
      messages,
      tiers: { ...emptyTierState(), liveRevision: 'rev_1' },
      windowTokens: 200_000,
      pruneTrigger: trigger,
      wireTokens: reading,
      currentRevision: 'rev_1',
      persistTiers: persist,
      journal: () => {},
    });

  const held = new PruneWindowTrigger(200_000, 40_000, ladder);
  const heldPersisted: DurableTierState[] = [];
  held.noteT1Completed();
  const armed = await boundary(held, 120_500, next => { heldPersisted.push(next); });
  assert.equal(armed.fired, false, 'the pass result is a baseline, not a fire');
  assert.equal(armed.tier, null);
  assert.equal(held.tierTwoQueued, true, 'the fold is queued for the compaction point');
  assert.equal(heldPersisted.length, 1, 'and the arm is durable');
  for (const reading of [130_000, 138_000]) {
    const outcome = await boundary(held, reading, () => {});
    assert.equal(outcome.fired, false,
      `${reading} is a tier-1 crossing on today's rules, and the armed fold holds it`);
    assert.equal(outcome.tier, null);
    assert.equal(outcome.t1Crossed, false);
  }
  assert.equal(held.tierState.t1Count, 0, 'no request-time tier-1 pass ran while the fold waits');
  assert.equal(held.tierState.t2Queued, true,
    'the queue the compaction hook folds on is still there');
  assert.equal(held.consumeT2Queue(), true,
    'the host compaction hook takes the queue and runs the fold');

  const free = new PruneWindowTrigger(200_000, 40_000, ladder);
  free.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  free.applySessionPolicy(null);
  assert.equal(free.stopAutoTriggerNearCompaction, true,
    'a cleared policy is the shipped answer again, which is on');
  free.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  assert.equal((await boundary(free, 80_500, () => {})).fired, true,
    'off: with no fold to hold it, the at-line reading fires tier 1');
  const crossing = await boundary(free, 120_500, () => {});
  assert.equal(crossing.fired, true, 'off: tier 1 fires at the next tier-1 point');
  assert.equal(crossing.tier, 't1');
  assert.equal(crossing.t1Crossed, true);
  assert.equal(free.tierTwoQueued, false, 'and no fold is queued');
});

test('ADR-0129: the view names the fold and the point it runs at, on and off', () => {
  const mount = Object.freeze({
    enabled: true, pruneThresholdTokens: 40_000, t2PostPassRatio: 0.4, tierLineRatio: 0.4,
  });
  const base = {
    mount,
    windowTokens: 200_000,
    hostPointTokens: 160_000,
    lastFireUsage: 80_500,
    foldArmed: true,
  };
  const on = policyView({ ...base, policy: EMPTY_SESSION_POLICY });
  assert.equal(on.stopAutoTriggerNearCompaction, true,
    'the option is on for a session that has no value');
  assert.equal(on.foldArmed, true, 'the queued fold is reported');
  assert.equal(on.foldAtCompactionPoint, true, 'on: the fold runs at the compaction point');
  assert.equal(on.foldAtTokens, 160_000, 'and the point it names is the host compaction point');

  const off = policyView({
    ...base,
    policy: { ...EMPTY_SESSION_POLICY, stopAutoTriggerNearCompaction: false },
  });
  assert.equal(off.stopAutoTriggerNearCompaction, false);
  assert.equal(off.foldAtCompactionPoint, false, 'off: the fold runs at the next T1 point');
  assert.equal(off.foldAtTokens, on.nextFireTokens,
    'and that point is the next-fire reading the view already reports');

  const idle = policyView({ ...base, foldArmed: false, policy: EMPTY_SESSION_POLICY });
  assert.equal(idle.foldArmed, undefined, 'no fold due, no fold reported');
  assert.equal(idle.foldAtTokens, undefined);
});

test('ISSUE-1339: stored tier shares land on their exact token in the opencode mirror', () => {
  const mount = Object.freeze({
    enabled: true, pruneThresholdTokens: 40_000, t2PostPassRatio: 0.4, tierLineRatio: 0.4,
  });
  const view = policyView({
    mount,
    policy: { ...EMPTY_SESSION_POLICY, t2Percent: 58, t3Percent: 28 },
    windowTokens: 200_000,
    hostPointTokens: null,
    lastFireUsage: null,
  });
  assert.equal(view.effective?.t3, 56_000,
    '28% of 200,000 is exactly 56,000, not the float ceiling 56,001');
  assert.equal(view.effective?.t2, 116_001,
    '58% of 200,000 is exactly 116,000, and the strictly-over line is 116,001');
  assert.equal(tierLineOf(200_001, 0.28), 56_001);
  assert.equal(t2LineOf(200_001, 0.28), 56_001);

  const stored = Object.freeze({
    enabled: true, pruneThresholdTokens: 40_000,
    t2PostPassRatio: 0.675, tierLineRatio: 0.67232,
  });
  const storedView = policyView({
    mount: stored,
    policy: EMPTY_SESSION_POLICY,
    windowTokens: 200_000,
    hostPointTokens: null,
    lastFireUsage: null,
  });
  assert.equal(storedView.effective?.t3, 134_464,
    '0.67232 of 200,000 is exactly 134,464');
  assert.equal(storedView.effective?.t2, 135_001,
    '0.675 of 200,000 is exactly 135,000, and the over line is 135,001');
  assert.equal(tierLineOf(200_000, 0.675), 135_000);
  assert.equal(t2LineOf(200_000, 0.67232), 134_465);
});

