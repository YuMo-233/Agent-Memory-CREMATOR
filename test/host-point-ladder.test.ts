import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { resolveSessionStorage } from '../src/plugin.js';
import { withTriggerScale, writePruneRound } from '../src/prune-round-store.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, ROUTE, fakeSession, oversizedBody, step, text }
  from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { dispatchOrdered, emitIssueUsage, follow, issueTieredLlm, orderedMount }
  from './support/ordered-mount.js';

async function issue1174Case(freshBilledRow: boolean): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-issue-1174-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-issue-1174', ROUTE);
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(resolveSessionStorage(root, session.id), 1, () => {}, session.id,
    withTriggerScale({
      lastFireUsage: 40_000, belowSinceFire: false, baselinePending: false,
      baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false,
      t2Queued: false, rebuildBaseline: true,
    }, 'host'));
  const hostReading = { value: 130_000 };
  let hostStarts = 0;
  const hostStartsAtJournalLine: number[] = [];
  const mount = orderedMount(root, journal, {
    llm: issueTieredLlm(),
    estimateMessage: ESTIMATE_MESSAGE,
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: {
        keepReasoningTurns: 4, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: hostReading.value }) };
      }
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      hostStartsAtJournalLine.push(hostStarts);
      if (record.kind === 't2-folded' || record.kind === 't3-summarized') {
        hostReading.value = 90_000;
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } => {
    if (hostReading.value < 134_464) return { kind: 'enter', messages: [] };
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
    for (let turn = 1; turn <= 12; turn += 1) {
      step(session, oversizedBody(15_000), `early-${String(turn)}`,
        `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    for (let turn = 13; turn <= 15; turn += 1) {
      step(session, oversizedBody(115_000), `big-${String(turn)}`,
        `big-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read big.txt' }] }],
    }, () => (async function* empty() {})());
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 15, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    emitIssueUsage(session, 130_000, 15, 2);
    step(session, oversizedBody(115_000), 'big-16', 'big-16.txt', 16);
    session.append('turn/end', { turn: 16 });
    hostReading.value = 130_000;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 1,
      signal: new AbortController().signal,
    }, hostCompaction);
    if (freshBilledRow) emitIssueUsage(session, 160_000, 16, 1);
    hostReading.value = 160_000;
    const boundaryStart = kinds(journal, 'prune-threshold').length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    const atBoundary = kinds(journal, 'prune-threshold').slice(boundaryStart);
    const boundary = atBoundary.at(-1);
    assert.ok(boundary !== undefined,
      `the 80% boundary journals its threshold row (journal: ${trace()})`);
    assert.equal(boundary['crossed'], true,
      `the 80% reading fires tier 1 at the host point; the stale 65% row decides nothing `
      + `(hostStarts=${String(hostStarts)}, journal=${trace()})`);
    assert.equal(boundary['t2Queued'], false,
      'the 80% reading arms no queue (ADR-0129 decision 3)');
    assert.equal(boundary['t2Armed'], undefined,
      'the row names no arm: ADR-0129 retired the at-line arm');
    assert.equal(boundary['hostPoint'], 134_464, 'the host point is the 80%/64KiB line');
    assert.equal(boundary['tierReason'], 't1',
      'the host point is behind, so the stop line does not stand the fire down');
    const hijack = kinds(journal, 'tier-hijack');
    assert.equal(hijack.length, 1, `one hijack runs (journal: ${trace()})`);
    assert.equal(hijack[0]?.['reading'], 160_000, 'the hijack prices the live 80% surface');
    assert.equal(hijack[0]?.['threshold'], 134_464, 'the hijack reads the host point');
    assert.equal(hijack[0]?.['source'], 'host', 'the host probe supplied the reading');
    assert.equal(hijack[0]?.['decision'], 'write-t2',
      `the counted folded chat is inside the band, so the fold is written `
      + `(journal: ${trace()})`);
    assert.ok((hijack[0]?.['postFoldTokens'] as number) > 90_001,
      'the fold\'s priced total is still over the 45% line');
    assert.ok((hijack[0]?.['wholeChatTokens'] as number) < 90_001,
      'the counted folded chat is what decides, and it is under the line');
    assert.equal(boundary['tier'], 't1',
      'the boundary decides tier 1; the hijack runs the forced pass and the fold');
    assert.equal(kinds(journal, 't2-folded').length, 1, 'the fold is written on the surface');
    assert.equal(kinds(journal, 't3-summarized').length, 0,
      'tier 3 is not paid: the count is inside the band (ADR-0129)');
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      'no host compaction row: the ladder landed before the base listener');
    assert.equal(journal.filter(record =>
      record['exception'] === 't3-retained-prefix-above-point').length, 0,
      'the T3 retained-prefix exception labels no row when the host never compacts');
    const foldStarts = session.log.filter(event => event.type === 'compaction/start');
    const foldRows = kinds(journal, 't2-folded');
    assert.equal(foldStarts.length, foldRows.length,
      'every compaction start is a fold bracket, not a host compaction');
    assert.ok(foldRows.every(row => foldStarts.some(event => event.seq === row['startSeq'])),
      'each start is named by the fold row it opened');
    for (const kind of ['tier-hijack', 't2-folded']) {
      const row = kinds(journal, kind)[0];
      assert.ok(row !== undefined);
      assert.equal(hostStartsAtJournalLine[journal.indexOf(row)], 0,
        `${kind} lands before any host compaction`);
    }
    assert.equal(kinds(journal, 'prune-threshold')[0]?.['deferred'], 'awaiting-host-reading',
      'the first boundary waits for the restored host-scale latch');
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('ISSUE-1174, ADR-0129 over ADR-0105: a one-step 65->80 jump runs the ladder at the point with no queue armed', async () => {
  await issue1174Case(false);
});

