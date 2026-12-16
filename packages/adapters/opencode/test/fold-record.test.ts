
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import type { OpencodeMessage, OpencodeSessionContext } from '../src/host.js';
import { createOpencodeMount } from '../src/plugin.js';
import type { OpencodeJournalRecord, OpencodeMount } from '../src/plugin.js';
import { readDurableTierState, writeDurableTierState } from '../src/mount-state.js';
import type { DurableTierState } from '../src/mount-state.js';
import { resolveStorage, sessionStorage } from '../src/storage.js';
import { emptyTierState, messageContentHash } from '../src/tier-state.js';
import {
  assistantMessage, minimalConversation, reasoning, text, textResult, toolCall, toolMessage,
  toolResult, userMessage,
} from './fixtures.js';

const PRESS_TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
  pruneThresholdTokens: 500,
  keepReasoningTurns: 2,
});

const IDLE_TIERED: TieredCompactionConfig = Object.freeze({
  ...PRESS_TIERED,
  pruneThresholdTokens: 200_000,
});

const FOLD_TEXT = '[cremator-folded v1] folded: the first four turns, sealed by ISSUE-1417.';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-oc-fold-record-'));
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
  rmSync(dir, { recursive: true, force: true });
}

function journalLines(): {
  records: OpencodeJournalRecord[];
  of(kind: string): OpencodeJournalRecord[];
} {
  const records: OpencodeJournalRecord[] = [];
  return { records, of: kind => records.filter(record => record.kind === kind) };
}

function textOf(message: OpencodeMessage | undefined): string {
  if (message === undefined) return '';
  return message.content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('');
}

function tierTurn(index: number): OpencodeMessage[] {
  const body = `result-${String(index)}: ${'R'.repeat(600)}`;
  return [
    userMessage(`msg_u_${String(index)}`,
      [text(`Turn ${String(index)}: update src/file-${String(index)}.ts.`)]),
    assistantMessage(`msg_a_${String(index)}`, [
      reasoning(`Reasoning ${String(index)}: ${'T'.repeat(600)}`),
      toolCall(`call_w_${String(index)}`, 'write', { content: 'A'.repeat(600),
        filePath: `src/file-${String(index)}.ts` }),
    ]),
    toolMessage(`msg_tw_${String(index)}`,
      [toolResult(`call_w_${String(index)}`, 'write', textResult('ok'))]),
    assistantMessage(`msg_ar_${String(index)}`,
      [toolCall(`call_r_${String(index)}`, 'read',
        { filePath: `src/file-${String(index)}.ts` })]),
    toolMessage(`msg_tr_${String(index)}`,
      [toolResult(`call_r_${String(index)}`, 'read', textResult(body))]),
  ];
}

function tierConversation(): OpencodeMessage[] {
  const out: OpencodeMessage[] = [];
  for (let index = 1; index <= 6; index += 1) out.push(...tierTurn(index));
  return out;
}

function keepAllAnswer(prompt: string): string {
  const rows = [...prompt.matchAll(/^([1-9][0-9]*)\. .*\[([0-9]+) lines?\]\s*$/gmu)];
  return rows.map(match => JSON.stringify({
    [match[1] ?? '0']: { keeplines: [[1, Number(match[2] ?? '0')]], forgotten: 'None' },
  })).join('\n');
}

function seededFold(raw: readonly OpencodeMessage[]): DurableTierState {
  const spanMessages = 20;
  const start = raw[0];
  const end = raw[spanMessages];
  assert.ok(start?.id !== undefined && end?.id !== undefined, 'the anchors carry ids');
  const startAnchor = { id: start.id, sha256: messageContentHash(start) };
  return {
    ...emptyTierState(),
    headAnchor: startAnchor,
    fold: {
      text: FOLD_TEXT,
      startAnchor,
      endAnchor: { id: end.id, sha256: messageContentHash(end) },
      shadowedCount: spanMessages,
    },
  };
}

