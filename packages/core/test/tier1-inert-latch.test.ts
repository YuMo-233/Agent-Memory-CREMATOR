
import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import {
  DEFAULT_TIERED_COMPACTION,
  PruneWindowTrigger,
  skipThresholdOf,
  t1FireTargetOf,
  t1StoodDownOf,
  type PruneWindowTriggerState,
  type TieredCompactionConfig,
} from "../src/index.js";

const TIERED: TieredCompactionConfig = {
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.2,
  tierLineRatio: 0.2,
};

const POLICY = Object.freeze({
  enabled: true,
  t1Tokens: 24_000,
  t2PostPassRatio: 0.2,
  tierLineRatio: 0.2,
  stopAutoTriggerNearCompaction: true,
});

const STORED = Object.freeze({
  lastFireUsage: 73_871,
  belowSinceFire: false,
  baselinePending: false,
  baselineReason: null,
  t1Count: 0,
  t2Count: 0,
  t1Failed45: false,
  t2Queued: false,
  rebuildBaseline: true,
  scale: "host" as const,
  windowTokens: 200_000,
});

const READINGS = [73_871, 80_000, 96_298, 99_629, 131_231, 132_850, 133_419];

function mounted(): PruneWindowTrigger {
  const trigger = new PruneWindowTrigger(200_000, null, TIERED);
  trigger.applySessionPolicy(POLICY);
  trigger.restore(STORED);
  return trigger;
}

function feed(trigger: PruneWindowTrigger, label: string) {
  const rows = READINGS.map(reading => {
    const decision = trigger.observeTier(reading, { billed: true });
    const latch = trigger.snapshot();
    const row = `${label} reading=${reading} reason=${decision.reason}`
      + ` fired=${String(decision.fired)} baseline=${String(latch.lastFireUsage)}`
      + ` belowSinceFire=${String(latch.belowSinceFire)} t2Queued=${String(latch.t2Queued)}`
      + ` stoodDown=${String(trigger.t1StoodDown)}`;
    console.log(row);
    return decision;
  });
  return rows;
}

runSuite(import.meta.filename);

test("the restored latch alone fires at baseline + bar: 73,871 + 24,000 = 97,871", () => {
  const trigger = mounted();
  assert.equal(trigger.threshold, 24_000);
  assert.equal(trigger.skipThreshold, 140_000);
  assert.equal(trigger.postPassStopLine, 40_001);
  assert.equal(trigger.t1StoodDown, false);
  const decisions = feed(trigger, "restore-only");
  assert.deepEqual(decisions.map(d => d.fired),
    [false, false, false, true, true, false, false]);
  assert.equal(decisions[3]?.reason, "t1");
});

test("an ordinary pass leaves a reading, not a verdict: the ladder stays armed", () => {
  const trigger = mounted();
  trigger.notePassCompleted();
  const baseline = trigger.observeTier(73_871, { billed: true });
  assert.equal(baseline.reason, "baseline");
  assert.equal(trigger.t1StoodDown, false, "no verdict rides an ordinary pass");
  assert.equal(trigger.snapshot().t1Failed45, false);
  const decisions = feed(trigger, "pass-baseline");
  assert.deepEqual(decisions.map(d => d.fired),
    [false, false, false, true, true, false, false]);
  assert.equal(decisions[3]?.reason, "t1");
});

test("a post-t1 result over the line still stands down and still queues the fold", () => {
  const trigger = mounted();
  trigger.noteT1Completed();
  const baseline = trigger.observeTier(73_871, { billed: true });
  assert.equal(baseline.reason, "baseline");
  assert.equal(trigger.t1StoodDown, true, "the pass's own result is over the line");
  assert.equal(trigger.tierTwoQueued, true, "and the fold waits for the host point");
  assert.deepEqual(trigger.observeTier(99_629, { billed: true }),
    { fired: false, tier: null, reason: "queued-tier-2" });
  assert.equal(trigger.observeTier(131_231, { billed: true }).fired, false);
});

