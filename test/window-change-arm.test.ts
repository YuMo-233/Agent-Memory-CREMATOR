import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshLlmService, DshMountEvent, DshMountSession, RacoonsJournalRecord }
  from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { retainedPrefixArmApplies } from '../src/tiered-compaction.js';

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return session;
}

test('ISSUE-1395: a second apply with a changed window lowers the tier-3 arm', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-window-arm-'));
  const root = join(dir, 'racoons');
  const journal: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: 500_000,
    tieredCompaction: { keepReasoningTurns: 4, tierLineRatio: 0.8 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage({ root }, root),
    journal: (record) => { journal.push(record); },
  });
  try {
    const session = fakeSession('session-window-arm');
    const entry = await mount.sessionFor(session.id, session);
    entry.t3RetainedPrefixAboveHostPoint = true;
    entry.t3ArmWindowTokens = entry.windowTokens;
    assert.equal(entry.windowTokens, 500_000, 'the mount runs the 500,000 window');
    assert.equal(retainedPrefixArmApplies(entry), true,
      'the arm stands: the ladder is stood down for this window');

    const adopted = mount.adoptConfig(resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: 200_000,
      tieredCompaction: { keepReasoningTurns: 4, tierLineRatio: 0.8 },
    }));
    assert.equal(adopted.changed, true, 'the second apply is a change');
    assert.equal(adopted.window, 200_000, 'and it lands the new window');
    assert.equal(entry.windowTokens, 200_000, 'the entry runs the new window');
    assert.equal(entry.t3ArmWindowTokens, 500_000,
      'the stamp still names the window the arm was measured under');
    assert.equal(entry.t3RetainedPrefixAboveHostPoint, true,
      'the raw flag is not cleared; the stamp comparison is the exit');

    assert.equal(retainedPrefixArmApplies(entry), false,
      'the arm the old window armed does not stand the hijack down');
    assert.ok(journal.some((record) => record.kind === 'window-changed'
      && record['from'] === 500_000 && record['to'] === 200_000),
    'the second apply journals the window change by name');
    assert.equal(journal.filter((record) => record.kind === 'native-compaction').length, 0,
      'no native compaction row appears anywhere in the run');
  } finally {
    await mount.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('ISSUE-1401: a first resolution lowers the arm and leaves the latch alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-window-first-'));
  const root = join(dir, 'racoons');
  const journal: RacoonsJournalRecord[] = [];
  const config = resolvePluginConfig({
    crematorStorageRoot: root,
    contextWindowTokens: null,
    tieredCompaction: { keepReasoningTurns: 4, tierLineRatio: 0.8 },
  });
  const mount = createRacoonsMount({
    config,
    storage: resolveStorage({ root }, root),
    journal: (record) => { journal.push(record); },
    judgeRoute: { provider: 'provider-a', model: 'model-a' },
  });
  try {
    const session = fakeSession('session-first-resolution');
    const entry = await mount.sessionFor(session.id, session);
    assert.equal(entry.windowTokens, null, 'the session starts with no window');
    entry.t3RetainedPrefixAboveHostPoint = true;
    entry.t3ArmWindowTokens = null;
    assert.equal(retainedPrefixArmApplies(entry), true,
      'the arm stands while no window is in force');

    mount.modelWindows.set('provider-a\u0000model-a', 200_000);
    mount.applySessionPolicyNow(session.id);

    assert.equal(entry.windowTokens, 200_000, 'the first resolution lands the window');
    assert.equal(retainedPrefixArmApplies(entry), false,
      'the arm the null window armed does not stand the hijack down');
    assert.ok(journal.some((record) => record.kind === 'window-changed'
      && record['from'] === null && record['to'] === 200_000),
    'the first resolution journals the window change by name');
    assert.equal(entry.pruneTrigger.tierState.baselineReason, null,
      'the first resolution does not re-arm the latch');
    assert.equal(journal.filter((record) => record.kind === 'native-compaction').length, 0,
      'no native compaction row appears anywhere in the run');
  } finally {
    await mount.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
async function until(done: () => boolean, turns = 200): Promise<boolean> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (done()) return true;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  return done();
}

test('ISSUE-1395 face 2: a changed host answer for the pair in force reaches a running session',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'racoons-window-face2-'));
    const root = join(dir, 'racoons');
    const journal: RacoonsJournalRecord[] = [];
    let answer = 128_000;
    let calls = 0;
    const llm = {
      async resolveModelInfo() {
        calls += 1;
        return { context: { contextWindow: answer } };
      },
      async *stream() { throw new Error('no stream expected in a window test'); },
    } as unknown as DshLlmService;
    const config = resolvePluginConfig({
      crematorStorageRoot: root,
      contextWindowTokens: null,
      tieredCompaction: { keepReasoningTurns: 4, tierLineRatio: 0.8 },
    });
    const mount = createRacoonsMount({
      config,
      storage: resolveStorage({ root }, root),
      journal: (record) => { journal.push(record); },
      judgeRoute: { provider: 'provider-a', model: 'model-a' },
      llm,
    });
    try {
      const session = fakeSession('session-window-face2');
      const entry = await mount.sessionFor(session.id, session);
      assert.equal(await until(() => mount.modelWindows.get('provider-a\u0000model-a') === 128_000),
        true, 'the first host answer is stored');
      await mount.runStep(session, { turn: 1, step: 1 });
      assert.equal(await until(() => entry.windowTokens === 128_000), true,
        'the running session takes the first answer');
      entry.t3RetainedPrefixAboveHostPoint = true;
      entry.t3ArmWindowTokens = 128_000;
      assert.equal(retainedPrefixArmApplies(entry), true,
        'the arm stands for the window it was measured under');

      answer = 96_000;
      await mount.runStep(session, { turn: 2, step: 1 });
      assert.equal(await until(() => entry.windowTokens === 96_000), true,
        'the changed answer reaches the running session with no restart');
      assert.equal(calls >= 2, true, 'the pair in force is asked once per turn');
      assert.equal(entry.t3ArmWindowTokens, null,
        'the re-arm lowers the arm and its old stamp together');
      assert.equal(retainedPrefixArmApplies(entry), false,
        'the changed window lowers the arm through the shared re-arm path');
      assert.ok(journal.some((record) => record.kind === 'window-changed'
        && record['from'] === 128_000 && record['to'] === 96_000),
      'the re-arm is journaled by name');
    } finally {
      await mount.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
runSuite('test/window-change-arm.test.ts');

