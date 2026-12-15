import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { resolveSessionStorage } from '../src/plugin.js';
import { withTriggerScale, writePruneRound } from '../src/prune-round-store.js';
import type { JournalLine } from './support/fake-session.js';
import { ROUTE, fakeSession, oversizedBody, step, text } from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { dispatchOrdered, emitIssueUsage, follow, issueOversizedTieredLlm, orderedMount }
  from './support/ordered-mount.js';

async function retainedArmExitCase(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-issue-1401-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const route = { provider: ROUTE.provider, model: ROUTE.model };
  const session = fakeSession('session-issue-1401', route);
  const target = resolveSessionStorage(root, session.id);
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(target, 1, () => {}, session.id, withTriggerScale({
    lastFireUsage: 40_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false,
    t2Queued: false, rebuildBaseline: true,
  }, 'host'));
  const hostReading = { value: 130_000 };
  let postAtSplice: number | null = null;
  const mount = orderedMount(root, journal, {
    llm: issueOversizedTieredLlm(600),
    judgeRoute: null,
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: { keepReasoningTurns: 4, tierLineRatio: 0.8 },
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
      if (record.kind === 't3-summarized') {
        const shadowed = Number(record['shadowedTokenCount']);
        const replacement = Number(record['replacementTokenCount']);
        postAtSplice = Math.max(0, hostReading.value - (shadowed - replacement));
        hostReading.value = postAtSplice;
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } =>
    ({ kind: 'enter', messages: [] });
  try {
    await mount.apply();
    follow(mount, session);
    session.append('user/message', {
      turn: 0, step: 0,
      message: { id: 'prior-summary-1', role: 'user',
        content: [text(oversizedBody(120_000))],
        source: { kind: 'cremator-summary', part: 1 } },
    }, { surfaceOp: 'append' });
    for (let turn = 1; turn <= 12; turn += 1) {
      step(session, oversizedBody(15_000), `early-${String(turn)}`,
        `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    for (let turn = 13; turn <= 15; turn += 1) {
      step(session, oversizedBody(560_000), `big-${String(turn)}`,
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
    step(session, oversizedBody(560_000), 'big-16', 'big-16.txt', 16);
    session.append('turn/end', { turn: 16 });
    hostReading.value = 130_000;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 1,
      signal: new AbortController().signal,
    }, hostCompaction);
    emitIssueUsage(session, 160_000, 16, 1);
    hostReading.value = 190_000;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    assert.equal(kinds(journal, 't3-summarized').length, 1,
      `the ladder splices one tier 3 in boundary A (journal: ${trace()})`);
    assert.ok(postAtSplice !== null && postAtSplice >= 160_001,
      `the splice leaves the surface over the tier-3 share (post=${String(postAtSplice)}, journal: ${trace()})`);
    const refusalStart = journal.length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 17, step: 1,
      signal: new AbortController().signal,
    }, hostCompaction);
    const refused = journal.slice(refusalStart).filter(record => record.kind === 'tier-hijack-off');
    assert.equal(refused.length, 1,
      `the due point is refused once (refused=${JSON.stringify(refused)}, journal: ${trace()})`);
    assert.equal(refused[0]?.['reason'], 't3-retained-prefix-above-host-point',
      `the arm is the reason the ladder stands down (refused=${JSON.stringify(refused)})`);
    assert.equal(journal.slice(refusalStart).filter(record => record.kind === 'tier-hijack').length, 0,
      'no ladder runs at a point the arm refuses');
    route.model = 'm2';
    step(session, oversizedBody(560_000), 'big-18', 'big-18.txt', 18);
    session.append('turn/end', { turn: 18 });
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: route.provider, model: 'm2',
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read big18.txt' }] }],
    }, () => (async function* empty() {})());
    const afterSwitch = journal.length;
    for (const stepNo of [1, 2]) {
      await dispatchOrdered(mount.events, 'agent/pre-step', {
        agent: { session }, messages: [], turn: 18, step: stepNo,
        signal: new AbortController().signal,
      }, hostCompaction);
    }
    const after = journal.slice(afterSwitch);
    const switched = after.filter(record => record.kind === 'model-switch');
    assert.equal(switched.length, 1,
      `the boundary names the route change (switched=${JSON.stringify(switched)}, journal: ${trace()})`);
    const switchTo = switched[0]?.['to'] as { model: string; window: number } | undefined;
    assert.equal(switchTo?.model, 'm2', 'the model-switch row names the new model');
    assert.equal(switchTo?.window, 200_000,
      'the window did not change, so only the switch can have lowered the arm');
    assert.equal(after.filter(record => record.kind === 'tier-hijack-off'
      && record['reason'] === 't3-retained-prefix-above-host-point').length, 0,
      `the model switch lowers the arm (after=${JSON.stringify(after.map(r => r.kind))})`);
    assert.ok(after.some(record => record.kind === 'tier-hijack'),
      `the next due point runs the ladder again (journal: ${trace()})`);
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      'no host compaction row anywhere in the run');
    const foldStarts = session.log.filter(event => event.type === 'compaction/start');
    const foldRows = kinds(journal, 't2-folded');
    assert.equal(foldStarts.length, foldRows.length,
      'every compaction start is a fold bracket, not a host compaction');
    assert.ok(foldRows.every(row => foldStarts.some(event => event.seq === row['startSeq'])),
      'each start is named by the fold row it opened');
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('ISSUE-1401 fix 1: a real splice arms the tier-3 arm, later points stand down, and a model switch lowers it',
  async () => {
    await retainedArmExitCase();
  });

runSuite("test/tier3-arm-exits.test.ts");

