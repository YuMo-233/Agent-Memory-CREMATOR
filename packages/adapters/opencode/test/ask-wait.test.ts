
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import type {
  OpencodeGenerateInput, OpencodeMessage, OpencodeSessionContext,
} from '../src/host.js';
import { createOpencodeMount } from '../src/plugin.js';
import type {
  OpencodeJournalRecord, OpencodeMount, OpencodeMountOptions,
} from '../src/plugin.js';
import {
  assistantMessage, minimalConversation, reasoning, sessionContext, sessionId, text, textResult,
  toolCall, toolMessage, toolResult, userMessage,
} from './fixtures.js';
import { estimateMessagesTokens } from '../src/tier-ladder.js';

const TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
  pruneThresholdTokens: 500,
  keepReasoningTurns: 2,
});
const WINDOW = 10_000;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-oc-ask-wait-'));
}
function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function tierTurn(index: number): OpencodeMessage[] {
  const body = `result-${String(index)}: ${'R'.repeat(1_800)}`;
  return [
    userMessage(`msg_u_${String(index)}`,
      [text(`Turn ${String(index)}: update src/file-${String(index)}.ts.`)]),
    assistantMessage(`msg_a_${String(index)}`, [
      reasoning(`Reasoning ${String(index)}: ${'T'.repeat(1_200)}`),
      toolCall(`call_w_${String(index)}`, 'write', { content: 'A'.repeat(1_200),
        filePath: `src/file-${String(index)}.ts` }),
    ]),
    toolMessage(`msg_tw_${String(index)}`, [
      toolResult(`call_w_${String(index)}`, 'write', textResult('ok'))]),
    assistantMessage(`msg_ar_${String(index)}`, [
      toolCall(`call_r_${String(index)}`, 'read',
        { filePath: `src/file-${String(index)}.ts` }),
    ]),
    toolMessage(`msg_tr_${String(index)}`, [
      toolResult(`call_r_${String(index)}`, 'read', textResult(body))]),
  ];
}
function tierConversation(): OpencodeMessage[] {
  const out: OpencodeMessage[] = [];
  for (let index = 1; index <= 6; index += 1) out.push(...tierTurn(index));
  return out;
}

function forgetAllAnswer(prompt: string): string {
  const indices = new Set([...prompt.matchAll(/^([1-9][0-9]*)\. /gmu)]
    .map(match => match[1] ?? ''));
  return [...indices]
    .sort((left, right) => Number(left) - Number(right))
    .map(index => JSON.stringify({ [index]: { forgetall: true, summary: 'probe removal' } }))
    .join('\n');
}

function refuseFirstRowAnswer(prompt: string): string {
  const index = prompt.match(/^([1-9][0-9]*)\. /mu)?.[1];
  assert.ok(index !== undefined, 'the table numbers its rows');
  return JSON.stringify({ [index]: { forgetall: true } });
}

function journalLines(): {
  readonly records: OpencodeJournalRecord[];
  of(kind: string): OpencodeJournalRecord[];
} {
  const records: OpencodeJournalRecord[] = [];
  return { records, of: kind => records.filter(record => record.kind === kind) };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function openTiered(root: string, lines: ReturnType<typeof journalLines>,
  askGenerate: NonNullable<OpencodeMountOptions['askGenerate']>,
  overrides: { readonly askTimeoutMs?: number; readonly nowMs?: () => number } = {},
): Promise<OpencodeMount> {
  return createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TIERED,
    contextWindowTokens: WINDOW,
    askGrammar: 'prune-two-option',
    askTimeoutMs: 0,
    askGenerate,
    ...overrides,
  });
}

function armQueuedTierTwo(mount: OpencodeMount, id: string): void {
  const entry = mount.sessions.get(id);
  assert.ok(entry !== undefined, 'the session is open');
  entry.pruneTrigger.restore({
    ...entry.pruneTrigger.snapshot(), t1Failed45: true, t2Queued: true,
  });
  entry.queueArmedThisStep = true;
  entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
}