async function issue1174A2Case(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-issue-1174-a2-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-issue-1174-a2', ROUTE);
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(resolveSessionStorage(root, session.id), 1, () => {}, session.id,
    withTriggerScale({
      lastFireUsage: 40_000, belowSinceFire: false, baselinePending: false,
      baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false,
      t2Queued: false, rebuildBaseline: true,
    }, 'host'));
  const hostReading = { value: 90_000 };
  let hostStarts = 0;
  const hostStartsAtJournalLine: number[] = [];
  const baseEntryJournalLens: number[] = [];
  const mount = orderedMount(root, journal, {
    llm: issueTieredLlm(),
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: {
        keepReasoningTurns: 4, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: hostReading.value }) };
      }
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.5, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      hostStartsAtJournalLine.push(hostStarts);
      if (record.kind === 't2-folded' || record.kind === 't3-summarized') {
        hostReading.value = 90_000;
      }
      if (record.kind === 'tier-hijack' && record['decision'] === 't1-sufficient') {
        hostReading.value = 90_000;
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } => {
    baseEntryJournalLens.push(journal.length);
    if (hostReading.value < 100_000) return { kind: 'enter', messages: [] };
    hostStarts += 1;
    session.append('compaction/start', { cause: 'threshold' });
    session.append('user/message', {
      message: { id: `compact-a2-${String(hostStarts)}`, role: 'user',
        content: [text('host compact-checkpoint')], source: { kind: 'compact-checkpoint' } },
    }, { surfaceOp: 'append' });
    session.append('compaction/end', { cause: 'threshold' });
    return { kind: 'enter', messages: [] };
  };
  try {
    await mount.apply();
    follow(mount, session);
    for (let turn = 1; turn <= 10; turn += 1) {
      step(session, oversizedBody(15_000), `early-${String(turn)}`,
        `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    for (let turn = 11; turn <= 12; turn += 1) {
      step(session, oversizedBody(145_000), `big-${String(turn)}`,
        `big-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read big.txt' }] }],
    }, () => (async function* empty() {})());
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 12, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    emitIssueUsage(session, 90_000, 12, 2);
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 13, step: 1,
      signal: new AbortController().signal,
    }, hostCompaction);
    hostReading.value = 140_000;
    const boundaryStart = journal.length;
    const baseEntriesBefore = baseEntryJournalLens.length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 13, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    const stepRows = journal.slice(boundaryStart);
    assert.equal(baseEntryJournalLens.length, baseEntriesBefore + 1,
      `the host base is the step's one next() (journal: ${trace()})`);
    const baseEntryIndex = baseEntryJournalLens[baseEntriesBefore]! - boundaryStart;
    const beforeBase = stepRows.slice(0, baseEntryIndex);
    const boundary = beforeBase.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.ok(boundary !== undefined,
      `the host-resolved point boundary journals its threshold row (journal: ${trace()})`);
    assert.equal(boundary['estimatedTokens'], 140_000,
      `the boundary prices the live 140,000 surface, not the 90,000 billed row `
      + `(journal: ${trace()})`);
    assert.equal(boundary['hostPoint'], 100_000,
      `the point is the host's resolved 100,000, not the documented 134,464 `
      + `(hostPoint=${String(boundary['hostPoint'])}, journal: ${trace()})`);
    assert.equal(boundary['crossed'], true,
      `the 140,000 surface fires tier 1 at the host's 100,000 point `
      + `(crossed=${String(boundary['crossed'])}, hostPoint=${String(boundary['hostPoint'])}, `
      + `journal: ${trace()})`);
    assert.equal(boundary['tierReason'], 't1',
      `the host point is behind, so the stop line does not stand the fire down `
      + `(journal: ${trace()})`);
    assert.equal(boundary['t2Queued'], false,
      `the 140,000 reading arms no queue (ADR-0129 decision 3, journal: ${trace()})`);
    assert.equal(boundary['t2Armed'], undefined,
      'the row names no arm: ADR-0129 retired the at-line arm');
    const forcedPass = beforeBase.find(record => record.kind === 'tier-hijack-t1');
    assert.ok(forcedPass !== undefined,
      `the point runs the forced tier-1 pass before next() (journal: ${trace()})`);
    const boundaryIndex = stepRows.indexOf(boundary);
    const ladderRows = beforeBase.filter(record =>
      record.kind === 'tier-hijack' || record.kind === 'tier-hijack-t1');
    assert.ok(ladderRows.length >= 1,
      `at least one tier-ladder row runs before next() (journal: ${trace()})`);
    for (const row of ladderRows) {
      const at = stepRows.indexOf(row);
      assert.ok(at >= 0 && at < baseEntryIndex,
        `${row.kind} lands in the journal before the host base runs `
        + `(baseEntryIndex=${String(baseEntryIndex)}, journal: ${trace()})`);
      assert.equal(hostStartsAtJournalLine[boundaryStart + at], 0,
        `${row.kind} lands before any host compaction (journal: ${trace()})`);
    }
    assert.ok(boundaryIndex >= 0 && boundaryIndex < stepRows.indexOf(ladderRows[0]!),
      `the boundary row precedes the ladder (journal: ${trace()})`);
    const hijack = ladderRows.find(record => record.kind === 'tier-hijack');
    assert.ok(hijack !== undefined,
      `the ladder journals its tier-hijack decision before next() (journal: ${trace()})`);
    assert.equal(hijack['threshold'], 100_000,
      `the hijack reads the host's resolved 100,000 point `
      + `(threshold=${String(hijack['threshold'])}, journal: ${trace()})`);
    assert.equal(hijack['source'], 'host', 'the host probe supplied the hijack point');
    assert.equal(hijack['reading'], 140_000,
      `the hijack prices the live 140,000 surface (reading=${String(hijack['reading'])})`);
    assert.notEqual(hijack['decision'], 'none',
      `the hijack runs a ladder decision, not a stand-down `
      + `(decision=${String(hijack['decision'])}, journal: ${trace()})`);
    const foldStarts = session.log.filter(event => event.type === 'compaction/start');
    const foldRows = kinds(journal, 't2-folded');
    assert.equal(foldStarts.length, foldRows.length,
      'every compaction start is a fold bracket, not a host compaction');
    assert.ok(foldRows.every(row => foldStarts.some(event => event.seq === row['startSeq'])),
      'each start is named by the fold row it opened');
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      `no native compaction row was journaled (journal: ${trace()})`);
    assert.equal(journal.filter(record =>
      record['exception'] === 't3-retained-prefix-above-point').length, 0,
      `the T3 retained-prefix exception labels no row here (journal: ${trace()})`);
    assert.equal(beforeBase.some(record => record.kind === 'native-compaction'), false,
      `no native compaction row reaches the journal before next() (journal: ${trace()})`);
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('ISSUE-1174 A2: the host resolved point, not the documented point, owns the pre-step',
  async () => {
    await issue1174A2Case();
  });

