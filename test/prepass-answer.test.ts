import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from '../src/plugin.js';
import { resolveSessionStorage } from '../src/plugin.js';
import { withTriggerScale, writePruneRound } from '../src/prune-round-store.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, ROUTE, fakeSession, oversizedBody, step, text }
  from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { dispatchOrdered, emitIssueUsage, follow, orderedMount } from './support/ordered-mount.js';

test('ISSUE-1189: a tier-1 pass under the host point must not erase the due pre-pass answer', async () => {
  await issue1189Case(false);
});

test('ISSUE-1189 control: a not-due pre-pass answer still lets the host compact, with no spurious T3',
  async () => {
    await issue1189Case(true);
  });

function issue1189Llm(): DshLlmService {
  return {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const messages = options.messages as readonly Readonly<Record<string, unknown>>[];
      const last = messages[messages.length - 1];
      const content = Array.isArray(last?.['content'])
        ? last['content'] as readonly Readonly<Record<string, unknown>>[] : [];
      const ask = content.map(block => typeof block['text'] === 'string' ? block['text'] : '').join('\n');
      const indices = [...ask.matchAll(/(?:^|\n)(\d+)\. \[/gu)].map(match => match[1]!);
      const forget = [...ask.matchAll(/(?:^|\n)(\d+)\. \[[^\]]*\] ?forget-me\.txt/gu)]
        .map(match => match[1]!);
      yield { type: 'text-delta', index: 0,
        text: `{${indices.map(index => forget.includes(index)
          ? `"${index}":{"forgetall":"early read"}`
          : `"${index}":{"keepall":true}`).join(',')}}` };
      yield { type: 'finish', reason: 'stop' };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 0 };
    },
  };
}

