
import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import { validateConfig } from "../src/config.js";
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger, effectiveTierLineOf, postPassStopThresholdOf, skipThresholdOf } from "../src/prune/window-trigger.js";
import type { TierDecision } from "../src/prune/window-trigger.js";

const HISTORIC_TIERED = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
});

// @ts-expect-error ISSUE-996: 't2-post-pass-high' is a retired next-crossing reason
const retiredT2PostPassHigh: TierDecision["reason"] = "t2-post-pass-high";
// @ts-expect-error ISSUE-996: 't2-tier-line' is a retired next-crossing reason
const retiredT2TierLine: TierDecision["reason"] = "t2-tier-line";
// @ts-expect-error ISSUE-996: 't3-post-pass-high' is a retired next-crossing reason
const retiredT3PostPassHigh: TierDecision["reason"] = "t3-post-pass-high";
// @ts-expect-error ISSUE-996: 't3-tier-line' is a retired next-crossing reason
const retiredT3TierLine: TierDecision["reason"] = "t3-tier-line";
void retiredT2PostPassHigh;
void retiredT2TierLine;
void retiredT3PostPassHigh;
void retiredT3TierLine;


const NOT_A_READING = [NaN, Infinity, -Infinity, 0, -1] as const;

test("a non-finite, zero or negative reading is refused and stores no baseline (ISSUE-909)", () => {
  const trigger = new PruneWindowTrigger(null, 60_000);
  for (const reading of NOT_A_READING) {
    assert.deepEqual(trigger.observeTier(reading),
      { fired: false, tier: null, reason: "invalid-reading" },
      `reading: ${String(reading)} — refused by name`);
    assert.equal(trigger.snapshot().lastFireUsage, null,
      `reading: ${String(reading)} — no baseline is stored`);
  }
  assert.deepEqual(trigger.observeTier(60_000), { fired: true, tier: "t1", reason: "t1" },
    "the first real reading still arms from nothing");
});

test("a cold boundary makes the next reading the baseline, not a fire", () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  trigger.notePassCompleted();
  assert.equal(trigger.observe(100_000), false, "the pass baseline is 100k");
  trigger.noteColdBoundary();
  assert.equal(trigger.observe(120_000), false,
    "the first reading after the switch is the new baseline");
  assert.equal(trigger.observe(160_000), false,
    "one bar above the old baseline is not one bar above the new one");
  assert.equal(trigger.observe(180_000), true,
    "one bar of growth above the switch baseline fires");
});

test("no pass fires when the reading the last pass left is over 55% of the window", () => {
  const trigger = new PruneWindowTrigger(400_000, 20_000);
  assert.equal(trigger.postPassStopThreshold, 220_001, "the line is the first whole token over 55%");
  assert.equal(new PruneWindowTrigger(200_000, 20_000).postPassStopThreshold, 110_001,
    "110,001 on a 200,000 window");
  assert.equal(trigger.observe(250_000), true, "the pass before fires");
  trigger.notePassCompleted();
  assert.equal(trigger.observe(224_000), false, "the post-pass reading is the baseline");
  assert.equal(trigger.observe(244_000), false,
    "one bar above what the pass left does not fire: 224,000 is over 55% of the window");
  assert.equal(trigger.observe(279_999), false, "no growth under the stop line fires either");
  const tiered = new PruneWindowTrigger(1_000_000, 100_000, HISTORIC_TIERED);
  tiered.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  assert.equal(tiered.postPassStopThreshold, 550_001, "the same 55% line, on this window");
  assert.deepEqual(tiered.observeTier(560_000),
    { fired: true, tier: "t1", reason: "t1" });
  assert.equal(tiered.tierTwoQueued, false,
    "ADR-0112: the fire itself arms nothing; the post-T1 result decides");
  tiered.noteT1Completed();
  assert.deepEqual(tiered.observeTier(560_000), { fired: false, tier: null, reason: "baseline" });
  assert.equal(tiered.tierTwoQueued, true,
    "ADR-0112: the post-T1 baseline 560,000 is over 450,001, so the fold is armed");
  assert.deepEqual(tiered.observeTier(660_000), { fired: false, tier: null, reason: "stood-down" },
    "a tiered latch keeps the over-45% stop");
  assert.deepEqual(tiered.observeTier(99_999), { fired: false, tier: null, reason: "below-bar" },
    "the below-bar excursion re-arms");
  assert.deepEqual(tiered.observeTier(660_000), { fired: true, tier: "t1", reason: "t1" },
    "the excursion lets the next crossing fire");
  const mid = new PruneWindowTrigger(1_000_000, 100_000, HISTORIC_TIERED);
  mid.noteT1Completed();
  assert.deepEqual(mid.observeTier(500_000), { fired: false, tier: null, reason: "baseline" });
  assert.deepEqual(mid.observeTier(600_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: a 50% post-t1 baseline is over the tiered 45% line, so the row names the hold");
});


test("a skipped T1 crossing gives its count back; only a completed pass counts (ISSUE-888)", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  assert.equal(trigger.tierState.t1Count, 1, "the fire counts once");
  trigger.notePassSkipped();
  assert.equal(trigger.tierState.t1Count, 0, "no pass ran, so the crossing does not count");
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
    trigger.notePassSkipped();
    assert.equal(trigger.tierState.t1Count, 0, `skip ${i + 2}: still no pass`);
  }
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.equal(trigger.tierState.t1Count, 1, "one completed pass is one count");
  assert.deepEqual(trigger.observeTier(110_000), { fired: false, tier: null, reason: "baseline" });
});


test("(a) ADR-0129: a bare reading over the line arms nothing, and tier 1 keeps its own trigger", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  trigger.restore({
    lastFireUsage: 103_114,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 1,
    t1Failed45: false,
    t2Queued: false,
  });
  assert.deepEqual(trigger.observeTier(161_082),
    { fired: false, tier: null, reason: "stood-down" },
    "no pass since the last fire: the reading arms nothing and marks nothing");
  assert.equal(trigger.tierTwoQueued, false, "no hold was armed");
  assert.equal(trigger.snapshot().lastFireUsage, 103_114, "no baseline was written");
  assert.equal(trigger.tierState.t1Count, 1, "no counter moved");
  assert.deepEqual(trigger.observeTier(203_114),
    { fired: true, tier: "t1", reason: "t1" });
});