test("a post-t1 result under the line clears the verdict and the queue", () => {
  const trigger = mounted();
  trigger.noteT1Completed();
  trigger.observeTier(73_871, { billed: true });
  assert.equal(trigger.tierTwoQueued, true);
  trigger.noteT1Completed();
  const cleared = trigger.observeTier(23_999, { billed: true });
  assert.equal(cleared.reason, "baseline");
  assert.equal(trigger.t1StoodDown, false, "a result under the line releases the hold");
  assert.equal(trigger.snapshot().t2Queued, false);
  assert.deepEqual(trigger.observeTier(47_999, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" });
});

test("both verdict marks ride the snapshot: a restart answers what the running latch answered", () => {
  const live = mounted();
  live.noteColdBoundary();
  assert.equal(live.observeTier(80_000, { billed: true }).reason, "baseline");
  assert.equal(live.t1StoodDown, false);
  const saved = live.snapshot();
  assert.equal(saved.baselineFromCompaction, true, "the exemption is in the file");
  const restored = new PruneWindowTrigger(200_000, null, TIERED);
  restored.applySessionPolicy(POLICY);
  restored.restore(saved);
  assert.equal(restored.t1StoodDown, false);
  assert.deepEqual(restored.observeTier(104_000, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" }, "80,000 + 24,000, as before the restart");
  const { baselineFromCompaction: exemption, ...restOfFile } = saved;
  assert.equal(exemption, true, "the live latch's own file carries the exemption");
  const judged: PruneWindowTriggerState = { ...restOfFile, baselineOverPassLine: true };
  assert.equal(judged.lastFireUsage, 80_000, "the same baseline, judged instead");
  const down = new PruneWindowTrigger(200_000, null, TIERED);
  down.applySessionPolicy(POLICY);
  down.restore(judged);
  assert.equal(down.t1StoodDown, true);
  const exempt = new PruneWindowTrigger(200_000, null, TIERED);
  exempt.applySessionPolicy(POLICY);
  exempt.restore({ ...judged, baselineFromCompaction: true });
  assert.equal(exempt.observeTier(104_000, { billed: true }).fired, true);
});

test("a resolved-window change re-arms, and the change step itself fires nothing", () => {
  const trigger = new PruneWindowTrigger(500_000, null, TIERED);
  trigger.applySessionPolicy({ ...POLICY, t1Tokens: 60_000 });
  trigger.noteT1Completed();
  assert.equal(trigger.observeTier(120_000, { billed: true }).reason, "baseline");
  assert.equal(trigger.t1StoodDown, true);
  assert.equal(trigger.postPassStopLine, 100_001);
  trigger.setWindowTokens(200_000);
  trigger.applySessionPolicy(POLICY);
  trigger.noteColdBoundary();
  assert.equal(trigger.postPassStopLine, 40_001);
  assert.equal(trigger.t1StoodDown, false,
    "a verdict measured on the old window does not silence the new one");
  assert.equal(trigger.observeTier(100_000, { billed: true }).reason, "baseline");
  assert.deepEqual(trigger.observeTier(124_000, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" }, "100,000 + 24,000, once");
});

test("single-tier: a window drop re-arms instead of re-judging the pass that left the baseline", () => {
  const trigger = new PruneWindowTrigger(500_000, 10_000);
  trigger.notePassCompleted();
  assert.equal(trigger.observeTier(300_000).reason, "baseline");
  assert.equal(trigger.t1StoodDown, true, "the pass left 300,000 over the 275,001 line");
  trigger.setWindowTokens(200_000);
  trigger.noteColdBoundary();
  assert.equal(trigger.t1StoodDown, false);
  assert.equal(trigger.observeTier(120_000).reason, "baseline");
  assert.deepEqual(trigger.observeTier(130_000), { fired: true, tier: "t1", reason: "t1" });
});

test("ISSUE-1424: single tier writes its stand-down verdict, so a restart answers what the running latch answered", () => {
  const live = new PruneWindowTrigger(200_000, 10_000);
  assert.deepEqual(live.observeTier(120_000), { fired: true, tier: "t1", reason: "t1" });
  live.notePassCompleted();
  assert.equal(live.observeTier(115_000).reason, "baseline");
  assert.equal(live.t1StoodDown, true, "115,000 is over the 110,001 line");
  assert.equal(live.t1Held, true);
  assert.deepEqual(live.observeTier(139_999),
    { fired: false, tier: null, reason: "stood-down" },
    "the running latch stands down at the reading just under the stop line");

  const saved = live.snapshot();
  assert.equal(saved.baselineOverPassLine, true, "the verdict rides the snapshot");
  assert.equal(saved.baselineFromCompaction ?? false, false, "and no exemption");
  const restored = new PruneWindowTrigger(200_000, 10_000);
  restored.restore(saved);
  assert.equal(restored.t1StoodDown, true);
  assert.equal(restored.t1Held, true);
  assert.deepEqual(restored.observeTier(139_999),
    { fired: false, tier: null, reason: "stood-down" },
    "the restart stands down where the running latch did");

  const pending = new PruneWindowTrigger(200_000, 10_000);
  pending.observeTier(120_000);
  pending.notePassCompleted();
  const atPass = pending.snapshot();
  assert.equal(atPass.baselineReason, "pass", "the pending pass's reason is in the file");
  const resumed = new PruneWindowTrigger(200_000, 10_000);
  resumed.restore(atPass);
  assert.equal(resumed.observeTier(115_000).reason, "baseline");
  assert.equal(resumed.t1StoodDown, true,
    "the restored reading is the pass's result, over the line");
  assert.deepEqual(resumed.observeTier(139_999),
    { fired: false, tier: null, reason: "stood-down" });
});

test("a cold boundary clears the shown stand-down with the rest of the latch", () => {
  const trigger = mounted();
  trigger.noteT1Completed();
  trigger.observeTier(73_871, { billed: true });
  assert.equal(trigger.t1StoodDown, true);
  trigger.noteColdBoundary();
  assert.equal(trigger.t1StoodDown, false,
    "cold-armed is what the latch is, so that is what it shows");
  assert.equal(trigger.observeTier(90_000, { billed: true }).reason, "baseline");
  assert.deepEqual(trigger.observeTier(114_000, { billed: true }),
    { fired: true, tier: "t1", reason: "t1" }, "90,000 + 24,000, as the cold boundary promised");
});

test("a drawn fire target is reachable, even when baseline + bar passes the stop line", () => {
  const cases: readonly (readonly [number, number, number])[] = [
    [200_000, 100_000, 40_000],
    [200_000, 100_000, 60_000],
    [200_000, 100_000, 139_999],
    [400_000, 250_000, 40_000],
    [333_333, 220_000, 40_000],
  ];
  for (const [window, bar, baseline] of cases) {
    const trigger = new PruneWindowTrigger(window, bar);
    trigger.restore({
      lastFireUsage: baseline, belowSinceFire: false, baselinePending: false,
      t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
    });
    const target = t1FireTargetOf(baseline, bar, window);
    assert.ok(target !== null);
    const stop = skipThresholdOf(window)!;
    assert.ok(target.at < stop,
      `window ${window}, bar ${bar}, baseline ${baseline}: the drawn ${target.at} is under the ${stop} line`);
    assert.deepEqual(trigger.observeTier(target.at), { fired: true, tier: "t1", reason: "t1" },
      `window ${window}, bar ${bar}, baseline ${baseline}: the drawn ${target.at} fires`);
  }
});

test("setWindowTokens alone re-judges nothing: the mount decides when a window re-arms", () => {
  const trigger = new PruneWindowTrigger(500_000, null, TIERED);
  trigger.applySessionPolicy({ ...POLICY, t1Tokens: 60_000 });
  trigger.notePassCompleted();
  trigger.observeTier(73_871, { billed: true });
  assert.equal(trigger.t1StoodDown, false, "73,871 is under the 500,000 line, 100,001");
  const before = trigger.snapshot();
  trigger.setWindowTokens(200_000);
  assert.deepEqual(trigger.snapshot(), before, "the latch is untouched");
  trigger.applySessionPolicy(POLICY);
  assert.equal(trigger.postPassStopLine, 40_001);
  assert.equal(trigger.observeTier(97_871, { billed: true }).fired, true);
});

