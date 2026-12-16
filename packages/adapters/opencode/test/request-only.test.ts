
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, UnitTracker } from '@cremator/core';
import type { LedgerEvent } from '@cremator/core';
import { OPENCODE_ASK_FLOOR_BYTES } from '../src/ask.js';
import type {
  OpencodeCommandDefinition, OpencodeGenerateInput, OpencodeHostEvent,
  OpencodeIdleHookInput, OpencodeMessage, OpencodePluginContext, OpencodeSessionContext,
} from '../src/host.js';
import { createOpencodeMount, createOpencodePlugin } from '../src/plugin.js';
import { createOpencodePort } from '../src/port.js';
import {
  readDurableInstall, readDurableTierState, writeDurableInstall, writeDurableTierState,
} from '../src/mount-state.js';
import { resolveStorage, sessionStorage } from '../src/storage.js';
import { TIER_SYNTHETIC_ID_PREFIX } from '../src/tier-config.js';
import { emptyTierState, messageContentHash } from '../src/tier-state.js';
import type { OpencodeJournalRecord, OpencodeMount, OpencodeMountOptions } from '../src/plugin.js';
import { deriveOpencodeSnapshot } from '../src/snapshot.js';
import {
  assistantMessage, message, sessionContext, sessionId, text, textResult, toolCall, toolMessage,
  toolResult, userMessage,
} from './fixtures.js';

const NOTE = `# Note\n\n${'alpha-'.repeat(120)}\n`;
const OTHER = `# Other\n\n${'bravo-'.repeat(120)}\n`;
const TWO_REMOVALS = '{"1":{"forgetall":true,"summary":"alpha"}}\n'
  + '{"2":{"forgetall":true,"summary":"bravo"}}';

function twoUnitMessages(): OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('Read both notes.')]),
    assistantMessage('msg_a1', [
      text('Reading NOTES.md.'), toolCall('call_1', 'read', { filePath: 'NOTES.md' }),
    ]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult(NOTE))]),
    assistantMessage('msg_a2', [
      text('Reading OTHER.md.'), toolCall('call_2', 'read', { filePath: 'OTHER.md' }),
    ]),
    toolMessage('msg_t2', [toolResult('call_2', 'read', textResult(OTHER))]),
    assistantMessage('msg_a3', [text('Both notes say body.')]),
  ];
}

function prefixMessages(): OpencodeMessage[] {
  return twoUnitMessages().slice(0, 3);
}

function unitIdOf(callId: string): string {
  const snapshot = deriveOpencodeSnapshot(twoUnitMessages(), { sessionId }).snapshot;
  const unit = new UnitTracker({ sessionId, barBytes: OPENCODE_ASK_FLOOR_BYTES }).units(snapshot)
    .find(candidate => candidate.nodeId.endsWith(`:tool:${callId}`));
  assert.ok(unit !== undefined, `the ${callId} result is one unit`);
  return unit.id;
}