async function pressAndHandOff(mount: OpencodeMount, id: string, raw: OpencodeMessage[]): Promise<void> {
  const entry = mount.sessions.get(id);
  assert.ok(entry !== undefined, 'the session is open');
  await mount.cremateT2(id);
  const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
    OpencodeSessionContext & { result?: unknown };
  await mount.requestOnly('compaction', input);
  const result = input.result as { summary?: unknown; metadata?: Record<string, unknown> } | undefined;
  assert.equal(typeof result?.summary, 'string', 'the fold is the hook\'s answer');
  assert.equal(result?.metadata?.['racoonsTier'], 'folded', 'and names itself to the host');
  assert.notEqual(entry.tiers.fold, null, 'the fold is recorded before the host answers');
}

test('ISSUE-1417: a failed compaction clears the fold record and the next request replays nothing',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_failed_fold';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: PRESS_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => ({ text: keepAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    await pressAndHandOff(mount, id, raw);
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    const foldText = entry.tiers.fold === null ? '' : entry.tiers.fold.text;
    const latch = entry.pruneTrigger.snapshot();
    await mount.event({ type: 'session.compaction.failed',
      data: { sessionID: id, inputID: 'msg_failed_compaction', reason: 'provider error' } });
    assert.equal(lines.of('compacted').some(record => record['phase'] === 'failed'), true,
      'the failed compaction reached the handler');
    assert.equal(entry.tiers.fold, null, 'the fold the failed compaction carried is gone');
    assert.deepEqual(entry.tiers.trigger, entry.pruneTrigger.snapshot(),
      'the reset keeps the freshly snapshotted trigger');
    assert.deepEqual(entry.pruneTrigger.snapshot(), latch,
      'a failed compaction re-arms nothing');
    const cleared = lines.of('t2-fold-record-cleared');
    assert.equal(cleared.length, 1, 'one line names the drop');
    assert.equal(cleared[0]?.['reason'], 'compaction-failed', 'and the reason it happened');
    assert.equal(
      readDurableTierState(sessionStorage(resolveStorage({ crematorStorageRoot: root }), id))?.fold,
      null, 'the durable record holds no fold either');
    const next = structuredClone(raw) as OpencodeMessage[];
    await mount.transform(id, next);
    assert.equal(next.length, raw.length, 'the next request ships the raw array');
    assert.equal(next.some(message => textOf(message).includes(foldText.slice(0, 24))), false,
      'no outgoing message carries the fold text');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1417: an ended compaction keeps the clear it already had and adds no line',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_ended_fold';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: PRESS_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => ({ text: keepAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    await pressAndHandOff(mount, id, raw);
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    await mount.event({ type: 'session.compaction.ended', data: { sessionID: id } });
    assert.equal(entry.tiers.fold, null, 'the ended reset clears the fold');
    const compacted = lines.of('compacted');
    assert.equal(compacted.length, 1, 'one compaction line, as before');
    assert.equal(compacted[0]?.['phase'], 'ended', 'and it names the ended phase');
    assert.equal(compacted[0]?.['rearmed'], true, 'the latch re-arms on a native compaction');
    assert.deepEqual(entry.tiers.trigger, entry.pruneTrigger.snapshot(),
      'the re-armed trigger rides the same reset');
    assert.equal(lines.of('t2-fold-record-cleared').length, 0,
      'the failed-only path writes nothing here');
    const rearmed = entry.pruneTrigger.snapshot();
    await mount.event({ type: 'session.compaction.failed',
      data: { sessionID: id, inputID: 'msg_later_failed', reason: 'provider error' } });
    assert.equal(lines.of('t2-fold-record-cleared').length, 0, 'no fold is owed, no line');
    assert.deepEqual(entry.pruneTrigger.snapshot(), rearmed, 'and the latch stands still');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

async function openOverSeededFold(id: string, root: string, rows: Record<string, unknown>[]): Promise<{
  messages: number; generation: number; fold: string | null; durableFold: string | null;
}> {
  const raw = tierConversation();
  const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
  const written = writeDurableTierState(target, seededFold(raw));
  assert.equal(written.ok, true, 'the seeded fold is durable');
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    tieredCompaction: IDLE_TIERED,
    contextWindowTokens: 200_000,
    askGenerate: async input => ({ text: keepAllAnswer(input.prompt) }),
    sessionContext: async () => rows,
  });
  try {
    const messages = structuredClone(raw) as OpencodeMessage[];
    await mount.transform(id, messages);
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    return {
      messages: messages.length,
      generation: entry.hostCompactionGeneration,
      fold: entry.tiers.fold === null ? null : entry.tiers.fold.text,
      durableFold: readDurableTierState(target)?.fold?.text ?? null,
    };
  } finally {
    await mount.close();
  }
}

test('ISSUE-1417: our own completed compaction row is not a host compaction at open', async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const replayed = raw.length - 20 + 1;
  try {
    const own = await openOverSeededFold('ses_own_row', root, [{
      type: 'compaction', id: 'msg_own_fold_row', status: 'completed',
      metadata: { keepID: 'msg_a_5', racoonsTier: 'folded' },
    }]);
    assert.equal(own.generation, 0, 'our own T2 row is not a host compaction');
    assert.equal(own.fold, FOLD_TEXT, 'so the fold it carried is restored');
    assert.equal(own.durableFold, FOLD_TEXT, 'and the durable record still holds it');
    assert.equal(own.messages, replayed, 'the open replays the fold onto the raw array');
    const host = await openOverSeededFold('ses_host_row', root, [{
      type: 'compaction', id: 'msg_host_row', status: 'completed', reason: 'auto', summary: '',
    }]);
    assert.equal(host.generation, 1, 'a plain completed row is a host compaction');
    assert.equal(host.fold, null, 'so the stale fold is dropped');
    assert.equal(host.durableFold, null, 'durably too');
    assert.equal(host.messages, raw.length, 'and the raw array ships');
  } finally {
    cleanup(dir);
  }
});