async function issue1189Case(control: boolean): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-issue-1189-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-issue-1189', ROUTE);
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(resolveSessionStorage(root, session.id), 1, () => {}, session.id,
    withTriggerScale({
      lastFireUsage: 60_000,
      belowSinceFire: false, baselinePending: false, baselineReason: null,
      t1Count: 1, t2Count: 0, t1Failed45: false, t2Queued: true, rebuildBaseline: false,
    }, 'local'));
  const probe = { value: control ? 130_000 : 134_500 };
  const applied = { removal: 0 };
  let boundaryOpen = false;
  let thresholdSeen = false;
  const hostOwn = { value: 134_500 };
  let hostStarts = 0;
  const hostStartsAtJournalLine: number[] = [];
  const mount = orderedMount(root, journal, {
    estimateMessage: ESTIMATE_MESSAGE, llm: issue1189Llm(),
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: {
        keepReasoningTurns: 4, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: probe.value - applied.removal }) };
      }
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      hostStartsAtJournalLine.push(hostStarts);
      if (boundaryOpen && record.kind === 'prune-threshold') thresholdSeen = true;
      if (boundaryOpen && record.kind === 'prune-apply'
        && thresholdSeen && Number(record['removals'] ?? 0) > 0) {
        applied.removal = 4_526;
      }
      if (record.kind === 't2-folded' || record.kind === 't3-summarized') {
        hostOwn.value = Math.max(0, hostOwn.value
          - (Number(record['shadowedTokenCount'] ?? 0) - Number(record['replacementTokenCount'] ?? 0)));
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } => {
    if (hostOwn.value < 134_464) return { kind: 'enter', messages: [] };
    hostStarts += 1;
    session.append('compaction/start', { cause: 'threshold' });
    session.append('user/message', {
      message: { id: `compact-${String(hostStarts)}`, role: 'user',
        content: [text('host compact-checkpoint')], source: { kind: 'compact-checkpoint' } },
    }, { surfaceOp: 'append' });
    session.append('compaction/end', { cause: 'threshold' });
    return { kind: 'enter', messages: [] };
  };
  try {
    await mount.apply();
    follow(mount, session);
    const distinctBody = (turn: number, path: string, bytes: number): string => {
      const head = `#turn${String(turn)}-read-${path}:`;
      return `${head}${oversizedBody(Math.max(0, bytes - head.length))}`;
    };
    step(session, distinctBody(1, 'forget-me.txt', 18_104), 'forget-me', 'forget-me.txt', 1);
    session.append('turn/end', { turn: 1 });
    for (let turn = 2; turn <= 13; turn += 1) {
      step(session, distinctBody(turn, `early-${String(turn)}.txt`, 35_000 + turn * 500),
        `early-${String(turn)}`, `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    step(session, distinctBody(14, 'mid-14.txt', 41_000), 'mid-14', 'mid-14.txt', 14);
    session.append('turn/end', { turn: 14 });
    step(session, distinctBody(15, 'tail-15.txt', 18_104), 'tail-15', 'tail-15.txt', 15);
    session.append('turn/end', { turn: 15 });
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read forget-me.txt' }] }],
    }, () => (async function* empty() {})());
    const boundaryStart = kinds(journal, 'prune-threshold').length;
    boundaryOpen = true;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    const atBoundary = kinds(journal, 'prune-threshold').slice(boundaryStart);
    const boundary = atBoundary.at(-1);
    assert.ok(boundary !== undefined, `the boundary journals its threshold row (journal: ${trace()})`);
    assert.equal(boundary['hostPoint'], 134_464,
      `the host point is the 80%/64KiB line (boundary: ${JSON.stringify(boundary)})`);
    if (control) {
      assert.equal(boundary['barReading'], 'local-estimate',
        'the not-due probe did not raise the boundary reading');
      assert.equal(boundary['crossed'], false, 'the boundary fires no tier-1 pass');
      assert.equal(boundary['tierReason'], 'no-growth',
        'the local reading is under baseline + bar, so it waits');
      assert.equal(kinds(journal, 'prune-apply').length, 0,
        `no tier-1 pass applies on a not-due pre-pass answer (journal: ${trace()})`);
      assert.equal(kinds(journal, 'tier-hijack-t1').length, 0,
        `no forced pass runs either (journal: ${trace()})`);
      assert.equal(kinds(journal, 'tier-hijack').length, 0,
        `no hijack runs on a not-due pre-pass answer (journal: ${trace()})`);
      assert.equal(kinds(journal, 't2-folded').length, 0,
        `no tier-2 row on a not-due pre-pass answer (journal: ${trace()})`);
      assert.equal(kinds(journal, 't3-summarized').length, 0,
        `no spurious tier-3 row (journal: ${trace()})`);
      assert.equal(hostStarts, 1, 'the host still compacts once');
      assert.equal(kinds(journal, 'native-compaction').length, 2,
        `the one host compaction is journaled as its start and end phases (journal: ${trace()})`);
      assert.equal(session.log.filter(event => event.type === 'compaction/start').length, 1,
        'one host compaction/start');
      return;
    }
    assert.equal(boundary['crossed'], false,
      `the host point fires no tier-1 pass (boundary: ${JSON.stringify(boundary)})`);
    assert.equal(boundary['tierReason'], 'no-growth',
      'the reading is under baseline + bar, so it waits whatever the point says');
    assert.equal(boundary['t2Queued'], true, 'the queue armed before the step still waits');
    const hijack = kinds(journal, 'tier-hijack');
    assert.equal(hijack.length, 1,
      `the gate runs the hijack on the armed queue (journal: ${trace()})`);
    assert.equal(hijack[0]?.['forcedT1'], true, 'the hijack runs the tier-1 pass itself');
    assert.equal('gateReading' in (hijack[0] ?? {}), false,
      'the armed queue entered the gate, so the row carries no pre-pass answer');
    const forcedPass = kinds(journal, 'tier-hijack-t1').at(-1);
    assert.ok(forcedPass !== undefined,
      `the forced tier-1 pass is journaled by name (journal: ${trace()})`);
    assert.equal(forcedPass['reason'], 'hijack-forced');
    assert.equal(forcedPass['postPassReading'], 129_974,
      'the forced pass prices the surface it left');
    const applied = kinds(journal, 'prune-apply').at(-1);
    assert.ok(applied !== undefined && Number(applied['removals'] ?? 0) === 1,
      `the forced tier-1 pass applied its removal (apply: ${JSON.stringify(kinds(journal, 'prune-apply'))}; journal: ${trace()})`);
    assert.equal(applied?.['removedBytes'], 18_104,
      'the removed unit is the 18,104-byte read, 4,526 tokens at the host scale');
    assert.equal(hijack[0]?.['threshold'], 134_464, 'the host point is the gate threshold');
    assert.equal(hijack[0]?.['window'], 200_000, 'the host window stands with the point');
    assert.equal(hijack[0]?.['reading'], 129_974,
      'the fold prices the post-pass surface, not the pre-pass one');
    assert.equal(hijack[0]?.['source'], 'host', 'the post-pass reading carries the host scale');
    assert.equal(hijack[0]?.['softLine'], 90_001, 'the 45% line is the post-pass measurement');
    assert.ok(hijack[0]?.['decision'] === 'write-t2' || hijack[0]?.['decision'] === 'run-t3',
      `the hijack reaches the fold or the summary (journal: ${trace()})`);
    const lane = [...kinds(journal, 't2-folded'), ...kinds(journal, 't3-summarized')];
    assert.equal(lane.length, 1,
      `exactly one ladder row lands before the host's own chance (journal: ${trace()})`);
    const ladderRow = lane[0]!;
    assert.equal(hostStartsAtJournalLine[journal.indexOf(ladderRow)], 0,
      `${ladderRow.kind} lands before any host compaction`);
    const foldStarts = session.log.filter(event => event.type === 'compaction/start');
    const foldRows = kinds(journal, 't2-folded');
    assert.equal(foldStarts.length, foldRows.length,
      'every compaction start is a fold bracket, not a host compaction');
    assert.ok(foldRows.every(row => foldStarts.some(event => event.seq === row['startSeq'])),
      'each start is named by the fold row it opened');
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      `no host compaction row: the ladder landed before the base listener (journal: ${trace()})`);
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

runSuite("test/prepass-answer.test.ts");