test('ISSUE-1430: the point waits for our own ask, then writes the queued fold',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const raw = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const gate = deferred<{ text: string }>();
    const calls: OpencodeGenerateInput[] = [];
    const mount = await openTiered(root, lines, async (input) => {
      calls.push(input);
      if (calls.length === 1) return gate.promise;
      return { text: forgetAllAnswer(input.prompt) };
    });
    try {
      await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
      armQueuedTierTwo(mount, id);
      const manual = mount.cremate(id);
      await waitFor(() => mount.sessions.get(id)?.askInFlight === true,
        'the ask to leave');
      assert.equal(calls.length, 1, 'one ask is in flight');
      const compaction = sessionContext(structuredClone(raw) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      let pointDone = false;
      const point = mount.requestOnly('compaction', compaction)
        .then(() => { pointDone = true; });
      await sleep(25);
      assert.equal(pointDone, false, 'the point waits instead of refusing the fold');
      assert.equal(lines.of('request-only').some(row => row['reason'] === 'busy'), false,
        'no short busy row is written');
      assert.deepEqual(lines.of('tier-hijack'), [], 'the fold lane did not start beside the ask');
      gate.resolve({ text: forgetAllAnswer(calls[0]?.prompt ?? '') });
      await point;
      await manual;
      const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
      assert.equal(hijack['decision'], 'write-t2',
        'the queued fold is served after the ask');
      assert.equal(lines.of('t2-fold-skipped').length, 0, 'the fold was not refused');
      assert.equal(lines.of('request-only').some(row => row['reason'] === 'ask-waited'), true,
        'the journal names the wait');
      assert.equal(lines.of('request-only').some(row => row['reason'] === 'ask-wait-expired'),
        false, 'the wait did not expire');
      assert.notEqual(compaction.result, undefined, 'the point sets the host result');
      assert.match(String((compaction.result as { summary?: unknown }).summary ?? ''),
        /folded|checkpoint/u, 'the result is the fold text');
      const entry = mount.sessions.get(id);
      assert.notEqual(entry?.tiers.fold, undefined, 'the fold is recorded');
      assert.equal(entry?.pruneTrigger.tierTwoQueued, false, 'the queue is spent by the fold');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1430: no ask in flight takes the unchanged path',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const raw = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const mount = await openTiered(root, lines,
      async input => ({ text: forgetAllAnswer(input.prompt) }));
    try {
      await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
      armQueuedTierTwo(mount, id);
      const compaction = sessionContext(structuredClone(raw) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      await mount.requestOnly('compaction', compaction);
      const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
      assert.equal(hijack['decision'], 'write-t2', 'the queued fold is served at once');
      assert.notEqual(compaction.result, undefined, 'the point sets the host result');
      assert.equal(lines.of('request-only').length, 0, 'no refusal row is written');
      assert.equal(lines.of('ask').length, 0, 'no ask left in this run');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1446: a point at the first race\'s published deadline waits for the correction turn',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const raw = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const baseMs = 1_700_000_000_000;
    const askTimeoutMs = 4_000;
    let nowMs = baseMs;
    const first = deferred<{ text: string }>();
    const correction = deferred<{ text: string }>();
    const calls: OpencodeGenerateInput[] = [];
    const mount = await openTiered(root, lines, async (input) => {
      calls.push(input);
      if (calls.length === 1) return first.promise;
      if (calls.length === 2) return correction.promise;
      return { text: forgetAllAnswer(input.prompt) };
    }, { askTimeoutMs, nowMs: () => nowMs });
    try {
      await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
      armQueuedTierTwo(mount, id);
      const entry = mount.sessions.get(id);
      assert.ok(entry !== undefined, 'the session is open');
      const manual = mount.cremate(id);
      await waitFor(() => entry.askInFlight && calls.length === 1, 'the table ask to leave');
      const publishedDeadlineAtMs = entry.askWaitDeadlineAtMs;
      assert.ok(publishedDeadlineAtMs !== null, 'the ask publishes its deadline');
      assert.equal(publishedDeadlineAtMs, baseMs + askTimeoutMs,
        'the published end is the first race\'s own end');
      nowMs = baseMs + 3_000;
      first.resolve({ text: refuseFirstRowAnswer(calls[0]?.prompt ?? '') });
      await waitFor(() => calls.length === 2, 'the correction turn to leave');
      const firstAsk: Record<string, unknown> = lines.of('ask')[0] ?? {};
      assert.ok(Number(firstAsk['refused'] ?? 0) > 0, 'the first reply was refused');
      nowMs = publishedDeadlineAtMs + 1;
      const compaction = sessionContext(structuredClone(raw) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      let pointDone = false;
      const point = mount.requestOnly('compaction', compaction)
        .then(() => { pointDone = true; });
      await sleep(50);
      const zeroBoundExpiry = lines.of('request-only').filter(row =>
        row['reason'] === 'ask-wait-expired' && row['boundMs'] === 0);
      assert.deepEqual(zeroBoundExpiry, [],
        'a point at the first race\'s published end expired the live correction (boundMs 0)');
      assert.equal(pointDone, false, 'the point waits instead of refusing the fold');
      correction.resolve({ text: forgetAllAnswer(calls[1]?.prompt ?? '') });
      await point;
      await manual;
      const waited = lines.of('request-only').find(row => row['reason'] === 'ask-waited');
      assert.ok(waited !== undefined, 'the journal names the wait');
      assert.ok(Number(waited['boundMs'] ?? 0) > 0, 'the wait was told the lane had time left');
      assert.ok(Number(waited['boundMs'] ?? 0) <= 2 * askTimeoutMs,
        'the wait stays inside twice the configured deadline');
      assert.equal(lines.of('request-only').some(row => row['reason'] === 'ask-wait-expired'),
        false, 'the wait did not expire');
      const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
      assert.equal(hijack['decision'], 'write-t2', 'the queued fold is served after the ask');
      assert.notEqual(compaction.result, undefined, 'the point sets the host result');
      assert.notEqual(entry.tiers.fold, undefined, 'the fold is recorded');
      assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'the queue is spent by the fold');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1446: a point that waited inside the first race follows the lane to its republished end',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const raw = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const baseMs = 1_700_000_000_000;
    const askTimeoutMs = 1_000;
    const pointStartMs = baseMs + 400;
    const correctionStartMs = baseMs + 500;
    let nowMs = baseMs;
    const first = deferred<{ text: string }>();
    const correction = deferred<{ text: string }>();
    const calls: OpencodeGenerateInput[] = [];
    const mount = await openTiered(root, lines, async (input) => {
      calls.push(input);
      if (calls.length === 1) return first.promise;
      if (calls.length === 2) return correction.promise;
      return { text: forgetAllAnswer(input.prompt) };
    }, { askTimeoutMs, nowMs: () => nowMs });
    try {
      await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
      armQueuedTierTwo(mount, id);
      const entry = mount.sessions.get(id);
      assert.ok(entry !== undefined, 'the session is open');
      const manual = mount.cremate(id);
      await waitFor(() => entry.askInFlight && calls.length === 1, 'the table ask to leave');
      assert.equal(entry.askWaitDeadlineAtMs, baseMs + askTimeoutMs,
        'the ask publishes the end of its first race');
      nowMs = pointStartMs;
      const compaction = sessionContext(structuredClone(raw) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      let pointDone = false;
      const point = mount.requestOnly('compaction', compaction)
        .then(() => { pointDone = true; });
      await sleep(100);
      nowMs = correctionStartMs;
      first.resolve({ text: refuseFirstRowAnswer(calls[0]?.prompt ?? '') });
      await waitFor(() => calls.length === 2, 'the correction turn to leave');
      const republishedEndAtMs = entry.askWaitDeadlineAtMs;
      assert.equal(republishedEndAtMs, correctionStartMs + askTimeoutMs,
        'the correction republished the lane end');
      assert.ok((republishedEndAtMs ?? Number.POSITIVE_INFINITY) - baseMs <= 2 * askTimeoutMs,
        'the lane end stays inside twice the configured deadline');
      nowMs = baseMs + askTimeoutMs;
      await sleep(700);
      const expired = lines.of('request-only').filter(row => row['reason'] === 'ask-wait-expired');
      assert.deepEqual(expired, [], 'the point did not expire at the first race\'s end');
      assert.equal(pointDone, false, 'the point still waits for the correction');
      correction.resolve({ text: forgetAllAnswer(calls[1]?.prompt ?? '') });
      await point;
      await manual;
      const waited = lines.of('request-only').find(row => row['reason'] === 'ask-waited');
      assert.ok(waited !== undefined, 'the journal names the wait');
      assert.equal(Number(waited['boundMs'] ?? 0),
        correctionStartMs + askTimeoutMs - pointStartMs,
        'the wait moved its bound to the lane\'s real end');
      assert.ok(Number(waited['boundMs'] ?? 0) <= 2 * askTimeoutMs,
        'the wait stays inside twice the configured deadline');
      const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
      assert.equal(hijack['decision'], 'write-t2', 'the queued fold is served after the ask');
      assert.notEqual(compaction.result, undefined, 'the point sets the host result');
      assert.notEqual(entry.tiers.fold, undefined, 'the fold is recorded');
      assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'the queue is spent by the fold');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1354: auto-cremate off leaves the compaction point unchanged',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const raw = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const mount = createOpencodeMount({
      storage: { crematorStorageRoot: root },
      journal: record => lines.records.push(record),
      contextWindowTokens: WINDOW,
      askGrammar: 'prune-two-option',
      askTimeoutMs: 0,
      askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
    });
    try {
      await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
      const compaction = sessionContext(structuredClone(raw) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      await mount.requestOnly('compaction', compaction);
      assert.equal(compaction.result, undefined, 'the point does not fold');
      assert.deepEqual(lines.of('tier-hijack'), [], 'no tier hijack starts');
      assert.deepEqual(lines.of('tier-hijack-fallback'), [], 'no tier refusal is journaled');
      assert.equal(mount.sessions.get(id)?.tiers.fold ?? null, null, 'no fold is recorded');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1354: the point folds with no queued tier 2 and no ask',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const raw = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const mount = await openTiered(root, lines,
      async input => ({ text: forgetAllAnswer(input.prompt) }));
    try {
      await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
      const entry = mount.sessions.get(id);
      assert.ok(entry !== undefined, 'the session is open');
      assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'no tier 2 is queued');
      assert.equal(entry.askInFlight, false, 'no ask is in flight');
      assert.equal(lines.of('ask').length, 0, 'no ask was sent');
      const compaction = sessionContext(structuredClone(raw) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      await mount.requestOnly('compaction', compaction);
      const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
      assert.equal(hijack['decision'], 'write-t2', 'the point writes the fold');
      assert.notEqual(compaction.result, undefined, 'the point sets the host result');
      assert.equal(lines.of('tier-hijack-fallback').some(row => row['reason'] === 'no-step-ask'),
        false, 'no no-step-ask refusal is journaled');
      assert.equal(lines.of('t2-fold-skipped').length, 0, 'the fold is not skipped');
      assert.notEqual(entry.tiers.fold, null, 'the fold is recorded');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1354: a reading jump past both tier lines folds with no ask armed',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const small = minimalConversation();
    const big = tierConversation();
    const lines = journalLines();
    const id = sessionId;
    const mount = await openTiered(root, lines,
      async input => ({ text: forgetAllAnswer(input.prompt) }));
    try {
      await mount.transform(id, structuredClone(small) as OpencodeMessage[]);
      const entry = mount.sessions.get(id);
      assert.ok(entry !== undefined, 'the session is open');
      const tierLine = entry.pruneTrigger.tierLineTokens;
      const softLine = entry.pruneTrigger.t2SoftLine;
      assert.ok(tierLine !== null && softLine !== null, 'both tier lines are known');
      const seen = lines.of('prune-threshold').map(row => Number(row['estimatedTokens']));
      assert.ok(seen.length > 0
        && seen.every(reading => reading < Math.min(tierLine, softLine)),
        'the trigger has only seen readings below both tier lines');
      assert.ok(estimateMessagesTokens(big) > Math.max(tierLine, softLine),
        'the jump passes both tier lines');
      assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'no tier 2 is queued');
      assert.equal(entry.askInFlight, false, 'no ask is in flight');
      assert.equal(lines.of('ask').length, 0, 'no ask was sent');
      const compaction = sessionContext(structuredClone(big) as OpencodeMessage[]) as
        OpencodeSessionContext & { result?: unknown };
      await mount.requestOnly('compaction', compaction);
      const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
      assert.equal(hijack['decision'], 'write-t2', 'the jump is folded at the point');
      assert.notEqual(compaction.result, undefined, 'the point sets the host result');
      assert.equal(lines.of('tier-hijack-fallback').length, 0, 'the point does not refuse');
      assert.notEqual(entry.tiers.fold, null, 'the fold is recorded');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

test('ISSUE-1354: a point with no reading keeps its named refusal',
  { timeout: 20_000 }, async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const lines = journalLines();
    const mount = await openTiered(root, lines,
      async input => ({ text: forgetAllAnswer(input.prompt) }));
    try {
      const compaction = sessionContext([]) as
        OpencodeSessionContext & { result?: unknown };
      await mount.requestOnly('compaction', compaction);
      const refusal: Record<string, unknown> = lines.of('tier-hijack-fallback').at(-1) ?? {};
      assert.equal(refusal['reason'], 'no-reading', 'the refusal names the missing reading');
      assert.deepEqual(lines.of('tier-hijack'), [], 'the fold lane does not start');
      assert.equal(compaction.result, undefined, 'the host result is not set');
    } finally {
      await mount.close();
      cleanup(dir);
    }
  });

runSuite('packages/adapters/opencode/test/ask-wait.test.ts');