test('ISSUE-1354: a model switch cold boundary with an over-line chat still folds',
  { timeout: 20_000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_1354_cold_model_switch';
  const MODEL_A = { providerID: 'mock', id: 'model-1354-a' };
  const MODEL_B = { providerID: 'mock', id: 'model-1354-b' };
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: PRESS_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => ({ text: keepAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(minimalConversation()) as OpencodeMessage[],
      { model: MODEL_A });
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'nothing is queued before the switch');
    assert.equal(lines.of('ask').length, 0, 'no ask is sent before the switch');

    await mount.transform(id, structuredClone(raw) as OpencodeMessage[], { model: MODEL_B });
    const switchLine = lines.of('model-change').at(-1);
    assert.equal((switchLine?.['to'] as { model?: string } | undefined)?.model, MODEL_B.id,
      'the transform is a real model switch');
    const reading = lines.of('prune-threshold').at(-1);
    assert.equal(reading?.['tierReason'], 'baseline',
      'the switched-model reading takes the cold baseline');
    assert.equal(reading?.['rebuildBaseline'], true, 'the cold boundary rebuilds the baseline');
    assert.equal(reading?.['crossed'], false, 'the cold reading arms nothing');
    const tierLine = entry.pruneTrigger.tierLineTokens;
    const softLine = entry.pruneTrigger.t2SoftLine;
    assert.ok(tierLine !== null && softLine !== null, 'both tier lines are known');
    assert.ok(Number(reading?.['estimatedTokens']) > Math.max(tierLine, softLine),
      'the cold baseline reading is over both tier lines');
    assert.equal(entry.pruneTrigger.snapshot()['lastFireUsage'], reading?.['estimatedTokens'],
      'that over-line reading is the cold baseline');
    assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'the cold boundary left no tier 2 queued');
    assert.equal(entry.askInFlight, false, 'no ask is in flight');
    assert.equal(lines.of('ask').length, 0, 'no ask was sent');
    assert.notEqual(entry.tiers.manualT2, true, 'no manual tier 2 is in force');

    const compaction = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await mount.requestOnly('compaction', compaction);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2', 'the cold point writes the fold');
    assert.notEqual(compaction.result, undefined, 'the point sets the host result');
    assert.equal(lines.of('tier-hijack-fallback').length, 0, 'the cold point does not refuse');
    assert.notEqual(entry.tiers.fold, null, 'the fold is recorded');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

runSuite('packages/adapters/opencode/test/fold-record.test.ts');
