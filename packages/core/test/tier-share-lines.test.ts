
import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger } from "../src/prune/window-trigger.js";

const LADDER = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
});

test("the post-fold line is the first reading over the tier-3 share and nothing else", () => {
  const ladder = new PruneWindowTrigger(200_000, 100_000, LADDER);
  assert.equal(ladder.t3SoftLine, 140_001, "the first reading over 0.7 × 200,000");

  const lower = new PruneWindowTrigger(200_000, 100_000, { ...LADDER, tierLineRatio: 0.5 });
  assert.equal(lower.t3SoftLine, 100_001, "it follows the tier-3 share");

  const movedT2 = new PruneWindowTrigger(200_000, 100_000, { ...LADDER, t2PostPassRatio: 0.2 });
  assert.equal(movedT2.t3SoftLine, 140_001, "the tier-2 share never moves it");
  assert.equal(movedT2.t2SoftLine, 40_001,
    "and the tier-3 share never moves the tier-2 soft line");

  assert.equal(new PruneWindowTrigger(null, 100_000, LADDER).t3SoftLine, null,
    "no window, no line");
  assert.equal(new PruneWindowTrigger(200_000, 100_000, null).t3SoftLine, null,
    "no ladder, no line");
});

runSuite("packages/core/test/tier-share-lines.test.ts");