function stepUsage(messageId: string, inputTokens: number): OpencodeHostEvent {
  return {
    type: 'session.step.ended',
    data: {
      sessionID: sessionId, assistantMessageID: messageId, finish: 'stop', cost: 0,
      tokens: { input: inputTokens, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
}

function journalLines(): {
  readonly records: OpencodeJournalRecord[];
  of(kind: string): OpencodeJournalRecord[];
} {
  const records: OpencodeJournalRecord[] = [];
  return { records, of: kind => records.filter(record => record.kind === kind) };
}

function cleanupDir(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

function options(
  askGenerate: (input: OpencodeGenerateInput) => Promise<{ text: string }>,
  records: OpencodeJournalRecord[],
): OpencodeMountOptions {
  return {
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 100,
    askGrammar: 'prune-two-option',
    askTimeoutMs: 0,
    askGenerate,
    journal: record => records.push(record),
  };
}

interface Seeded {
  readonly mount: OpencodeMount;
  readonly entry: NonNullable<ReturnType<OpencodeMount['sessions']['get']>>;
  readonly lines: ReturnType<typeof journalLines>;
  readonly generateCalls: OpencodeGenerateInput[];
}

async function seedSettledVerdicts(): Promise<Seeded> {
  const lines = journalLines();
  const generateCalls: OpencodeGenerateInput[] = [];
  const mount = createOpencodeMount(options(async (input) => {
    generateCalls.push(input);
    return { text: TWO_REMOVALS };
  }, lines.records));
  await mount.transform(sessionId, twoUnitMessages());
  await mount.event(stepUsage('msg_usage_1', 50));
  await mount.transform(sessionId, twoUnitMessages());
  await mount.event(stepUsage('msg_usage_2', 150));
  await mount.idle(sessionId);
  const entry = mount.sessions.get(sessionId);
  assert.ok(entry !== undefined, 'the session is mounted');
  assert.equal(generateCalls.length, 1, 'the seed ask fired once');
  assert.equal(entry.askVerdicts.size, 2, 'both readable verdicts are stored');
  assert.equal(entry.deferredApply, true, 'the apply waits for a request');
  return { mount, entry, lines, generateCalls };
}

function messageText(message: OpencodeMessage): string {
  return message.content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => String(part['text']))
    .join('');
}

function receiptOf(messages: readonly OpencodeMessage[]): OpencodeMessage | undefined {
  return messages.find(message => messageText(message).startsWith('[not retained] '));
}

function carriesResult(messages: readonly OpencodeMessage[], callId: string): boolean {
  return messages.some(message => message.content.some(part =>
    part.type === 'tool-result' && part['id'] === callId));
}

test('ADR-0074: a compaction prefix gets the settled removal and its receipt', async () => {
  const seeded = await seedSettledVerdicts();
  const { mount, entry, lines } = seeded;
  try {
    const input = sessionContext(prefixMessages());
    assert.equal(carriesResult(input.messages, 'call_1'), true, 'the prefix carries the unit');
    await mount.requestOnly('compaction', input);

    assert.equal(carriesResult(input.messages, 'call_1'), false,
      `the unit the prefix carries left the summary request: `
        + JSON.stringify(lines.of('request-only').at(-1)));
    const receipt = receiptOf(input.messages);
    assert.ok(receipt !== undefined, 'the request carries its receipt');
    assert.match(messageText(receipt), /\[not retained\] .*· necromancy recall:sha256:[0-9a-f]{64}$/u,
      'the receipt is the product line with the recall id');
    const applied = lines.of('request-only').at(-1);
    assert.equal(applied?.['requestKind'], 'compaction');
    assert.equal(applied?.['applied'], true);
    assert.equal(applied?.['removals'], 1);
    assert.equal(applied?.['skipped'], 1, 'the unit outside the prefix was skipped');
    assert.equal(typeof applied?.['intentId'], 'string', 'the line carries an intent id');
    assert.ok((applied?.['intentId'] as string).length > 0, 'the intent id is not blank');
  } finally {
    await mount.close();
  }
});

test('ADR-0074: a unit outside the compaction prefix keeps its stored verdict', async () => {
  const seeded = await seedSettledVerdicts();
  const { mount, entry } = seeded;
  const firstUnit = unitIdOf('call_1');
  const secondUnit = unitIdOf('call_2');
  try {
    const verdictsBefore = [...entry.askVerdicts.keys()].sort();
    const askedBefore = [...entry.askedUnitIds].sort();
    await mount.requestOnly('compaction', sessionContext(prefixMessages()));
    assert.deepEqual([...entry.askVerdicts.keys()].sort(), verdictsBefore,
      'no verdict was dropped: a missing unit is not proof it is gone');
    assert.equal(entry.askVerdicts.has(firstUnit), true);
    assert.equal(entry.askVerdicts.has(secondUnit), true,
      'the unit outside the prefix keeps its verdict for the normal request');
    assert.deepEqual([...entry.askedUnitIds].sort(), askedBefore,
      'no claim was released or added');
    assert.equal(entry.durableAskVerdicts.size, 2, 'the durable record still owes both');
  } finally {
    await mount.close();
  }
});

test('ADR-0074: a generate request gets the settled removals', async () => {
  const seeded = await seedSettledVerdicts();
  const { mount, entry, generateCalls } = seeded;
  try {
    const input = sessionContext(twoUnitMessages());
    await mount.requestOnly('generate', input);
    assert.equal(carriesResult(input.messages, 'call_1'), false, 'the first unit left');
    assert.equal(carriesResult(input.messages, 'call_2'), false, 'the second unit left');
    assert.equal(input.messages.filter(message =>
      messageText(message).startsWith('[not retained] ')).length, 2, 'one receipt per unit');
    assert.equal(generateCalls.length, 1,
      'the request-only path makes no model call of its own');
    assert.deepEqual(seeded.lines.of('request-only').at(-1)?.['origins'],
      { l1: 0, dedupe: 0, ask: 2 }, 'the row names the two judged rows that rode it');
    assert.equal(entry.askVerdicts.size, 2, 'applied verdicts stay stored for a rebuild');
  } finally {
    await mount.close();
  }
});

test('ISSUE-929: an idle that fires inside a request-only apply waits for the gate',
  async () => {
    const seeded = await seedSettledVerdicts();
    const { mount, entry, lines } = seeded;
    try {
      lines.records.length = 0;
      const input = sessionContext(twoUnitMessages());
      const engine = entry.engine;
      const original = engine.process.bind(engine);
      let idle: Promise<void> | null = null;
      engine.process = async (request, control) => {
        if (idle === null) {
          idle = mount.event({ type: 'session.idle', data: { sessionID: sessionId } },
            { idleAskOnEvent: false });
          await new Promise(resolve => { setImmediate(resolve); });
        }
        return original(request, control);
      };
      await mount.requestOnly('generate', input);
      assert.ok(idle !== null, 'the idle fired inside the apply');
      await idle;
      assert.equal(carriesResult(input.messages, 'call_1'), false,
        'the removal landed on the request the apply was for');
      assert.equal(carriesResult(input.messages, 'call_2'), false, 'both removals landed');
      const applied = lines.of('request-only').at(-1);
      assert.equal(applied?.['applied'], true, 'the staged pass was not dropped');
      const atRest = lines.records.findIndex(record => record.kind === 'at-rest');
      const requestOnly = lines.records.findIndex(record =>
        record.kind === 'request-only' && record['applied'] === true);
      assert.ok(atRest > requestOnly,
        'the idle observed only after the request-only apply settled');
    } finally {
      await mount.close();
    }
  });

test('ADR-0074: no request-only call moves the latch, meter, idle fact or ask state',
  async () => {
    const seeded = await seedSettledVerdicts();
    const { mount, entry } = seeded;
    try {
      const meterBefore = entry.meter.latest();
      const latchBefore = entry.pruneTrigger.snapshot();
      const idleBefore = entry.completedThroughTurnOrdinal;
      const passRoundBefore = entry.passRound;
      const askFiresBefore = entry.askFires;
      const stepAskFiredBefore = entry.stepAskFired;
      const deferredBefore = entry.deferredApply;
      const verdictsBefore = [...entry.askVerdicts.keys()].sort();
      const claimedBefore = [...entry.askedUnitIds].sort();
      const retriedBefore = [...entry.retriedUnitIds].sort();
      const refusedBefore = [...entry.refusedRetriedUnitIds].sort();
      const pendingBefore = entry.pendingEstimates.map(estimate => estimate?.revision ?? null);
      const seenBefore = [...entry.seenNodeIds].sort();
      const pendingSeenBefore = [...entry.pendingSeenNodeIds].sort();
      const generationsBefore = [entry.compactionGeneration, entry.askGeneration,
        entry.verdictGeneration];
      const lastMessagesBefore = entry.lastMessages;

      await mount.requestOnly('compaction', sessionContext(prefixMessages()));
      await mount.requestOnly('generate', sessionContext(twoUnitMessages()));

      assert.deepEqual(entry.meter.latest(), meterBefore, 'the meter did not move');
      assert.deepEqual(entry.pruneTrigger.snapshot(), latchBefore, 'the depth latch did not move');
      assert.equal(entry.completedThroughTurnOrdinal, idleBefore, 'the idle fact did not move');
      assert.equal(entry.passRound, passRoundBefore, 'the pass round did not advance');
      assert.equal(entry.askFires, askFiresBefore, 'no fire was recorded');
      assert.equal(entry.stepAskFired, stepAskFiredBefore, 'the step ask flag did not move');
      assert.equal(entry.deferredApply, deferredBefore, 'the deferred apply did not move');
      assert.deepEqual([...entry.askVerdicts.keys()].sort(), verdictsBefore);
      assert.deepEqual([...entry.askedUnitIds].sort(), claimedBefore);
      assert.deepEqual([...entry.retriedUnitIds].sort(), retriedBefore);
      assert.deepEqual([...entry.refusedRetriedUnitIds].sort(), refusedBefore);
      assert.deepEqual(entry.pendingEstimates.map(estimate => estimate?.revision ?? null),
        pendingBefore, 'no estimate was pushed');
      assert.deepEqual([...entry.seenNodeIds].sort(), seenBefore, 'no node became seen');
      assert.deepEqual([...entry.pendingSeenNodeIds].sort(), pendingSeenBefore,
        'no shipped set was recorded');
      assert.deepEqual([entry.compactionGeneration, entry.askGeneration,
        entry.verdictGeneration], generationsBefore, 'no generation moved');
      assert.equal(entry.lastMessages, lastMessagesBefore,
        'the idle path still holds the normal request array');
    } finally {
      await mount.close();
    }
  });

test('ISSUE-1430 / ADR-0141: a compaction point waits for the ask, then applies',
  async () => {
    const seeded = await seedSettledVerdicts();
    const { mount, entry, lines, generateCalls } = seeded;
    try {
      const verdictsBefore = [...entry.askVerdicts.keys()].sort();
      const claimsBefore = [...entry.askedUnitIds].sort();
      let settleAsk: () => void = () => {};
      entry.askInFlight = true;
      entry.askSettled = new Promise<void>((resolve) => { settleAsk = resolve; });
      entry.askWaitDeadlineAtMs = Date.now() + 60_000;
      const compaction = sessionContext(prefixMessages());
      let pointDone = false;
      const point = mount.requestOnly('compaction', compaction)
        .then(() => { pointDone = true; });
      await new Promise<void>((resolve) => { setTimeout(resolve, 25); });
      assert.equal(pointDone, false, 'the point waits for the ask instead of refusing it');
      assert.equal(carriesResult(compaction.messages, 'call_1'), true,
        'no lane started beside the ask');
      assert.equal(lines.of('request-only').some(line => line['reason'] === 'busy'), false,
        'no short busy row is written');
      entry.askInFlight = false;
      entry.askSettled = null;
      entry.askWaitDeadlineAtMs = null;
      settleAsk();
      await point;
      assert.equal(carriesResult(compaction.messages, 'call_1'), false,
        'the point applied the settled removal after the wait');
      assert.equal(lines.of('request-only').some(line => line['reason'] === 'ask-waited'), true,
        'the wait is named in the journal');
      assert.equal(lines.of('request-only').at(-1)?.['applied'], true,
        'the request-only row names the apply, not a refusal');
      const generate = sessionContext(twoUnitMessages());
      await mount.requestOnly('generate', generate);
      assert.equal(carriesResult(generate.messages, 'call_1'), false);
      assert.equal(carriesResult(generate.messages, 'call_2'), false);
      assert.deepEqual([...entry.askVerdicts.keys()].sort(), verdictsBefore,
        'the verdicts are not cleared under the ask');
      assert.deepEqual([...entry.askedUnitIds].sort(), claimsBefore,
        'the claims are not moved under the ask');
      assert.equal(generateCalls.length, 1, 'the request-only path asked nothing');
      assert.equal(entry.askInFlight, false, 'the flag is the test\'s own, not the apply\'s');
    } finally {
      entry.askInFlight = false;
      entry.askSettled = null;
      entry.askWaitDeadlineAtMs = null;
      await mount.close();
    }
  });

test('ISSUE-1430 / ADR-0141: the wait covers the apply the ask starts', async () => {
    const seeded = await seedSettledVerdicts();
    const { mount, entry, lines } = seeded;
    try {
      let settleAsk: () => void = () => {};
      let settleApply: () => void = () => {};
      entry.askInFlight = true;
      entry.askSettled = new Promise<void>((resolve) => { settleAsk = resolve; });
      entry.askWaitDeadlineAtMs = Date.now() + 60_000;
      const compaction = sessionContext(prefixMessages());
      let pointDone = false;
      const point = mount.requestOnly('compaction', compaction)
        .then(() => { pointDone = true; });
      await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
      entry.askInFlight = false;
      entry.askSettled = null;
      entry.askWaitDeadlineAtMs = null;
      entry.applyInFlight = true;
      entry.applySettled = new Promise<void>((resolve) => { settleApply = resolve; });
      settleAsk();
      await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
      assert.equal(pointDone, false, 'the point waits for the apply too');
      entry.applyInFlight = false;
      entry.applySettled = null;
      settleApply();
      await point;
      assert.equal(lines.of('request-only').at(-1)?.['applied'], true,
        'the point applied after the lane it waited for');
      assert.equal(lines.of('request-only').some(line => line['reason'] === 'busy'), false,
        'no busy row was written');
    } finally {
      entry.askInFlight = false;
      entry.applyInFlight = false;
      entry.askSettled = null;
      entry.applySettled = null;
      entry.askWaitDeadlineAtMs = null;
      await mount.close();
    }
  });

test('ISSUE-934: a cold compaction applies the settled removals its durable state holds',
  { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-oc-cold-settle-'));
  const root = join(dir, 'store');
  const open = (records: OpencodeJournalRecord[]) => createOpencodeMount({
    ...options(async () => ({ text: TWO_REMOVALS }), records),
    storage: { crematorStorageRoot: root },
  });
  try {
    const firstLines = journalLines();
    const first = open(firstLines.records);
    try {
      await first.transform(sessionId, twoUnitMessages());
      await first.event(stepUsage('msg_usage_1', 50));
      await first.transform(sessionId, twoUnitMessages());
      await first.event(stepUsage('msg_usage_2', 150));
      await first.idle(sessionId);
      const entry = first.sessions.get(sessionId);
      assert.ok(entry !== undefined, 'the first mount is open');
      assert.equal(entry.askVerdicts.size, 2, 'both verdicts are settled and durable');
      assert.equal(entry.deferredApply, true, 'the apply still owes the next request');
    } finally {
      await first.close();
    }

    const lines = journalLines();
    const second = open(lines.records);
    try {
      assert.equal(second.sessions.get(sessionId), undefined,
        'the restart has no entry before its first request');
      const input = sessionContext(prefixMessages());
      assert.equal(carriesResult(input.messages, 'call_1'), true,
        'the compaction request carries the unit');
      await second.requestOnly('compaction', input);
      assert.equal(carriesResult(input.messages, 'call_1'), false,
        `the cold compaction applies the settled removal: ${JSON.stringify(lines.records)}`);
      const applied = lines.of('request-only').at(-1);
      assert.ok(applied !== undefined, 'the cold compaction journals its apply');
      assert.equal(applied['applied'], true, 'the cold compaction applied a settled removal');
      assert.equal(applied['removals'], 1, 'the one unit the prefix carries left');
      assert.equal(lines.of('request-only').some(row => row['reason'] === 'no-session'), false,
        'the cold path opened the session instead of skipping it');
    } finally {
      await second.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

const FOREIGN_TIERED = Object.freeze({ ...DEFAULT_TIERED_COMPACTION,
  pruneThresholdTokens: 500, keepReasoningTurns: 2 });
const FOREIGN_FOLD_TEXT = '[cremator-folded v1]\n[user] an early read';

test('ISSUE-934: a cold compaction replay of a foreign install names the fork and grafts nothing',
  { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-oc-cold-foreign-'));
  const root = join(dir, 'store');
  const parent = 'ses_cold_foreign_parent';
  const child = 'ses_cold_foreign_child';
  const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), child);
  const raw = twoUnitMessages();
  const head = raw[0];
  const end = raw[2];
  assert.ok(head?.id !== undefined && end?.id !== undefined, 'the anchors carry ids');
  const startAnchor = { id: head.id, sha256: messageContentHash(head) };
  assert.equal(writeDurableInstall(target, { generation: 2, installedAtMs: 1,
    preInstallNodeIds: [], sessionId: parent }).ok, true,
  'the foreign install fact is durable');
  assert.equal(writeDurableTierState(target, { ...emptyTierState(), headAnchor: startAnchor,
    fold: { text: FOREIGN_FOLD_TEXT, startAnchor,
      endAnchor: { id: end.id, sha256: messageContentHash(end) }, shadowedCount: 3 },
  }).ok, true, 'the foreign fold is durable');
  const records: OpencodeJournalRecord[] = [];
  const mount = createOpencodeMount({
    ...options(async () => ({ text: '{}' }), records),
    storage: { crematorStorageRoot: root }, tieredCompaction: FOREIGN_TIERED,
  });
  try {
    assert.equal(mount.sessions.get(child), undefined,
      'the cold replay has no session entry before its request');
    const input = { ...sessionContext(raw), sessionID: child };
    await mount.requestOnly('compaction', input);
    const install = records.filter(record => record.kind === 'install').at(-1);
    assert.equal(install?.['state'], 'fork', 'the cold open identifies the fork');
    assert.equal(install?.['fork'], 'identified', 'the fork names its parent');
    assert.equal(install?.['parentSessionId'], parent);
    assert.equal(input.messages.some(message => typeof message.id === 'string'
      && message.id.startsWith(TIER_SYNTHETIC_ID_PREFIX)), false,
    'no foreign fold was grafted onto the child request');
    const state = readDurableTierState(target);
    assert.notEqual(state, null, 'the cold point wrote a local tier record');
    assert.notEqual(state?.fold, null, 'the cold point wrote its own fold');
    assert.notEqual(state?.fold?.text, FOREIGN_FOLD_TEXT, 'the foreign copy was cleared');
    assert.equal(readDurableInstall(target, () => {})?.sessionId, child,
      'the install row was written only after the durable write persisted');
    const row = records.filter(record => record.kind === 'request-only').at(-1);
    assert.equal(row, undefined, 'the compaction point answered before the ordinary lane');
    assert.notEqual((input as { result?: unknown }).result, undefined,
      'the point sets the host result');
  } finally { await mount.close(); cleanupDir(dir); }
});

test('ISSUE-1430 / ADR-0141: an expired wait is refused retryable and keeps the queue',
  async () => {
    const seeded = await seedSettledVerdicts();
    const { mount, entry, lines } = seeded;
    try {
      entry.askInFlight = true;
      entry.askSettled = new Promise<void>(() => {  });
      entry.askWaitDeadlineAtMs = Date.now() + 40;
      entry.pruneTrigger.restore({
        ...entry.pruneTrigger.snapshot(), t1Failed45: true, t2Queued: true,
      });
      const compaction = sessionContext(prefixMessages()) as
        OpencodeSessionContext & { result?: unknown };
      await mount.requestOnly('compaction', compaction);
      const row: Record<string, unknown> = lines.of('request-only').at(-1) ?? {};
      assert.equal(row['reason'], 'ask-wait-expired', 'the expired wait is named');
      assert.equal(row['retryable'], true, 'the refusal is retryable');
      assert.equal(row['active'], 'ask', 'it names the lane that held the point');
      assert.equal(typeof row['boundMs'], 'number', 'it names the bound it used');
      assert.equal(Number(row['boundMs']) <= 40, true, 'the bound is the ask deadline');
      assert.equal(row['applied'], false, 'nothing was applied');
      assert.equal(compaction.result, undefined, 'the host result is not set');
      assert.equal(entry.pruneTrigger.tierTwoQueued, true,
        'the queued fold stands for the next point');
      assert.equal(carriesResult(compaction.messages, 'call_1'), true,
        'no second lane ran');
    } finally {
      entry.askInFlight = false;
      entry.askSettled = null;
      entry.askWaitDeadlineAtMs = null;
      await mount.close();
    }
  });

test('ADR-0074: a host compaction makes the stored verdicts stale for this lane too',
  async () => {
    const seeded = await seedSettledVerdicts();
    const { mount, entry, lines } = seeded;
    try {
      await mount.event({ type: 'session.compaction.started',
        data: { sessionID: sessionId } });
      assert.equal(entry.compactionGeneration, 1, 'the compaction generation moved');
      const input = sessionContext(prefixMessages());
      await mount.requestOnly('compaction', input);
      assert.equal(carriesResult(input.messages, 'call_1'), true,
        'a verdict the host compaction made stale is not applied');
      assert.equal(entry.askVerdicts.size, 2,
        'the verdicts stay for the normal request to drop by name');
      assert.equal(lines.of('request-only').at(-1)?.['staleVerdicts'], true,
        'the journal names the stale verdicts');
    } finally {
      await mount.close();
    }
  });

test('ADR-0074: a second identical request is idempotent', async () => {
  const seeded = await seedSettledVerdicts();
  const { mount } = seeded;
  try {
    const first = sessionContext(prefixMessages());
    await mount.requestOnly('compaction', first);
    const firstReceipt = receiptOf(first.messages);
    assert.ok(firstReceipt !== undefined, 'the first request gets its receipt');
    const text = messageText(firstReceipt);

    const rebuilt = sessionContext(prefixMessages());
    await mount.requestOnly('compaction', rebuilt);
    const rebuiltReceipt = receiptOf(rebuilt.messages);
    assert.ok(rebuiltReceipt !== undefined, 'the rebuilt request gets its receipt');
    assert.equal(messageText(rebuiltReceipt), text,
      'the receipt line is the one the recall id already names');
    assert.equal(rebuilt.messages.filter(message =>
      messageText(message).startsWith('[not retained] ')).length, 1,
    'a rebuilt request carries one receipt, never a duplicate');

    const before = structuredClone(first.messages);
    await mount.requestOnly('compaction', first);
    assert.deepEqual(first.messages, before, 'a replayed request is byte-identical');
  } finally {
    await mount.close();
  }
});


function shiftedAskMessages(sharedPrompt?: OpencodeMessage): OpencodeMessage[] {
  const prompt = sharedPrompt ?? message('user', undefined, [text('What do both notes say?')]);
  return [
    userMessage('msg_u1', [text('Read both notes.')]),
    assistantMessage('msg_a1', [toolCall('call_1', 'read', { filePath: 'NOTES.md' })]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult(NOTE))]),
    assistantMessage('msg_a2', [toolCall('call_2', 'read', { filePath: 'OTHER.md' })]),
    toolMessage('msg_t2', [toolResult('call_2', 'read', textResult(OTHER))]),
    prompt,
    ...(sharedPrompt === undefined ? [] : [sharedPrompt]),
  ];
}

function unitIdIn(messages: readonly OpencodeMessage[], callId: string): string {
  const snapshot = deriveOpencodeSnapshot(messages, { sessionId }).snapshot;
  const unit = new UnitTracker({ sessionId, barBytes: OPENCODE_ASK_FLOOR_BYTES }).units(snapshot)
    .find(candidate => candidate.nodeId.endsWith(`:tool:${callId}`));
  assert.ok(unit !== undefined, `the ${callId} result is one unit`);
  return unit.id;
}

function forgetAll(unitId: string): { verdict: { unitId: string; action: 'forgetall';
  summary: string; answeredInRound: number } } {
  return { verdict: { unitId, action: 'forgetall', summary: 'an old read', answeredInRound: 1 } };
}

async function settledShiftedRequest(
  messages: readonly OpencodeMessage[], lines: ReturnType<typeof journalLines>,
): Promise<{ readonly mount: OpencodeMount;
  readonly entry: NonNullable<ReturnType<OpencodeMount['sessions']['get']>> }> {
  const mount = createOpencodeMount({
    storage: { databasePath: ':memory:' }, journal: record => lines.records.push(record),
  });
  await mount.transform(sessionId, messages);
  await mount.transform(sessionId, messages);
  const entry = mount.sessions.get(sessionId);
  assert.ok(entry !== undefined, 'the context hook built the session');
  for (const callId of ['call_1', 'call_2']) {
    const unitId = unitIdIn(messages, callId);
    entry.askVerdicts.set(unitId, forgetAll(unitId));
  }
  return { mount, entry };
}

test('ISSUE-638: a shifted id-less prompt keeps the settled removals applied', async () => {
  const lines = journalLines();
  const messages = shiftedAskMessages();
  const prompt = messages.at(-1);
  assert.equal(prompt?.id, undefined, 'the ask prompt carries no id');
  const { mount } = await settledShiftedRequest(messages, lines);
  try {
    const input = sessionContext(messages);
    await mount.requestOnly('generate', input);
    assert.equal(carriesResult(input.messages, 'call_1'), false,
      `the first unit left the ask body: ${JSON.stringify(lines.of('request-only').at(-1))}`);
    assert.equal(carriesResult(input.messages, 'call_2'), false,
      'the second unit left the ask body');
    const callsLeft = input.messages
      .flatMap(item => item.content)
      .filter(part => part.type === 'tool-call'
        && (part['id'] === 'call_1' || part['id'] === 'call_2'));
    assert.equal(callsLeft.length, 0, 'the removed calls left with their results');
    assert.equal(input.messages.includes(prompt as OpencodeMessage), true,
      'the id-less prompt is still the same retained message');
    const row = lines.of('request-only').at(-1);
    assert.equal(row?.['applied'], true, 'the settled removal landed');
    assert.equal(row?.['removals'], 2, 'both judged removals rode the document');
    assert.equal(row?.['refusal'], undefined, 'no refusal is named for an applied row');
  } finally {
    await mount.close();
  }
});

test('ISSUE-638: an id-less entry that is not exactly one retained message still refuses',
  async () => {
    const lines = journalLines();
    const shared = message('user', undefined, [text('What do both notes say?')]);
    const messages = shiftedAskMessages(shared);
    const { mount, entry } = await settledShiftedRequest(messages, lines);
    try {
      const input = sessionContext(messages);
      await mount.requestOnly('generate', input);
      assert.equal(carriesResult(input.messages, 'call_1'), true,
        'a refused apply drops nothing');
      const row = lines.of('request-only').at(-1);
      assert.equal(row?.['applied'], false, 'the refusal claims no removal');
      const refusal = row?.['refusal'] as { code?: string; detail?: string } | undefined;
      assert.equal(refusal?.code, 'node-missing', 'the journal names the plan refusal code');
      assert.match(refusal?.detail ?? '', /msg:pos:/u,
        'the journal detail names the positional node');
      const abandoned: LedgerEvent[] = [];
      for await (const { event } of entry.ledger.events(sessionId)) {
        if (event.kind === 'abandoned') abandoned.push(event);
      }
      assert.equal(abandoned.length, 1, 'the refused intent is abandoned once');
      const event = abandoned[0];
      assert.ok(event?.kind === 'abandoned', 'the event is the abandonment');
      assert.equal(event.code, 'node-missing', 'the ledger names the refusal code');
      assert.match(event.detail ?? '', /msg:pos:/u, 'the ledger detail names the node');
    } finally {
      await mount.close();
    }
  });


function identicalRereadConversation(): OpencodeMessage[] {
  const body = `# Notes\n\nGENERATE_L1_SENTINEL_7b3\n${'same-'.repeat(200)}\n`;
  return [
    userMessage('msg_u1', [text('Read it twice.')]),
    assistantMessage('msg_a1', [toolCall('call_1', 'read', { filePath: 'NOTES.md' })]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult(body))]),
    assistantMessage('msg_a2', [toolCall('call_2', 'read', { filePath: 'NOTES.md' })]),
    toolMessage('msg_t2', [toolResult('call_2', 'read', textResult(body))]),
    assistantMessage('msg_a3', [text('The same note.')]),
  ];
}

function twoRereadConversation(): OpencodeMessage[] {
  const a = `# A\n\nGENERATE_L1_A_2f1\n${'a-'.repeat(400)}\n`;
  const b = `# B\n\nGENERATE_L1_B_2f1\n${'b-'.repeat(400)}\n`;
  return [
    userMessage('msg_u1', [text('Read both twice.')]),
    assistantMessage('msg_a1', [toolCall('call_a1', 'read', { filePath: 'A.md' })]),
    toolMessage('msg_t1', [toolResult('call_a1', 'read', textResult(a))]),
    assistantMessage('msg_a2', [toolCall('call_a2', 'read', { filePath: 'A.md' })]),
    toolMessage('msg_t2', [toolResult('call_a2', 'read', textResult(a))]),
    assistantMessage('msg_a3', [toolCall('call_b1', 'read', { filePath: 'B.md' })]),
    toolMessage('msg_t3', [toolResult('call_b1', 'read', textResult(b))]),
    assistantMessage('msg_a4', [toolCall('call_b2', 'read', { filePath: 'B.md' })]),
    toolMessage('msg_t4', [toolResult('call_b2', 'read', textResult(b))]),
    assistantMessage('msg_a5', [text('Both read twice.')]),
  ];
}

function mountWithBankedPartial(
  nodeId: string, lines: ReturnType<typeof journalLines>,
): OpencodeMount {
  return createOpencodeMount({
    storage: { databasePath: ':memory:' }, journal: record => lines.records.push(record),
    createPort: options => createOpencodePort({
      ...options, appliedPlans: [...(options.appliedPlans ?? []), {
        intentId: 'intent-banked-partial', planSha256: 'a'.repeat(64), cutIndex: 0,
        survivors: [], receipts: [], recalls: [], forgotten: [nodeId], partial: [nodeId],
      }],
    }),
  });
}

test('ISSUE-638: a generate request applies a committed L1 proof removal', async () => {
  const lines = journalLines();
  const mount = createOpencodeMount({
    storage: { databasePath: ':memory:' }, journal: record => lines.records.push(record),
  });
  try {
    const messages = identicalRereadConversation();
    await mount.transform(sessionId, messages);
    assert.equal(lines.of('at-rest').at(-1)?.['status'], 'applied',
      'the main lane still commits the L1 removal');
    assert.equal(carriesResult(messages, 'call_1'), false,
      'the main lane removed the stale read');

    const input = sessionContext(identicalRereadConversation());
    await mount.requestOnly('generate', input);
    assert.equal(carriesResult(input.messages, 'call_1'), false,
      `the generate body lost the stale read: ${JSON.stringify(lines.of('request-only').at(-1))}`);
    assert.equal(carriesResult(input.messages, 'call_2'), true,
      'the witness read survives the generate apply');
    assert.equal(input.messages.filter(message =>
      messageText(message).startsWith('[not retained] ')).length, 1,
    'the proof-only document landed its one receipt');
    const row = lines.of('request-only').at(-1);
    assert.equal(row?.['applied'], true, 'the proof-only document applied');
    assert.equal(row?.['reason'], undefined, 'it is not nothing-applied');
    assert.deepEqual(row?.['origins'], { l1: 1, dedupe: 0, ask: 0 },
      'the row names the L1 lane that rode it');
  } finally {
    await mount.close();
  }
});

test('ISSUE-638: a compaction prefix still strips L1 and applies nothing', async () => {
  const lines = journalLines();
  const mount = createOpencodeMount({
    storage: { databasePath: ':memory:' }, journal: record => lines.records.push(record),
  });
  try {
    await mount.transform(sessionId, identicalRereadConversation());
    const input = sessionContext(identicalRereadConversation().slice(0, 5));
    await mount.requestOnly('compaction', input);
    assert.equal(carriesResult(input.messages, 'call_1'), true,
      'the compaction prefix keeps the stale read: its strip is unchanged');
    const row = lines.of('request-only').at(-1);
    assert.equal(row?.['applied'], false, 'the compaction lane applied nothing');
    assert.equal(row?.['reason'], 'nothing-applied', 'a proof-only compaction stays nothing-applied');
    assert.equal(row?.['origins'], undefined, 'no document was merged, so no origin counts');
  } finally {
    await mount.close();
  }
});

test('ISSUE-638: a banked partial removal still refuses with forget-banked-partial',
  async () => {
    const lines = journalLines();
    const nodeId = `oc:${sessionId}:tool:call_1`;
    const bankedPartial = {
      intentId: 'intent-banked-partial', planSha256: 'a'.repeat(64), cutIndex: 0,
      survivors: [], receipts: [], recalls: [], forgotten: [nodeId], partial: [nodeId],
    };
    const mount = createOpencodeMount({
      storage: { databasePath: ':memory:' }, journal: record => lines.records.push(record),
      createPort: options => createOpencodePort({
        ...options, appliedPlans: [...(options.appliedPlans ?? []), bankedPartial],
      }),
    });
    try {
      const messages = twoUnitMessages();
      await mount.transform(sessionId, messages);
      await mount.transform(sessionId, messages);
      const entry = mount.sessions.get(sessionId);
      assert.ok(entry !== undefined, 'the context hook built the session');
      const input = sessionContext(twoUnitMessages());
      await mount.requestOnly('generate', input);
      const skipped = lines.of('forget-banked-partial');
      assert.equal(skipped.length, 1, 'the banked partial row is named, not applied');
      assert.equal(skipped[0]?.['requestKind'], 'generate', 'the line names the generate lane');
      assert.equal(skipped[0]?.['nodeId'], nodeId, 'the line names the kept unit');
      assert.equal(carriesResult(input.messages, 'call_1'), true, 'the unit stays whole');
      assert.equal(lines.of('request-only').at(-1)?.['applied'], false,
        'the refusal claims no removal');
    } finally {
      await mount.close();
    }
  });

test('ISSUE-638: an L1 proof skips a unit whose last banked removal kept lines',
  async () => {
    const lines = journalLines();
    const nodeId = `oc:${sessionId}:tool:call_1`;
    const mount = mountWithBankedPartial(nodeId, lines);
    try {
      await mount.transform(sessionId, [userMessage('msg_u0', [text('Start.')])]);
      const input = sessionContext(identicalRereadConversation());
      await mount.requestOnly('generate', input);
      assert.equal(carriesResult(input.messages, 'call_1'), true,
        'the L1 proof did not take the partially kept unit whole');
      assert.equal(carriesResult(input.messages, 'call_2'), true, 'the witness stays');
      const skipped = lines.of('l1-banked-partial');
      assert.equal(skipped.length, 1, 'the proof skip is named');
      assert.equal(skipped[0]?.['nodeId'], nodeId, 'the line names the kept unit');
      assert.equal(skipped[0]?.['lane'], 'l1', 'the line names the proof lane');
      assert.equal(skipped[0]?.['requestKind'], 'generate', 'the line names the generate lane');
      const row = lines.of('request-only').at(-1);
      assert.equal(row?.['applied'], false, 'nothing was removed');
      assert.equal(row?.['reason'], 'nothing-applied', 'the proof-only document is empty');
      assert.equal(row?.['origins'], undefined, 'no origin counts a skipped proof');
    } finally {
      await mount.close();
    }
  });

test('ISSUE-638: another L1 proof in the same generate document still applies',
  async () => {
    const lines = journalLines();
    const bankedNode = `oc:${sessionId}:tool:call_a1`;
    const mount = mountWithBankedPartial(bankedNode, lines);
    try {
      await mount.transform(sessionId, [userMessage('msg_u0', [text('Start.')])]);
      const input = sessionContext(twoRereadConversation());
      await mount.requestOnly('generate', input);
      assert.equal(carriesResult(input.messages, 'call_a1'), true,
        'the banked pair stays whole');
      assert.equal(carriesResult(input.messages, 'call_b1'), false,
        'the other L1 proof still applied');
      assert.equal(carriesResult(input.messages, 'call_b2'), true, 'its witness stays');
      const skipped = lines.of('l1-banked-partial');
      assert.equal(skipped.length, 1, 'only the banked unit is skipped');
      assert.equal(skipped[0]?.['nodeId'], bankedNode, 'the skip names the kept unit');
      const row = lines.of('request-only').at(-1);
      assert.equal(row?.['applied'], true, 'the document applied');
      assert.deepEqual(row?.['origins'], { l1: 1, dedupe: 0, ask: 0 },
        'only the unprotected proof is counted');
      assert.equal(input.messages.filter(message =>
        messageText(message).startsWith('[not retained] ')).length, 1,
      'the applied proof landed its one receipt');
    } finally {
      await mount.close();
    }
  });

test('ISSUE-638: a later whole-unit banked row supersedes a partial one for a proof',
  async () => {
    const lines = journalLines();
    const nodeId = `oc:${sessionId}:tool:call_1`;
    const mount = createOpencodeMount({
      storage: { databasePath: ':memory:' }, journal: record => lines.records.push(record),
      createPort: options => createOpencodePort({
        ...options, appliedPlans: [...(options.appliedPlans ?? []), {
          intentId: 'intent-banked-partial', planSha256: 'a'.repeat(64), cutIndex: 0,
          survivors: [], receipts: [], recalls: [], forgotten: [nodeId], partial: [nodeId],
        }, {
          intentId: 'intent-banked-whole', planSha256: 'b'.repeat(64), cutIndex: 0,
          survivors: [], receipts: [], recalls: [], forgotten: [nodeId],
        }],
      }),
    });
    try {
      await mount.transform(sessionId, [userMessage('msg_u0', [text('Start.')])]);
      const input = sessionContext(identicalRereadConversation());
      await mount.requestOnly('generate', input);
      assert.equal(carriesResult(input.messages, 'call_1'), false,
        'the later whole-unit row lets the L1 proof take the unit');
      assert.equal(carriesResult(input.messages, 'call_2'), true, 'the witness stays');
      assert.equal(lines.of('l1-banked-partial').length, 0,
        'the superseded partial row does not block the proof');
      const row = lines.of('request-only').at(-1);
      assert.equal(row?.['applied'], true, 'the proof-only document applied');
      assert.deepEqual(row?.['origins'], { l1: 1, dedupe: 0, ask: 0 },
        'the row names the L1 lane that rode it');
      assert.equal(input.messages.filter(message =>
        messageText(message).startsWith('[not retained] ')).length, 1,
      'the applied proof landed its one receipt');
    } finally {
      await mount.close();
    }
  });


class EventStream {
  private readonly waiters: ((result: IteratorResult<OpencodeHostEvent>) => void)[] = [];
  private closed = false;
  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }
  [Symbol.asyncIterator](): AsyncIterator<OpencodeHostEvent> {
    return {
      next: () => this.closed
        ? Promise.resolve({ done: true as const, value: undefined })
        : new Promise(resolve => { this.waiters.push(resolve); }),
      return: async () => { this.close(); return { done: true as const, value: undefined }; },
    };
  }
}

