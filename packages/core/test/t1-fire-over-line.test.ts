
import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import {
  DEFAULT_TIERED_COMPACTION, PruneWindowTrigger, t1FireTargetOf,
} from "../src/prune/window-trigger.js";
import type { TieredCompactionConfig } from "../src/prune/window-trigger.js";

const TIER_LINE_50: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.4,
  tierLineRatio: 0.5,
});

function primed(bar: number, baseline: number | null): PruneWindowTrigger {
  const trigger = new PruneWindowTrigger(200_000, bar, TIER_LINE_50);
  trigger.restore({
    lastFireUsage: baseline,
    belowSinceFire: false,
    baselinePending: false,
    baselineReason: null,
    t1Count: 0,
    t2Count: 0,
    t1Failed45: false,
    t2Queued: false,
    rebuildBaseline: false,
  });
  return trigger;
}

test("ISSUE-1431: a target exactly on the tier line moves one token over", () => {
  assert.deepEqual(t1FireTargetOf(60_000, 40_000, 200_000, 100_000),
    { at: 100_001, capped: false });
  assert.equal(t1FireTargetOf(60_000, 40_000, 200_000)?.at, 100_000,
    "without a tier line the growth point is unchanged");
  assert.equal(t1FireTargetOf(20_000, 40_000, 200_000, 100_000)?.at, 60_000,
    "a point under the line is unchanged");
  assert.equal(t1FireTargetOf(60_001, 40_000, 200_000, 100_000)?.at, 100_001,
    "a point already over the line is unchanged");
  assert.deepEqual(t1FireTargetOf(null, 100_000, 200_000, 100_000),
    { at: 100_001, capped: false },
    "a cold ladder whose bar equals the line moves over it too");
  assert.deepEqual(t1FireTargetOf(120_000, 40_000, 200_000, 80_000),
    { at: 139_999, capped: true },
    "the 70% stop cap still names the last reading under it");
});

test("ISSUE-1431: the trigger does not fire at the line, and fires one token over", () => {
  const trigger = primed(40_000, 60_000);
  assert.deepEqual(trigger.observeTier(100_000),
    { fired: false, tier: null, reason: "stood-down" },
    "a reading exactly on the 100,000 line fires nothing");
  assert.equal(trigger.snapshot().lastFireUsage, 60_000,
    "the stood-down line consumes no baseline");
  const fired = trigger.observeTier(100_001);
  assert.equal(fired.fired, true, "one token over the line fires");
  assert.equal(fired.tier, "t1");
  assert.equal(fired.reason, "t1", "the ordinary growth route, not the equality route");
  assert.equal(trigger.snapshot().lastFireUsage, 100_001,
    "the fired reading is the new baseline");
});

test("ISSUE-1431: the cold bar-on-line ladder waits for line + 1 too", () => {
  const trigger = primed(100_000, null);
  assert.deepEqual(trigger.observeTier(100_000),
    { fired: false, tier: null, reason: "no-growth" },
    "the cold point is the bar, and the bar sits on the line");
  assert.equal(trigger.observeTier(100_001).fired, true,
    "one token over the line fires the cold ladder");
});

test("ISSUE-1431: the 70% stop line is exclusive; the equality case fires under it", () => {
  assert.deepEqual(t1FireTargetOf(40_000, 100_000, 200_000, 100_000),
    { at: 139_999, capped: true });
  const trigger = primed(100_000, 40_000);
  trigger.setHostPointTokens(160_000);
  assert.deepEqual(trigger.observeTier(140_000),
    { fired: false, tier: null, reason: "stood-down" },
    "a reading exactly on the 70% line fires nothing while the host point is ahead");
  const fired = trigger.observeTier(139_999);
  assert.equal(fired.fired, true, "the last reading under the stop line fires");
  assert.equal(fired.reason, "t1-tier-line", "the bar-is-line equality route");
  assert.equal(trigger.snapshot().lastFireUsage, 139_999);
  const blind = primed(100_000, 40_000);
  assert.deepEqual(blind.observeTier(140_000),
    { fired: true, tier: "t1", reason: "t1" },
    "with no host point the reading at the line takes the turn");
});

runSuite("packages/core/test/t1-fire-over-line.test.ts");