async function issue1436LiveJumpCase(scoped = false): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-issue-1436-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-issue-1436', ROUTE);
  const agent = { session, ctx: {} };
  const point = scoped ? 100_000 : 134_464;
  const lowReading = scoped ? 90_000 : 128_028;
  const jumpReading = scoped ? 128_028 : 140_500;
  const scopedCompaction = { config: { thresholdRatio: 0.5, headroomTokens: 65_536 } };
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(resolveSessionStorage(root, session.id), 1, () => {}, session.id,
    withTriggerScale({
      lastFireUsage: 58_991, belowSinceFire: false, baselinePending: false,
      baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false,
      t2Queued: false, rebuildBaseline: true, baselineFromCompaction: true,
    }, 'host'));
  const hostReading = { value: lowReading };
  let hostStarts = 0;
  const mount = orderedMount(root, journal, {
    llm: issueTieredLlm(),
    estimateMessage: ESTIMATE_MESSAGE,
    config: {
      contextWindowTokens: 200_000,
      pruneThresholdTokens: 80_000,
      tieredCompaction: {
        keepReasoningTurns: 4, t2PostPassRatio: 0.45, tierLineRatio: 0.4,
      },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: hostReading.value }) };
      }
      if (name === 'agentPresets') {
        return { serviceFor: (live: unknown, service: string) =>
          scoped && service === 'compaction' && live === agent ? scopedCompaction : undefined };
      }
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      if (record.kind === 't2-folded' || record.kind === 't3-summarized') {
        hostReading.value = 90_000;
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } => {
    if (hostReading.value < point) return { kind: 'enter', messages: [] };
    hostStarts += 1;
    session.append('compaction/start', { cause: 'threshold' });
    session.append('user/message', {
      message: { id: `compact-1436-${String(hostStarts)}`, role: 'user',
        content: [text('host compact-checkpoint')], source: { kind: 'compact-checkpoint' } },
    }, { surfaceOp: 'append' });
    session.append('compaction/end', { cause: 'threshold' });
    return { kind: 'enter', messages: [] };
  };
  try {
    await mount.apply();
    follow(mount, session);
    for (let turn = 1; turn <= 12; turn += 1) {
      step(session, oversizedBody(15_000), `early-${String(turn)}`,
        `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    for (let turn = 13; turn <= 15; turn += 1) {
      step(session, oversizedBody(115_000), `big-${String(turn)}`,
        `big-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read big.txt' }] }],
    }, () => (async function* empty() {})());
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent, messages: [], turn: 15, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    emitIssueUsage(session, lowReading, 15, 2);
    hostReading.value = lowReading;
    const before = kinds(journal, 'prune-threshold').length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent, messages: [], turn: 16, step: 1,
      signal: new AbortController().signal,
    }, hostCompaction);
    const lowRow = kinds(journal, 'prune-threshold').slice(before).at(-1);
    assert.equal(lowRow?.['estimatedTokens'], lowReading,
      `the first boundary prices the ${String(lowReading)} row (journal: ${trace()})`);
    assert.equal(lowRow?.['tierReason'], 'stood-down',
      `${String(lowReading)} is under the growth point and the host point (journal: ${trace()})`);
    hostReading.value = jumpReading;
    const jumpStart = journal.length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent, messages: [], turn: 16, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    const stepRows = journal.slice(jumpStart);
    const boundary = stepRows.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.ok(boundary !== undefined,
      `the jump journals its threshold row (journal: ${trace()})`);
    assert.equal(boundary['estimatedTokens'], jumpReading,
      `the boundary prices the ${String(jumpReading)} surface (journal: ${trace()})`);
    assert.equal(boundary['crossed'], !scoped,
      `the ${String(jumpReading)} reading ${scoped ? 'reaches only' : 'fires'} the host point `
      + `(hostPoint=${String(boundary['hostPoint'])}, journal: ${trace()})`);
    assert.equal(boundary['tierReason'], scoped ? 'stood-down' : 't1',
      `the tier decision at the ${String(point)} host point (journal: ${trace()})`);
    assert.equal(boundary['hostPoint'], point,
      `the boundary sees the ${String(point)} host point (journal: ${trace()})`);
    const hijack = stepRows.filter(record => record.kind === 'tier-hijack').at(-1);
    assert.ok(hijack !== undefined,
      `the boundary runs the hijack (journal: ${trace()})`);
    assert.equal(hijack['threshold'], point,
      `the hijack reads the ${String(point)} host point (journal: ${trace()})`);
    assert.equal(hijack['source'], 'host',
      `the host probe supplied the hijack point (journal: ${trace()})`);
    assert.equal(hijack['decision'], 'write-t2',
      `the forced pass leaves the fold over its line, so the fold is written `
      + `(journal: ${trace()})`);
    assert.equal(hijack['reading'], jumpReading,
      `the hijack prices the ${String(jumpReading)} surface (journal: ${trace()})`);
    assert.equal(kinds(journal, 't2-folded').length, 1,
      `the fold is written (journal: ${trace()})`);
    assert.equal(hostStarts, 0,
      `the host never reaches its own compaction (journal: ${trace()})`);
    assert.equal(session.log.some(event => event.type === 'compaction/start'
      && (event.data as { cause?: string } | undefined)?.cause === 'threshold'), false,
      'no host compaction was emitted');
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      `no native compaction row was journaled (journal: ${trace()})`);
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('ISSUE-1436: a 128,028 -> 140,500 jump over the skip line takes the hijack turn',
  async () => {
    await issue1436LiveJumpCase();
  });