interface FakeHost {
  readonly context: OpencodePluginContext;
  readonly journal: OpencodeJournalRecord[];
  readonly stream: EventStream;
  readonly registered: string[];
  readonly generateCalls: OpencodeGenerateInput[];
  runContext(messages: OpencodeMessage[]): Promise<void>;
  runIdle(): Promise<void>;
  runCompaction(input: OpencodeSessionContext & { result?: unknown }): Promise<void>;
  runGenerate(input: OpencodeSessionContext): Promise<void>;
}

function fakeHost(options: {
  readonly reply?: string;
  readonly refuse?: readonly ('compaction' | 'generate')[];
} = {}): FakeHost {
  const stream = new EventStream();
  const journal: OpencodeJournalRecord[] = [];
  const registered: string[] = [];
  const generateCalls: OpencodeGenerateInput[] = [];
  let contextHook: ((input: OpencodeSessionContext) => Promise<void> | void) | null = null;
  let idleHook: ((input: OpencodeIdleHookInput) => Promise<void> | void) | null = null;
  let compactionHook: ((input: OpencodeSessionContext) => Promise<void> | void) | null = null;
  let generateHook: ((input: OpencodeSessionContext) => Promise<void> | void) | null = null;
  const host: FakeHost = {
    journal, stream, registered, generateCalls,
    runContext: async (messages) => {
      assert.ok(contextHook !== null, 'the context hook registered');
      await contextHook({ sessionID: sessionId, messages, tools: {} });
    },
    runIdle: async () => {
      assert.ok(idleHook !== null, 'the idle hook registered');
      await idleHook({ sessionID: sessionId, background: [] });
    },
    runCompaction: async (input) => {
      assert.ok(compactionHook !== null, 'the compaction hook registered');
      await compactionHook(input);
    },
    runGenerate: async (input) => {
      assert.ok(generateHook !== null, 'the generate hook registered');
      await generateHook(input);
    },
    context: {
      options: {},
      session: {
        hook: async (name: 'context' | 'compaction' | 'generate' | 'experimental.idle',
          callback: ((input: OpencodeSessionContext) => Promise<void> | void)
            | ((input: OpencodeIdleHookInput) => Promise<void> | void)) => {
          registered.push(name);
          if (options.refuse?.includes(name as 'compaction' | 'generate') === true) {
            throw new Error(`${name} seam refused`);
          }
          if (name === 'context') {
            contextHook = callback as (input: OpencodeSessionContext) => Promise<void> | void;
          } else if (name === 'experimental.idle') {
            idleHook = callback as (input: OpencodeIdleHookInput) => Promise<void> | void;
          } else if (name === 'compaction') {
            compactionHook = callback as (input: OpencodeSessionContext) => Promise<void> | void;
          } else {
            generateHook = callback as (input: OpencodeSessionContext) => Promise<void> | void;
          }
          return {};
        },
        generate: async (input: OpencodeGenerateInput) => {
          generateCalls.push(input);
          return { text: options.reply ?? TWO_REMOVALS };
        },
      },
      tool: {
        transform: async () => ({}),
        hook: async () => ({}),
      },
      command: { transform: async (_callback: (editor: {
        add(definition: OpencodeCommandDefinition): void }) => Promise<void> | void) => ({}) },
      event: { subscribe: () => stream },
    },
  };
  return host;
}