test("(b) ADR-0129: a pass result over the line arms the hold, and the hold names itself at the growth point", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(161_082),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, true, "the pass's own result over the line is the hold");
  assert.equal(trigger.tierState.t1Failed45, true, "the T2-line miss names the same result");
  assert.deepEqual(trigger.observeTier(203_114),
    { fired: false, tier: null, reason: "queued-tier-2" });
  assert.deepEqual(trigger.observeTier(90_000),
    { fired: false, tier: null, reason: "below-bar" });
  assert.equal(trigger.tierTwoQueued, true, "the excursion keeps the hold");
  assert.deepEqual(trigger.observeTier(190_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the armed fold holds the automatic tier-1 fire");
});

test("ISSUE-1358: an armed hold names itself at every stop that would say stood-down", () => {
  const armed = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  assert.deepEqual(armed.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  armed.noteT1Completed();
  assert.deepEqual(armed.observeTier(161_082),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(armed.tierTwoQueued, true, "the pass's result over the line arms the hold");
  assert.deepEqual(armed.observeTier(203_114),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the row names the armed hold, not the stop");
  assert.deepEqual(armed.observeTier(150_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the post-pass stop names the hold too");
  const bare = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  bare.restore({
    lastFireUsage: 161_082, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 1, t2Count: 0, t1Failed45: false, t2Queued: false,
    baselineOverPassLine: true,
  });
  assert.deepEqual(bare.observeTier(203_114),
    { fired: false, tier: null, reason: "stood-down" },
    "with no queue armed the stop keeps its own name");
  const paused = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  paused.restore({
    lastFireUsage: 161_082, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: true,
  });
  paused.applySessionPolicy({
    enabled: false, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
  });
  assert.deepEqual(paused.observeTier(203_114),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "a paused automatic trigger still names the stored hold");
});

test("(c) ADR-0129: a fold landing at 103,000 releases the hold, and tier 1 fires at 203,000", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  assert.deepEqual(trigger.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(161_082),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, true);
  assert.equal(trigger.consumeT2Queue(), true, "the host point takes the armed queue");
  trigger.noteT2FoldCompleted();
  assert.equal(trigger.tierState.t2Count, 1, "the fold records the tier-2 pass");
  assert.deepEqual(trigger.observeTier(103_000),
    { fired: false, tier: null, reason: "baseline" },
    "the fold's own result is the next measured reading, and it is the baseline");
  assert.equal(trigger.tierTwoQueued, false, "a result under the line releases the hold");
  assert.equal(trigger.tierThreePending, false, "and buys no paid summary");
  assert.equal(trigger.snapshot().lastFireUsage, 103_000);
  assert.deepEqual(trigger.observeTier(203_000),
    { fired: true, tier: "t1", reason: "t1" },
    "tier 1 fires one bar above the baseline the fold left");
  assert.equal(trigger.tierState.t1Count, 2);
});

test("(d) ADR-0129: the fold's measured reading decides the paid summary, never a priced saving", () => {
  const over = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  assert.deepEqual(over.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  over.noteT1Completed();
  assert.deepEqual(over.observeTier(161_082),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(over.consumeT2Queue(), true);
  over.noteT2FoldCompleted();
  assert.deepEqual(over.observeTier(170_000),
    { fired: false, tier: null, reason: "baseline" },
    "the reading the host billed after the fold is the only judge");
  assert.equal(over.tierThreePending, true, "still over the line: the summary is owed");
  assert.equal(over.tierTwoQueued, true, "the hold stands, so tier 1 does not fire");
  assert.equal(over.snapshot().lastFireUsage, 170_000,
    "the baseline is the measured reading, not the fold's priced depth");
  over.noteT3HijackAttempted();
  assert.equal(over.tierThreePending, false, "the attempt spends the owed summary");
  assert.equal(over.tierTwoQueued, false, "and the hold with it");

  const under = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  under.restore({
    lastFireUsage: 200_000,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 0,
    t1Failed45: true,
    t2Queued: true,
  });
  assert.equal(under.consumeT2Queue(), true);
  under.noteT2FoldCompleted();
  assert.deepEqual(under.observeTier(40_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(under.tierThreePending, false, "a measured result under the line buys nothing");
});

test("(f) ISSUE-1424: a resumed latch keeps the queue its pass armed, whatever line the new process draws", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  trigger.restore({
    lastFireUsage: 103_114,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 1,
    t1Failed45: true,
    t2Queued: true,
    t3Pending: true,
  });
  assert.equal(trigger.tierTwoQueued, true,
    "the stored queue stands: the arming line is not in the record");
  assert.equal(trigger.tierState.t1Failed45, true);
  assert.equal(trigger.tierThreePending, true, "and the summary the fold owes");
  assert.deepEqual(trigger.observeTier(203_114),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: the carried verdict holds the fire and the row names the hold");
  assert.equal(trigger.consumeT2Queue(), true, "the host point can still take it");

  const held = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  held.restore({
    lastFireUsage: 171_082,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 1,
    t2Count: 0,
    t1Failed45: true,
    t2Queued: true,
  });
  assert.equal(held.tierTwoQueued, true, "an at-line or over-line carry keeps the hold");
  assert.deepEqual(held.observeTier(271_082),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: the post-pass stop names the hold it carries");
});

test("ADR-0129: a cold boundary, a summary's result and a native compaction all release the hold", () => {
  const cold = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  cold.restore({
    lastFireUsage: 200_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: true,
  });
  cold.noteColdBoundary();
  assert.equal(cold.tierTwoQueued, false, "a cold boundary releases the hold");
  assert.deepEqual(cold.observeTier(320_000),
    { fired: false, tier: null, reason: "baseline", },
    "the cold boundary defers its baseline");

  const native = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  native.restore({
    lastFireUsage: 200_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: true,
  });
  native.noteNativeCompaction();
  assert.equal(native.tierTwoQueued, false, "a native compaction releases the hold");

  const summary = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  summary.restore({
    lastFireUsage: 200_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 1, t2Count: 1, t1Failed45: true, t2Queued: true,
  });
  summary.notePassCompleted();
  assert.deepEqual(summary.observeTier(120_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(summary.tierTwoQueued, false, "a result under the line releases the hold");
  assert.deepEqual(summary.observeTier(220_000),
    { fired: true, tier: "t1", reason: "t1" });
});

test("ISSUE-1197: the host point pins neither the bar nor the line", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  trigger.setHostPointTokens(24_000);
  assert.equal(trigger.threshold, 100_000, "the bar stands, unclamped");
  assert.deepEqual(trigger.observeTier(24_000),
    { fired: false, tier: null, reason: "below-bar" },
    "a reading at the old pinned line is a cold baseline now");
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(25_054),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierState.t1Failed45, false,
    "25,054 is under the 180,001 post-pass soft line");
  assert.equal(trigger.tierState.t1Failed45, false, "no share was missed");
  assert.equal(trigger.tierTwoQueued, false,
    "the 24,000 host point arms no queue by itself");

  const fresh = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  fresh.setHostPointTokens(24_000);
  fresh.notePassCompleted();
  assert.deepEqual(fresh.observeTier(25_000),
    { fired: false, tier: null, reason: "baseline" },
    "below the configured line: no crossing to arm");
  assert.equal(fresh.tierTwoQueued, false);
});


test("ADR-0104: a T2 fold's rebuilt depth below the bar is not an excursion; the next fire is baseline + bar", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  trigger.noteT2FoldCompleted();
  assert.deepEqual(trigger.observeTier(40_000), { fired: false, tier: null, reason: "baseline" }, "the fold stores the post-splice baseline");
  assert.equal(trigger.tierState.rebuildBaseline, true, "and records the rebuild mark");
  assert.equal(trigger.tierState.t2Count, 1, "the written fold still counts the tier-2 pass");
  assert.deepEqual(trigger.observeTier(40_000),
    { fired: false, tier: null, reason: "below-bar" },
    "the same depth after the rebuild is no crossing");
  assert.equal(trigger.snapshot().belowSinceFire, false,
    "the rebuilt depth is not a new low");
  assert.deepEqual(trigger.observeTier(90_000),
    { fired: false, tier: null, reason: "below-bar" },
    "a below-bar reading since the rebuild only observes");
  assert.equal(trigger.snapshot().belowSinceFire, false,
    "and it does not become the excursion the mark suppresses");
  assert.deepEqual(trigger.observeTier(100_000),
    { fired: false, tier: null, reason: "no-growth" },
    "the old excursion rule would have fired at the absolute bar here");
  assert.deepEqual(trigger.observeTier(139_999),
    { fired: false, tier: null, reason: "no-growth" },
    "one token under the rebuilt depth plus one bar");
  assert.deepEqual(trigger.observeTier(140_000),
    { fired: true, tier: "t1", reason: "t1" },
    "baseline + bar is the ordinary growth fire");
  assert.equal(trigger.tierState.rebuildBaseline, undefined, "the fire clears the mark");

  const replaced = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  replaced.noteT2FoldCompleted();
  assert.deepEqual(replaced.observeTier(40_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(replaced.tierState.rebuildBaseline, true, "the fold's baseline is a rebuild");
  replaced.notePassCompleted();
  assert.deepEqual(replaced.observeTier(200_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(replaced.tierState.rebuildBaseline, undefined,
    "a pass's baseline replaces the rebuilt depth, so the mark goes with it");

  const lowered = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  lowered.noteT2FoldCompleted();
  assert.deepEqual(lowered.observeTier(40_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(lowered.tierState.rebuildBaseline, true, "the fold's baseline is a rebuild");
  assert.deepEqual(lowered.observeTier(30_000),
    { fired: false, tier: null, reason: "below-bar" });
  assert.equal(lowered.snapshot().lastFireUsage, 30_000, "the low becomes the baseline");
  assert.equal(lowered.tierState.rebuildBaseline, undefined,
    "the ADR-0121 low is a measured reading, not a rebuilt depth");
  assert.equal(lowered.snapshot().belowSinceFire, true,
    "so the low records the excursion the stale mark suppressed");
});

test("ADR-0121: a below-bar reading after a fire lowers the baseline instead of firing at the bar", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  trigger.noteT2FoldCompleted();
  trigger.observeTier(40_000);
  assert.equal(trigger.tierState.rebuildBaseline, true, "the fold arms the rebuild mark");
  assert.deepEqual(trigger.observeTier(140_000),
    { fired: true, tier: "t1", reason: "t1" });
  assert.equal(trigger.tierState.rebuildBaseline, undefined);
  assert.deepEqual(trigger.observeTier(90_000),
    { fired: false, tier: null, reason: "below-bar" });
  assert.equal(trigger.snapshot().belowSinceFire, true, "the excursion still marks");
  assert.equal(trigger.snapshot().lastFireUsage, 90_000,
    "and it lowered the baseline, so the next fire is one bar above the low");
  assert.deepEqual(trigger.observeTier(100_000),
    { fired: false, tier: null, reason: "no-growth" },
    "the crossing no longer fires: 100,000 is not 90,000 + 100,000");
  assert.deepEqual(trigger.observeTier(190_000),
    { fired: true, tier: "t1", reason: "t1" },
    "one bar above the lowered baseline fires");
});

test("ADR-0106: the growth target is min(baseline + bar, host point)", () => {
  const tiered = { ...HISTORIC_TIERED, tierLineRatio: 0.90 };
  const trigger = new PruneWindowTrigger(200_000, 60_000, tiered);
  trigger.setHostPointTokens(160_000);
  trigger.noteT2FoldCompleted();
  assert.deepEqual(trigger.observeTier(40_000), { fired: false, tier: null, reason: "baseline" }, "a 40,000-token rebuild baseline");
  assert.deepEqual(trigger.observeTier(99_999),
    { fired: false, tier: null, reason: "no-growth" },
    "one token under the 60,000 bar of growth");
  assert.deepEqual(trigger.observeTier(100_000),
    { fired: true, tier: "t1", reason: "t1" },
    "the target is 100,000, below the 140,000 stop-clamped line");
});

test("ADR-0126/0129: a fold's measured reading over the line keeps the hold", () => {
  const trigger = new PruneWindowTrigger(200_000, 100_000, HISTORIC_TIERED);
  trigger.setHostPointTokens(134_464);
  trigger.noteT2FoldCompleted();
  assert.deepEqual(trigger.observeTier(120_000),
    { fired: false, tier: null, reason: "baseline" },
    "the fold's measured result is the baseline");
  assert.equal(trigger.tierTwoQueued, true, "still over the line, so the hold stands");
  assert.equal(trigger.tierThreePending, true, "and the summary is owed");
  assert.deepEqual(trigger.observeTier(140_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the queued fold holds the fire; the host point does not stand it down (ISSUE-1436)");
  assert.deepEqual(trigger.observeTier(50_000),
    { fired: false, tier: null, reason: "below-bar" },
    "a below-bar excursion is the rebuilt depth, not a new low");
  assert.equal(trigger.tierThreePending, true, "the excursion keeps the owed summary");
  assert.equal(trigger.tierTwoQueued, true);
  assert.equal(trigger.tierState.t1Count, 0, "no automatic tier-1 pass while the hold stands");
});

test("ADR-0126: the bar-at-line fire needs one bar of growth and obeys the stop gate", () => {
  const trigger = new PruneWindowTrigger(100_000, 40_000,
    { ...HISTORIC_TIERED, tierLineRatio: 0.4 });
  trigger.setHostPointTokens(null);
  trigger.noteT2FoldCompleted();
  trigger.observeTier(35_000);
  assert.deepEqual(trigger.observeTier(40_000),
    { fired: false, tier: null, reason: "stood-down" },
    "the line arms the fold, and 35,000 plus the 40,000 bar is 75,000: no fire");
  assert.equal(trigger.tierTwoQueued, false,
    "ADR-0129: the line arms nothing; only a pass result does");
  assert.equal(trigger.observeTier(40_100).fired, false,
    "a +100 reading does not fire at the line");
  assert.deepEqual(trigger.observeTier(80_000),
    { fired: true, tier: "t1", reason: "t1" },
    "with no host point named, the 80,000 reading over the 70,000 line takes the turn");
  assert.equal(trigger.tierState.t1Count, 1, "one tier-1 fire at this geometry");
  const behind = new PruneWindowTrigger(100_000, 40_000,
    { ...HISTORIC_TIERED, tierLineRatio: 0.4 });
  behind.setHostPointTokens(30_000);
  behind.restore({
    lastFireUsage: 35_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
  });
  assert.deepEqual(behind.observeTier(80_000),
    { fired: true, tier: "t1", reason: "t1" },
    "the host point is here or behind, so the 80,000 reading fires");
  assert.equal(behind.tierState.t1Count, 1, "one tier-1 fire at this geometry");
});

test("ISSUE-1436: the live jump over the skip line takes the turn when the host point is behind", () => {
  const geometry = { ...DEFAULT_TIERED_COMPACTION, tierLineRatio: 0.4 };
  const latch = {
    lastFireUsage: 58_991, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
    rebuildBaseline: true, baselineFromCompaction: true,
  };
  const trigger = new PruneWindowTrigger(200_000, 80_000, geometry);
  trigger.setHostPointTokens(134_464);
  trigger.restore(latch);
  assert.deepEqual(trigger.observeTier(128_028),
    { fired: false, tier: null, reason: "stood-down" },
    "128,028 is over the 80,000 tier line but under the 58,991 + 80,000 growth point");
  assert.deepEqual(trigger.observeTier(140_500),
    { fired: true, tier: "t1", reason: "t1" },
    "the jump is over both the 140,000 skip line and the 134,464 host point");
  assert.deepEqual(trigger.observeTier(140_500),
    { fired: false, tier: null, reason: "stood-down" },
    "the same depth does not fire again: the fire leaves the over-the-line verdict (ADR-0135)");
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(141_000),
    { fired: false, tier: null, reason: "baseline" },
    "the pass result is the baseline");
  assert.equal(trigger.tierTwoQueued, true, "and a result over the line arms the fold");
  const blind = new PruneWindowTrigger(200_000, 80_000, geometry);
  blind.restore(latch);
  assert.deepEqual(blind.observeTier(140_500),
    { fired: true, tier: "t1", reason: "t1" },
    "an unknown host point does not stand the reading down");
  const estimated = new PruneWindowTrigger(200_000, 80_000, geometry);
  estimated.setHostPointTokens(134_464);
  estimated.restore(latch);
  assert.deepEqual(estimated.observeTier(140_500, { billed: false }),
    { fired: false, tier: null, reason: "stood-down" },
    "a local estimate over the point keeps the skip line's stand-down");
});


test("ADR-0130: with no window, 100,000 of growth fires tier 1", () => {
  const trigger = new PruneWindowTrigger(null, null, DEFAULT_TIERED_COMPACTION,
    { barTokens: 100_000, escalationTokens: 160_000 });
  assert.equal(trigger.threshold, null, "no configured bar is claimed");
  assert.equal(trigger.enabled, false, "`enabled` still means a configured bar");
  assert.equal(trigger.autoEnabled, true, "the fallback bar arms the observation");
  trigger.restore({
    lastFireUsage: 50_000,
    belowSinceFire: true,
    baselinePending: false,
    baselineReason: null,
    t1Count: 0,
    t2Count: 0,
    t1Failed45: false,
    t2Queued: false,
  });
  assert.deepEqual(trigger.observeTier(149_999),
    { fired: false, tier: null, reason: "no-growth" },
    "one token short of the fallback bar of growth fires nothing");
  assert.deepEqual(trigger.observeTier(150_000),
    { fired: true, tier: "t1", reason: "t1" },
    "one fallback bar of growth above the baseline fires tier 1");
});

test("ISSUE-1332: the fallback numbers are counts, and a validated pair reaches the trigger unchanged", () => {
  const base = {
    thresholds: { capBytes: 8_192, capHeadBytes: null, episodeNoNewPathSteps: null,
      sealMaxLatencyTurns: 1 },
    freshZone: { maxNodes: null, maxBytes: null },
    sealMode: "append",
    protocol: { barBytes: 512, minCutFreedBytes: 4_096 },
  };
  for (const value of [0, -1, 1.5, 2 ** 53, "100000", Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(validateConfig({ ...base, windowlessT1BarTokens: value }),
      ["windowlessT1BarTokens must be a positive safe integer."],
      `row: windowlessT1BarTokens ${String(value)} is refused by the config validator`);
  }
  for (const value of [-1, 1.5, 2 ** 53, "160000", Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(validateConfig({ ...base, windowlessEscalationTokens: value }),
      ["windowlessEscalationTokens must be a non-negative safe integer."],
      `row: windowlessEscalationTokens ${String(value)} is refused by the config validator`);
  }
  assert.deepEqual(validateConfig({ ...base, windowlessT1BarTokens: 1,
    windowlessEscalationTokens: 0 }), [],
  "the smallest legal bar and a zero fold line both pass, and absent fields stay valid");

  const armed = (): PruneWindowTrigger => {
    const trigger = new PruneWindowTrigger(null, null, DEFAULT_TIERED_COMPACTION,
      { barTokens: 42_000, escalationTokens: 77_000 });
    trigger.restore({
      lastFireUsage: 10_000,
      belowSinceFire: true,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
      t2Queued: false,
    });
    return trigger;
  };
  const bar = armed();
  assert.deepEqual(bar.observeTier(51_999),
    { fired: false, tier: null, reason: "no-growth" },
    "one token short of the declared bar of growth fires nothing");
  assert.deepEqual(bar.observeTier(52_000), { fired: true, tier: "t1", reason: "t1" },
    "the declared 42,000 bar fires tier 1 at 10,000 plus 42,000");
  const over = armed();
  over.observeTier(52_000);
  over.noteT1Completed();
  assert.deepEqual(over.observeTier(77_000), { fired: false, tier: null, reason: "baseline" });
  assert.equal(over.tierTwoQueued, true,
    "the post-pass reading at the declared 77,000 line arms the fold");
  const under = armed();
  under.observeTier(52_000);
  under.noteT1Completed();
  assert.deepEqual(under.observeTier(76_999), { fired: false, tier: null, reason: "baseline" });
  assert.equal(under.tierTwoQueued, false,
    "one token short of the declared fold line arms nothing");
});

test("ADR-0129: the default option holds tier 1 while the fold is queued, and off fires it as today", () => {
  const ladder = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.4, tierLineRatio: 0.4 };

  const held = new PruneWindowTrigger(200_000, 40_000, ladder);
  assert.equal(held.stopAutoTriggerNearCompaction, true,
    "the option is on for a session that has no value: the default is the hold");
  assert.deepEqual(held.observeTier(40_000), { fired: true, tier: "t1", reason: "t1" });
  held.noteT1Completed();
  assert.deepEqual(held.observeTier(80_500),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(held.tierTwoQueued, true, "the pass result over the line arms the fold");
  assert.deepEqual(held.observeTier(20_000),
    { fired: false, tier: null, reason: "below-bar" });
  for (const reading of [120_500, 130_000, 138_000]) {
    assert.deepEqual(held.observeTier(reading),
      { fired: false, tier: null, reason: "queued-tier-2" },
      `${reading} is a tier-1 point on today's rules, and the armed fold holds it`);
  }
  assert.equal(held.tierState.t1Count, 1, "no automatic tier-1 fire while the fold is queued");
  assert.equal(held.tierState.t2Queued, true,
    "the queue the fold runs on is still armed at the compaction point");
  assert.equal(held.consumeT2Queue(), true,
    "the hijack at the host compaction point takes the queue and runs the fold");
  held.noteT2FoldCompleted();
  assert.deepEqual(held.observeTier(70_000),
    { fired: false, tier: null, reason: "baseline" },
    "the fold's measured result is the baseline");
  assert.deepEqual(held.observeTier(110_000),
    { fired: true, tier: "t1", reason: "t1" },
    "with no fold queued, tier 1 fires at its next point again");

  const free = new PruneWindowTrigger(200_000, 40_000, ladder);
  free.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  assert.equal(free.stopAutoTriggerNearCompaction, false);
  assert.deepEqual(free.observeTier(40_000), { fired: true, tier: "t1", reason: "t1" });
  free.noteT1Completed();
  assert.deepEqual(free.observeTier(80_500),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(free.tierTwoQueued, true, "the queue waits for the compaction point either way");
  assert.deepEqual(free.observeTier(20_000),
    { fired: false, tier: null, reason: "below-bar" });
  assert.deepEqual(free.observeTier(120_500), { fired: true, tier: "t1", reason: "t1" },
    "off: tier 1 fires at the next tier-1 point as it does today");
  assert.equal(free.tierTwoQueued, true, "the queue still waits for the compaction point");
  assert.deepEqual(free.observeTier(160_500), { fired: false, tier: null, reason: "stood-down" },
    "the 70% stop line bounds the next point at 160,500");

  const inherited = new PruneWindowTrigger(200_000, 40_000, ladder);
  inherited.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
  });
  assert.equal(inherited.stopAutoTriggerNearCompaction, true,
    "an override that does not name the option keeps the shipped answer");
  const cleared = new PruneWindowTrigger(200_000, 40_000, ladder);
  cleared.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  cleared.applySessionPolicy(null);
  assert.equal(cleared.stopAutoTriggerNearCompaction, true,
    "a cleared policy (no policy.json) restores the shipped answer, which is on");
});

test("ISSUE-1334: an at-rest drop never raises the baseline", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(50_021),
    { fired: false, tier: null, reason: "baseline" },
    "the pass result is the baseline");
  assert.equal(trigger.snapshot().lastFireUsage, 50_021,
    "the fire point is 50,021 + 100,000 = 150,021");

  const drop = () => trigger.deferBaseline();
  drop();
  assert.deepEqual(trigger.observeTier(57_668, { billed: false }),
    { fired: false, tier: null, reason: "baseline" },
    "the local estimate after the drop takes the step");
  assert.equal(trigger.snapshot().lastFireUsage, 50_021,
    "and a local estimate does not move the baseline");
  drop();
  assert.deepEqual(trigger.observeTier(114_753),
    { fired: false, tier: null, reason: "baseline" },
    "the grown host reading takes the step and fires nothing");
  assert.equal(trigger.snapshot().lastFireUsage, 50_021,
    "the baseline after the drop is not above the baseline before it");

  assert.deepEqual(trigger.observeTier(150_020),
    { fired: false, tier: null, reason: "no-growth" },
    "one token under the old fire point is still no growth");
  assert.deepEqual(trigger.observeTier(150_021),
    { fired: true, tier: "t1", reason: "t1" },
    "the fire point is still 150,021, not 214,753");
  assert.equal(trigger.snapshot().lastFireUsage, 150_021,
    "a pass result still resets the baseline to its own reading");

  const lower = new PruneWindowTrigger(400_000, 100_000, DEFAULT_TIERED_COMPACTION);
  lower.noteT1Completed();
  lower.observeTier(150_021);
  lower.deferBaseline();
  assert.deepEqual(lower.observeTier(40_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(lower.snapshot().lastFireUsage, 40_000,
    "a lower drop reading is the new low");
});

test("ISSUE-1357: an at-rest drop never raises the single-tier baseline", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000);
  trigger.notePassCompleted();
  assert.deepEqual(trigger.observeTier(50_021),
    { fired: false, tier: null, reason: "baseline" },
    "the pass result is the baseline");
  trigger.deferBaseline();
  assert.deepEqual(trigger.observeTier(114_753),
    { fired: false, tier: null, reason: "baseline" },
    "the dropped host reading takes the step and fires nothing");
  assert.equal(trigger.snapshot().lastFireUsage, 50_021,
    "the drop reading does not raise the baseline");
  assert.deepEqual(trigger.observeTier(150_021),
    { fired: true, tier: "t1", reason: "t1" },
    "the fire point is still the old baseline plus one bar");

  const lower = new PruneWindowTrigger(400_000, 100_000);
  lower.notePassCompleted();
  lower.observeTier(80_000);
  lower.deferBaseline();
  assert.deepEqual(lower.observeTier(40_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(lower.snapshot().lastFireUsage, 40_000,
    "a lower drop reading is the new low");
});

test("ISSUE-1351: the first billed reading replaces a baseline a local estimate set", () => {
  const trigger = new PruneWindowTrigger(400_000, 100_000, HISTORIC_TIERED);
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(40_000, { billed: false }),
    { fired: false, tier: null, reason: "baseline" },
    "the pass result read locally is the baseline");
  assert.equal(trigger.snapshot().lastFireUsage, 40_000, "and it stands as the estimate");

  trigger.deferBaseline();
  assert.deepEqual(trigger.observeTier(72_000),
    { fired: false, tier: null, reason: "baseline" },
    "the re-base step consumes the first billed reading");
  assert.equal(trigger.snapshot().lastFireUsage, 72_000,
    "the baseline becomes the billed reading, not the estimate below it");
  assert.deepEqual(trigger.observeTier(171_999),
    { fired: false, tier: null, reason: "no-growth" },
    "nothing fires one token before the billed baseline plus one bar");
  assert.deepEqual(trigger.observeTier(172_000), { fired: true, tier: "t1", reason: "t1" },
    "tier 1 fires at the billed baseline plus one bar");
});

test("ISSUE-1356: a first host reading over the skip line re-bases, never fires", () => {
  const trigger = new PruneWindowTrigger(400_000, 60_000);
  trigger.setHostPointTokens(280_000);
  trigger.notePassCompleted();
  assert.deepEqual(trigger.observeTier(248, { billed: false }),
    { fired: false, tier: null, reason: "baseline" },
    "the pass result read locally is the baseline");
  assert.deepEqual(trigger.observeTier(300_000),
    { fired: false, tier: null, reason: "baseline" },
    "the first host row replaces the estimate instead of firing at the skip line");
  const state = trigger.snapshot();
  assert.equal(state.lastFireUsage, 300_000, "the host reading is the baseline");
  assert.equal(state.baselineFromEstimate ?? false, false, "the estimate mark is gone");
});

test("ADR-0129: a post-pass reading over the line leaves the hold standing on both settings", () => {
  const ladder = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.4, tierLineRatio: 0.4 };
  const trigger = new PruneWindowTrigger(200_000, 40_000, ladder);
  assert.deepEqual(trigger.observeTier(40_000), { fired: true, tier: "t1", reason: "t1" },
    "the first reading at the bar fires tier 1");
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(90_000),
    { fired: false, tier: null, reason: "baseline" },
    "the post-pass reading over 80,001 is the baseline of this cycle");
  assert.equal(trigger.tierTwoQueued, true, "the miss queues the fold");
  assert.deepEqual(trigger.observeTier(130_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the row names the hold, not the stop it met");
  assert.deepEqual(trigger.observeTier(30_000), { fired: false, tier: null, reason: "below-bar" });
  assert.deepEqual(trigger.observeTier(70_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "the armed fold holds the growth point the excursion re-armed");
  assert.equal(trigger.snapshot().lastFireUsage, 30_000,
    "the hold moves no new baseline: the fold's own post-splice reading replaces it");
  assert.equal(trigger.tierState.t1Count, 1, "one tier-1 pass ran, and the hold adds none");

  const free = new PruneWindowTrigger(200_000, 40_000, ladder);
  free.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: false,
  });
  assert.deepEqual(free.observeTier(40_000), { fired: true, tier: "t1", reason: "t1" });
  free.noteT1Completed();
  assert.deepEqual(free.observeTier(90_000),
    { fired: false, tier: null, reason: "baseline" });
  assert.deepEqual(free.observeTier(30_000), { fired: false, tier: null, reason: "below-bar" });
  assert.deepEqual(free.observeTier(70_000), { fired: true, tier: "t1", reason: "t1" },
    "off: the growth point after the excursion fires tier 1 as today");
  assert.equal(free.tierTwoQueued, true, "and the queue still waits for the compaction point");
});

const LOWERED_TIERED = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.2,
  tierLineRatio: 0.2,
});

test("ISSUE-1382: a native compaction re-arms the stand-down, so tier 1 fires one bar above its reading", () => {
  const trigger = new PruneWindowTrigger(500_000, 60_000, LOWERED_TIERED);
  trigger.restore({
    lastFireUsage: 300_000, belowSinceFire: false, baselinePending: false,
    baselineReason: "pass", t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: true,
  });
  assert.deepEqual(trigger.observeTier(301_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: the row names the queued fold the armed pass left");
  trigger.noteColdBoundary();
  assert.deepEqual(trigger.observeTier(112_507),
    { fired: false, tier: null, reason: "baseline" }, "the compacted reading is the new baseline");
  assert.equal(trigger.tierState.t1Failed45, false, "the compaction releases the stored arm");
  assert.deepEqual(trigger.observeTier(172_507), { fired: true, tier: "t1", reason: "t1" },
    "one bar above the compaction's baseline fires tier 1: 112,507 + 60,000");
});

test("ISSUE-1382: the live order of 2026-12-10 replayed — cold baseline, shares lowered under it, three readings", () => {
  const trigger = new PruneWindowTrigger(500_000, 100_000, DEFAULT_TIERED_COMPACTION);
  trigger.restore({ lastFireUsage: 398_865, belowSinceFire: false, baselinePending: false,
    baselineReason: "pass", t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: true });
  trigger.noteColdBoundary();
  assert.deepEqual(trigger.observeTier(112_507), { fired: false, tier: null, reason: "baseline" },
    "the compaction's own reading is the baseline, not a fire");
  trigger.applySessionPolicy({ enabled: true, t1Tokens: 80_000, t2PostPassRatio: 0.2, tierLineRatio: 0.2 });
  assert.equal(trigger.t2SoftLine, 100_001,
    "the lowered post-pass line now sits under the baseline the compaction left");
  assert.deepEqual(trigger.observeTier(168_913), { fired: false, tier: null, reason: "stood-down" },
    "168,913 is over the 100,000 tier line and under 112,507 + 80,000");
  trigger.applySessionPolicy({ enabled: true, t1Tokens: 60_000, t2PostPassRatio: 0.2, tierLineRatio: 0.2 });
  assert.equal(trigger.threshold, 60_000);
  assert.deepEqual(trigger.observeTier(172_728), { fired: true, tier: "t1", reason: "t1" },
    "the reading past 112,507 + 60,000 fires tier 1, because the stand-down was decided");
  assert.equal(trigger.observeTier(181_207).fired, false,
    "181,207 is past the point too, but the growth point moved with the fire");
  assert.equal(trigger.snapshot().lastFireUsage, 172_728,
    "the fired reading is the cycle's baseline, the way every fire leaves it");
});

test("ISSUE-1382: a verdict stamped at a pass result survives a lower line, and a new baseline replaces it", () => {
  const trigger = new PruneWindowTrigger(500_000, 100_000, DEFAULT_TIERED_COMPACTION);
  trigger.restore({ lastFireUsage: 300_000, belowSinceFire: false, baselinePending: false,
    baselineReason: "pass", t1Count: 1, t2Count: 1, t1Failed45: true, t2Queued: true });
  assert.deepEqual(trigger.observeTier(300_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: a pass left 300,000 over the 200,001 line, so the row names the hold");
  trigger.applySessionPolicy({ enabled: true, t1Tokens: 20_000, t2PostPassRatio: 0.4, tierLineRatio: 0.4 });
  assert.deepEqual(trigger.observeTier(320_000),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "lowering the bar does not erase the hold the pass's own result carried");
  trigger.noteColdBoundary();
  assert.deepEqual(trigger.observeTier(120_000), { fired: false, tier: null, reason: "baseline" });
  assert.deepEqual(trigger.observeTier(140_000), { fired: true, tier: "t1", reason: "t1" },
    "the fresh cycle fires one bar above the compaction's baseline");
});

test("ISSUE-1382: a summary clears the stand-down, and the dock reads the same verdict", () => {
  const trigger = new PruneWindowTrigger(500_000, 60_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.2, tierLineRatio: 0.2 });
  trigger.restore({ lastFireUsage: 120_000, belowSinceFire: false, baselinePending: false,
    baselineReason: "pass", t1Count: 0, t2Count: 0, t1Failed45: true, t2Queued: true });
  assert.equal(trigger.t1StoodDown, true, "the dock reads the pass's verdict");
  assert.deepEqual(trigger.observeTier(131_082),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: and the trigger names the hold that stands the pass down");

  trigger.noteT3HijackAttempted();
  assert.equal(trigger.noteTierSpliceCompleted(90_000), true, "the summary's result is the baseline");
  assert.equal(trigger.t1StoodDown, false, "the dock reads armed after a summary");
  assert.deepEqual(trigger.observeTier(150_000), { fired: true, tier: "t1", reason: "t1" },
    "and the trigger fires one bar above the summary's baseline: 90,000 + 60,000");
});


test("ISSUE-1426: an unbilled post-pass row arms nothing and stands nothing down", () => {
  const trigger = new PruneWindowTrigger(200_000, 100_000, DEFAULT_TIERED_COMPACTION);
  assert.deepEqual(trigger.observeTier(101_924), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(105_313, { billed: false, armFromEstimate: false }),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, false, "an estimate arms no fold");
  assert.equal(trigger.tierState.t1Failed45, false, "and stamps no post-pass verdict");
  assert.equal(trigger.t1StoodDown, false, "and stands nothing down");
  assert.deepEqual(trigger.observeTier(74_643), { fired: false, tier: null, reason: "below-bar" });
  assert.equal(trigger.tierTwoQueued, false, "the billed result arms nothing either");
  assert.equal(trigger.snapshot().lastFireUsage, 74_643, "and it is the baseline");
  assert.equal(trigger.snapshot().baselineFromEstimate ?? false, false,
    "the baseline is billed, not an estimate");
});

test("ISSUE-1426: a billed post-pass row over the line still arms and still stands down", () => {
  const trigger = new PruneWindowTrigger(200_000, 100_000, DEFAULT_TIERED_COMPACTION);
  assert.deepEqual(trigger.observeTier(101_924), { fired: true, tier: "t1", reason: "t1" });
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(105_313, { armFromEstimate: false }),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, true, "a measured result over the line arms the fold");
  assert.equal(trigger.tierState.t1Failed45, true, "and stamps the post-pass verdict");
  assert.equal(trigger.t1StoodDown, true, "and stands the ladder down");
});

test("owner ruling 2026-12-12: with no host point the boundary over the line takes the turn, not the pass baseline", () => {
  const geometry = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.18, tierLineRatio: 0.4 };
  const trigger = new PruneWindowTrigger(200_000, 30_000, geometry);
  trigger.restore({
    lastFireUsage: 154_943, belowSinceFire: false, baselinePending: true,
    baselineReason: "pass", t1Count: 1, t2Count: 0, t1Failed45: false, t2Queued: false,
  });
  assert.deepEqual(trigger.observeTier(161_817, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" },
    "an unknown host point is not a reason to stand down at the 70% line");
  assert.equal(trigger.tierState.t1Count, 2, "the boundary is one tier-1 pass");
  assert.equal(trigger.snapshot().lastFireUsage, 161_817,
    "the fire''s baseline is the boundary reading");
  assert.equal(trigger.snapshot().baselinePending, false,
    "no stale pass baseline is left to absorb the next reading");
  trigger.noteT1Completed();
  assert.deepEqual(trigger.observeTier(158_000, { billed: true }),
    { fired: false, tier: null, reason: "baseline" });
  assert.equal(trigger.tierTwoQueued, true, "a post-pass depth over 36,001 queues the fold");
  assert.deepEqual(trigger.observeTier(162_000, { billed: true }),
    { fired: false, tier: null, reason: "queued-tier-2" },
    "ISSUE-1358: the queue holds the next boundary, and the row names it");
});

test("owner ruling 2026-12-12: a boundary that jumps past the skip line fires with no host point", () => {
  const geometry = { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.18 };
  const latch = {
    lastFireUsage: 110_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
  };
  const under = new PruneWindowTrigger(200_000, 30_000, geometry);
  under.restore(latch);
  assert.deepEqual(under.observeTier(139_999, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" },
    "the capped growth point under the line still fires");
  const over = new PruneWindowTrigger(200_000, 30_000, geometry);
  over.restore(latch);
  assert.deepEqual(over.observeTier(145_000, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" },
    "the point cannot be proven ahead, so the boundary takes the turn");
  assert.deepEqual(over.observeTier(145_000, { billed: true }),
    { fired: false, tier: null, reason: "stood-down" },
    "and a same-depth re-read does not fire again");
});

test("ISSUE-1339: a stored tier share lands on its exact token", () => {
  assert.equal(effectiveTierLineOf(200_000, 0.28), 56_000,
    "28% at-or-above is exactly 56,000");
  const tiered = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.58, tierLineRatio: 0.28 });
  assert.equal(tiered.t2SoftLine, 116_001, "58% strictly over is 116,001");
  assert.equal(tiered.t3SoftLine, 56_001, "28% strictly over is 56,001");

  assert.equal(effectiveTierLineOf(200_001, 0.28), 56_001,
    "at-or-above rounds a fractional token up");
  const fractional = new PruneWindowTrigger(200_001, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.28 });
  assert.equal(fractional.t2SoftLine, 56_001,
    "strictly over rounds the same fractional token up");

  const under = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.58, tierLineRatio: 0.58 });
  assert.deepEqual(under.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  under.noteT1Completed();
  assert.deepEqual(under.observeTier(116_000), { fired: false, tier: null, reason: "baseline" });
  assert.equal(under.tierTwoQueued, false, "116,000 is not over the 58% line");
  const at = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.58, tierLineRatio: 0.58 });
  assert.deepEqual(at.observeTier(100_000), { fired: true, tier: "t1", reason: "t1" });
  at.noteT1Completed();
  assert.deepEqual(at.observeTier(116_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(at.tierTwoQueued, true, "116,001 crosses the 58% line");

  const foldUnder = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.58, tierLineRatio: 0.58 });
  foldUnder.observeTier(100_000);
  foldUnder.noteT1Completed();
  foldUnder.observeTier(116_001);
  foldUnder.noteT2FoldCompleted();
  assert.deepEqual(foldUnder.observeTier(116_000), { fired: false, tier: null, reason: "baseline" });
  assert.equal(foldUnder.tierThreePending, false, "116,000 is not over the 58% line");
  const foldAt = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.58, tierLineRatio: 0.58 });
  foldAt.observeTier(100_000);
  foldAt.noteT1Completed();
  foldAt.observeTier(116_001);
  foldAt.noteT2FoldCompleted();
  assert.deepEqual(foldAt.observeTier(116_001), { fired: false, tier: null, reason: "baseline" });
  assert.equal(foldAt.tierThreePending, true, "116,001 crosses the 58% line");

  assert.equal(skipThresholdOf(400_000), 280_000,
    "70% of 400,000 is exactly 280,000");
  assert.equal(skipThresholdOf(333_333), 233_334,
    "an odd window ceilings 233,333.1 to the next token");

  assert.equal(effectiveTierLineOf(200_000, 0.67232), 134_464,
    "0.67232 of 200,000 is exactly 134,464");
  assert.equal(effectiveTierLineOf(200_000, 0.675), 135_000,
    "0.675 of 200,000 is exactly 135,000");
  const stored = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.675, tierLineRatio: 0.67232 });
  assert.equal(stored.t2SoftLine, 135_001, "0.675 strictly over is 135,001");
  assert.equal(stored.t3SoftLine, 134_465, "0.67232 strictly over is 134,465");
});

runSuite("packages/core/test/window-trigger.test.ts");