test('ISSUE-1461: auto-cremate starts the hijack when a step crosses the agent-preset host point',
  async () => {
    await issue1436LiveJumpCase(true);
  });

test('ISSUE-1470: a queued tier 2 runs before native compaction at the host point', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-issue-1470-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-issue-1470', ROUTE);
  writePruneRound(resolveSessionStorage(root, session.id), 1, () => {}, session.id,
    withTriggerScale({
      lastFireUsage: 95_000, belowSinceFire: false, baselinePending: false,
      baselineReason: 'post-t1', t1Count: 1, t2Count: 0, t1Failed45: true,
      t2Queued: true, rebuildBaseline: true,
    }, 'host'));
  const hostReading = { value: 130_000 };
  let hostStarts = 0;
  let nextAtJournalIndex = -1;
  const mount = orderedMount(root, journal, {
    llm: issueTieredLlm(),
    estimateMessage: ESTIMATE_MESSAGE,
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: {
        enabled: true, keepReasoningTurns: 4, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: hostReading.value }) };
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      if (record.kind === 't2-folded' || record.kind === 't3-summarized') {
        hostReading.value = 90_000;
      }
    },
  });
  const nativeCompaction = (): { kind: string; messages: never[] } => {
    nextAtJournalIndex = journal.length;
    if (hostReading.value < 134_464) return { kind: 'enter', messages: [] };
    hostStarts += 1;
    session.append('compaction/start', { cause: 'threshold' });
    session.append('user/message', {
      message: { id: `compact-1470-${String(hostStarts)}`, role: 'user',
        content: [text('host compact-checkpoint')], source: { kind: 'compact-checkpoint' } },
    }, { surfaceOp: 'append' });
    session.append('compaction/end', { cause: 'threshold' });
    return { kind: 'enter', messages: [] };
  };
  try {
    await mount.apply();
    follow(mount, session);
    for (let turn = 1; turn <= 12; turn += 1) {
      step(session, oversizedBody(turn > 9 ? 115_000 : 15_000), `queued-${String(turn)}`,
        `queued-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read queued.txt' }] }],
    }, () => (async function* empty() {})());
    emitIssueUsage(session, 130_000, 12, 2);
    hostReading.value = 160_000;
    const start = journal.length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 13, step: 1,
      signal: new AbortController().signal,
    }, nativeCompaction);
    const rows = journal.slice(start);
    const boundary = kinds(rows, 'prune-threshold').at(-1);
    assert.equal(boundary?.['t2Queued'], true, 'the queued tier reaches the boundary');
    const hijack = kinds(rows, 'tier-hijack').at(-1);
    const fold = kinds(rows, 't2-folded').at(-1);
    assert.ok(hijack !== undefined, 'the pre-step runs the host-point chain');
    assert.ok(fold !== undefined, 'the chain writes tier 2');
    assert.equal(hijack['reading'], 160_000, 'the reading crosses the host point');
    assert.equal(hijack['threshold'], 134_464, 'the host point matches the compaction service');
    assert.equal(hijack['decision'], 'write-t2');
    assert.ok(journal.indexOf(hijack) < nextAtJournalIndex,
      'the hijack runs before the host next listener');
    assert.ok(journal.indexOf(fold) < nextAtJournalIndex,
      'the fold lands before the host next listener');
    assert.equal(hostStarts, 0, 'native compaction does not start after the fold');
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      'no native compaction row is emitted');
    assert.equal(session.log.some(event => event.type === 'compaction/start'
      && (event.data as { cause?: string } | undefined)?.cause === 'threshold'), false,
    'the simulated host never starts native compaction');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

runSuite("test/host-point-ladder.test.ts");