test('ADR-0074: setup registers compaction and generate, and both apply settled removals',
  async () => {
    const host = fakeHost();
    const cleanup = await createOpencodePlugin({
      storage: { databasePath: ':memory:' },
      contextWindowTokens: 400_000, pruneThresholdTokens: 100,
      askGrammar: 'prune-two-option', askTimeoutMs: 0,
      askGenerate: async (input) => {
        host.generateCalls.push(input);
        return { text: TWO_REMOVALS };
      },
      journal: record => host.journal.push(record),
    }).setup(host.context);
    try {
      assert.deepEqual(host.registered,
        ['context', 'compaction', 'generate', 'experimental.idle'],
        'both request hooks register beside context');
      await host.runContext(twoUnitMessages());
      await host.runContext(twoUnitMessages());
      await host.runContext(twoUnitMessages());
      await host.runIdle();
      assert.equal(host.generateCalls.length, 1, 'the seed ask fired once');

      const compactionInput: OpencodeSessionContext & { result?: unknown } = {
        ...sessionContext(prefixMessages()),
      };
      await host.runCompaction(compactionInput);
      assert.equal(carriesResult(compactionInput.messages, 'call_1'), false,
        'the compaction request carries the settled removal');
      assert.ok(receiptOf(compactionInput.messages) !== undefined,
        'and its receipt');
      assert.equal(compactionInput['result'], undefined, 'the summary slot stays unset');
      assert.equal('result' in compactionInput, false,
        'the hook never writes the host\'s result key');

      const generateInput = sessionContext(twoUnitMessages());
      await host.runGenerate(generateInput);
      assert.equal(carriesResult(generateInput.messages, 'call_1'), false,
        'the generate request carries the settled removals');
      assert.equal(host.generateCalls.length, 1,
        'neither request-only hook made a model call');

      assert.deepEqual(host.registered,
        ['context', 'compaction', 'generate', 'experimental.idle'],
        'the request-only path registered no further session hook');
      const lines = host.journal.filter(record => record.kind === 'request-only');
      assert.equal(lines.filter(line => line['requestKind'] === 'compaction').length, 1);
      assert.equal(lines.filter(line => line['requestKind'] === 'generate').length, 1);
    } finally {
      await cleanup();
      host.stream.close();
    }
  });

test('ADR-0074: a host that refuses either registration still mounts', async () => {
  const host = fakeHost({ refuse: ['compaction', 'generate'] });
  const cleanup = await createOpencodePlugin({
    storage: { databasePath: ':memory:' }, journal: record => host.journal.push(record),
  }).setup(host.context);
  try {
    const refused = host.journal.filter(record => record.kind === 'request-only-error');
    assert.equal(refused.length, 2, 'both refusals are journalled');
    assert.deepEqual(refused.map(line => line['hook'] as string).sort(),
      ['compaction', 'generate']);
    assert.equal(refused.every(line => line['reason'] === 'register-failed'), true);
    await host.runContext([userMessage('msg_u1', [text('Hello.')])]);
    assert.equal(host.journal.some(record => record.kind === 'at-rest'), true,
      'the context hook still runs');
  } finally {
    await cleanup();
    host.stream.close();
  }
});

runSuite("packages/adapters/opencode/test/request-only.test.ts");
