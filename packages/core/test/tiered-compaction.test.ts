import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import {
  DEFAULT_TIERED_COMPACTION,
  PruneWindowTrigger,
  planEarlyCompactCut,
  renderFoldedContext,
  summaryInstruction,
  summaryPartOf,
  wrapSummary,
  type CutNode,
  type TieredCompactionConfig,
} from "../src/index.js";

const LADDER_TIERED_COMPACTION: TieredCompactionConfig = {
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
};


test("tiered trigger: a post-T1 reading over 45% queues tier 2, and the next crossing fires T1 again", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  assert.deepEqual(trigger.observeTier(99_999), { fired: false, tier: null, reason: "below-bar" });
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  assert.equal(trigger.tierState.t1Count, 1);

  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(180_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierState.t1Failed45, true);
  assert.equal(trigger.tierState.t2Queued, true);
  assert.equal(trigger.tierState.t2Count, 0, "no tier-2 pass ran at the miss");

  const crossing = new PruneWindowTrigger(400_000, 50_000, {
    ...LADDER_TIERED_COMPACTION,
    pruneThresholdTokens: 50_000,
  });
  crossing.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  assert.deepEqual(crossing.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  crossing.noteT1Completed();
  assert.deepEqual(crossing.observeTier(180_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(crossing.tierState.t2Queued, true);
  assert.deepEqual(crossing.observeTier(40_000), { fired: false, tier: null, reason: "below-bar" });
  assert.equal(crossing.tierState.t2Queued, true, "the excursion keeps the queue");
  assert.deepEqual(crossing.observeTier(230_000), { fired: true, tier: "t1", reason: "t1" },
    "the re-armed crossing fires tier 1, not tier 2");
  assert.equal(crossing.tierState.t2Queued, true, "the queue waits for the hijack point");
  assert.deepEqual(crossing.observeTier(230_001), { fired: false, tier: null, reason: "stood-down" },
    "the fire's own post-pass depth stands the next reading down");
  assert.equal(crossing.tierState.t2Count, 0);
});

test("tiered trigger: a tier-1 pass that lands at or below 45% clears the queue", () => {
  const trigger = new PruneWindowTrigger(400_000, 50_000, {
    ...LADDER_TIERED_COMPACTION,
    pruneThresholdTokens: 50_000,
  });
  trigger.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(180_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierState.t2Queued, true);
  assert.deepEqual(trigger.observeTier(40_000), { fired: false, tier: null, reason: "below-bar" });
  assert.equal(trigger.tierState.t2Queued, true, "the excursion keeps the queue");
  assert.deepEqual(trigger.observeTier(230_001), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(180_000), { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierState.t1Failed45, false);
  assert.equal(trigger.tierState.t2Queued, false,
    "the latest tier-1 pass decides the queue; 45% is not a miss");
});


test("tiered trigger: on a 128,000 window the configured 100,000 bar is not clamped to the 89,600 line", () => {
  const trigger = new PruneWindowTrigger(128_000, 100_000, LADDER_TIERED_COMPACTION);
  assert.equal(trigger.threshold, 100_000,
    "ADR-0112: the configured bar is the live threshold, not the 89,600 line");
  assert.deepEqual(trigger.observeTier(89_599),
    { fired: false, tier: null, reason: "below-bar" });
  assert.deepEqual(trigger.observeTier(89_600),
    { fired: false, tier: null, reason: "below-bar" },
    "the 89,600 line is under the bar: no fire route and no arm either");
  assert.equal(trigger.tierState.t1Count, 0);
  assert.equal(trigger.tierState.t2Queued, false);
});

test("tiered trigger: the queued command is read and consumed once; a landed fold sets its own baseline", () => {
  const trigger = new PruneWindowTrigger(400_000, 50_000, {
    ...LADDER_TIERED_COMPACTION,
    pruneThresholdTokens: 50_000,
  });
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(180_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierState.t2Queued, true);
  assert.equal(trigger.consumeT2Queue(), true, "the adapter takes the queued command");
  assert.equal(trigger.consumeT2Queue(), false, "the queue is spent once");
  assert.equal(trigger.tierState.t2Queued, false);

  trigger.noteT2FoldCompleted();
  assert.equal(trigger.tierState.t2Count, 1);
  assert.equal(trigger.tierState.t1Failed45, false);
  assert.deepEqual(trigger.observeTier(120_000), { fired: false, tier: null, reason: "baseline" },
    "the fold's measured result is the baseline");
  assert.deepEqual(trigger.observeTier(170_000), { fired: true, tier: "t1", reason: "t1" });

  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(180_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierState.t2Queued, true);
  trigger.noteT3HijackAttempted();
  assert.deepEqual(trigger.tierState, {
    t1Count: 0,
    t2Count: 0,
    t1Failed45: false,
    t2Queued: false,
    t3Pending: false,
    baselineReason: null,
  });
  assert.equal(trigger.consumeT2Queue(), false, "the abandoned fold also spent the queue");
});

test("tiered trigger: a summary the count bought in the hijack consumes the ladder and its own result is the baseline (ADR-0129 decision 5)", () => {
  const trigger = new PruneWindowTrigger(400_000, 50_000, {
    ...LADDER_TIERED_COMPACTION,
    pruneThresholdTokens: 50_000,
  });
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(180_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.consumeT2Queue(), true);

  trigger.noteT2FoldCompleted();
  assert.equal(trigger.tierState.t2Count, 1);
  trigger.noteT3HijackAttempted();
  assert.deepEqual(trigger.tierState, {
    t1Count: 0,
    t2Count: 0,
    t1Failed45: false,
    t2Queued: false,
    t3Pending: false,
    baselineReason: null,
  }, "nothing is owed to the next boundary");
  assert.equal(trigger.tierThreePending, false);

  assert.equal(trigger.noteTierSpliceCompleted(90_000), true,
    "the summary's result is stored as the baseline");
  const after = trigger.snapshot();
  assert.equal(after.baselinePending, false);
  assert.equal(after.lastFireUsage, 90_000);
  assert.equal(trigger.tierTwoQueued, false, "the fold already released the hold");
  assert.deepEqual(trigger.observeTier(140_000),
    { fired: true, tier: "t1", reason: "t1" });
});


test("snapshot/restore: a pass-armed hold and its baseline survive a restart (ADR-0129)", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(200_000), { fired: false, tier: null, reason: "baseline" });
  const snap = trigger.snapshot();
  assert.deepEqual(snap, {
    lastFireUsage: 200_000,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 0,
    t1Failed45: true,
    t2Queued: true,
    baselineOverPassLine: true,
  }, "the pass result over the line is the hold, and its reading is the baseline");

  const restored = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  restored.restore(snap);
  assert.equal(restored.tierTwoQueued, true, "the hold survives the restart");
  assert.equal(restored.consumeT2Queue(), true, "the host point can still take it");
});

test("ISSUE-1405: a live deferral names the baseline and keeps the holds", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  trigger.noteT2FoldCompleted();
  assert.deepEqual(trigger.observeTier(200_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, true, "the fold's measured result holds the queue");
  assert.equal(trigger.tierThreePending, true, "and it owes the summary over the line");
  assert.deepEqual(trigger.observeTier(150_000),
    { fired: false, tier: null, reason: "no-growth" });
  assert.equal(trigger.snapshot().lastFireUsage, 150_000, "the low is the baseline");
  const live = trigger.snapshot();

  trigger.deferBaseline();
  assert.deepEqual(trigger.snapshot(), { ...live, baselinePending: true },
    "the deferral names the baseline and leaves every stored fact alone");
  assert.equal(trigger.snapshot().baselineReason, null, "a deferral claims no pass");
  assert.equal(trigger.tierTwoQueued, true, "the live deferral keeps the held fold");
  assert.equal(trigger.tierThreePending, true, "and the summary it owes");
  assert.equal(trigger.tierState.t1Failed45, false, "and the spent T2-line miss");
  assert.deepEqual(trigger.observeTier(190_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, true, "the deferred step spends no hold");
  assert.equal(trigger.tierThreePending, true);

  const fired = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  assert.deepEqual(fired.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  assert.equal(fired.tierState.t1Count, 1);
  fired.deferBaseline();
  fired.notePassSkipped();
  assert.equal(fired.tierState.t1Count, 1,
    "the deferral ended the pending fire, so the skip gives nothing back");
});

test("ISSUE-1424: a carried baseline under the line keeps the hold until a measured result clears it", () => {
  const restored = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  restored.restore({
    lastFireUsage: 103_000,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 1,
    t1Failed45: true,
    t2Queued: true,
  });
  assert.equal(restored.tierTwoQueued, true,
    "the queue is the arming pass's result, not a line this process recomputes");
  assert.equal(restored.tierState.t1Failed45, true);
  assert.deepEqual(restored.observeTier(203_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: the carried verdict holds the growth point and names the hold");
  assert.equal(restored.consumeT2Queue(), true, "the host point can still take it");

  const released = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  released.restore({
    lastFireUsage: 103_000,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 1,
    t1Failed45: true,
    t2Queued: true,
  });
  released.notePassCompleted();
  assert.deepEqual(released.observeTier(100_000),
    { fired: false, tier: null, reason: "baseline" },
    "the pass's post-removal reading is a result under the line");
  assert.equal(released.tierTwoQueued, false, "a measured result under the line releases the hold");
  assert.deepEqual(released.observeTier(200_000),
    { fired: true, tier: "t1", reason: "t1" },
    "tier 1 fires one bar above the result the pass measured");

  const armed = new PruneWindowTrigger(400_000, 100_000, LADDER_TIERED_COMPACTION);
  armed.restore({
    lastFireUsage: 200_000, belowSinceFire: false, baselinePending: false,
    t1Count: 1, t2Count: 0, t1Failed45: false, t2Queued: true,
  });
  assert.equal(armed.tierTwoQueued, true, "a carried baseline over the line keeps the hold");
  assert.deepEqual(armed.observeTier(280_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: the row names the hold at the stop the reading met");
});

test("ISSUE-1424: a queued fold survives a restart whose policy draws the line under its baseline", () => {
  const policy = Object.freeze({
    enabled: true, t1Tokens: null, t2PostPassRatio: 0.2, tierLineRatio: null,
    stopAutoTriggerNearCompaction: true,
  });
  const running = new PruneWindowTrigger(200_000, 60_000, DEFAULT_TIERED_COMPACTION);
  running.applySessionPolicy(policy);
  running.noteT1Completed();
  assert.deepEqual(running.observeTier(50_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(running.t2SoftLine, 40_001, "the policy's line, not the config's 80,001");
  assert.equal(running.tierTwoQueued, true, "50,000 is over the line: the fold is queued");
  assert.deepEqual(running.observeTier(139_999),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the queued fold holds the automatic tier-1 fire");

  const again = new PruneWindowTrigger(200_000, 60_000, DEFAULT_TIERED_COMPACTION);
  again.restore(running.snapshot());
  again.applySessionPolicy(policy);
  assert.equal(again.t2SoftLine, 40_001);
  assert.equal(again.tierTwoQueued, true, "the queue is the arming pass's result");
  assert.deepEqual(again.observeTier(139_999),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the restored latch answers what the running one answered");
  assert.equal(again.consumeT2Queue(), true, "the host point can still write the fold");
});


function makeNode(
  seq: number,
  type: CutNode["type"],
  opts: Partial<Omit<CutNode, "seq" | "type">> = {},
): CutNode {
  return {
    seq,
    type,
    hasReasoning: opts.hasReasoning ?? false,
    contentBlocks: opts.contentBlocks ?? 1,
    advertisedCalls: opts.advertisedCalls ?? 0,
    ...(opts.isPriorSummary !== undefined ? { isPriorSummary: opts.isPriorSummary } : {}),
  };
}

test("planEarlyCompactCut: keeps latest 20 reasoning turns and skips leading system + prior summary", () => {
  const nodes: CutNode[] = [
    makeNode(0, "system/message"),
    makeNode(1, "user/message", { isPriorSummary: true }),
  ];
  let seq = 2;
  for (let i = 0; i < 25; i += 1) {
    nodes.push(makeNode(seq++, "user/message"));
    nodes.push(makeNode(seq++, "assistant/message", { hasReasoning: true }));
  }
  const result = planEarlyCompactCut({ nodes, keepReasoningTurns: 20 });
  assert.deepEqual(result, {
    ok: true,
    startIdx: 2,
    cutIdx: 13,
    cutBasis: "reasoning-turns",
    keptTurns: 20,
  });
});

test("t3-summary: a tag-only reply whose body is empty is empty (ISSUE-1077)", () => {
  assert.equal(wrapSummary(1, '<cremator-summary part="1"></cremator-summary>'), "");
  assert.equal(wrapSummary(1, '<cremator-summary part="1">   </cremator-summary>'), "");
  assert.equal(wrapSummary(1, '<cremator-summary>\n</cremator-summary>'), "");
  assert.equal(wrapSummary(2, '<cremator-summary part="2">\n\t\n</cremator-summary>'), "");
});
runSuite("packages/core/test/tiered-compaction.test.ts");

