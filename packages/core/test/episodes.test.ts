import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { EpisodeTracker } from "../src/episodes/tracker.js";
import type { Episode, EpisodeDetectionInput } from "../src/episodes/types.js";
import { negativeFact } from "../src/rules/assets.js";
import { SealRule } from "../src/rules/seal.js";
import type { PathEvidence, ToolResultNode } from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { ruleContext } from "./rules-fixtures.js";

function path(pathKey: string, outcome: PathEvidence["outcome"] = "miss"): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 3, byteLength: 8, outcome };
}

function result(
  id: string, target: string | null, stepOrdinal: number,
  paths: readonly PathEvidence[], turnOrdinal = 1,
): ToolResultNode {
  const bytes = new TextEncoder().encode(`result ${id}\r\n`);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal, stepOrdinal, bytes, sha256,
    byteLength: bytes.byteLength, callId: `call-${id}`, embeddedRecords: [],
    evidence: {
      kind: "search", target: target === null ? null : { key: target, label: target },
      paths, source: { nodeId: id, sha256, byteLength: bytes.byteLength },
      sourceRecallId: null,
    },
  };
}

function input(
  results: readonly ToolResultNode[], currentStepOrdinal: number,
  completedThroughTurnOrdinal = 0,
): EpisodeDetectionInput {
  return { sessionId: "session-1", results, currentStepOrdinal, completedThroughTurnOrdinal };
}

function episodeAt(episodes: readonly Episode[], index = 0): Episode {
  const episode = episodes[index];
  assert.ok(episode, `missing episode at index ${index}`);
  return episode;
}

const turnEndOnly = (): EpisodeTracker => new EpisodeTracker({ noNewPathSteps: null });

interface CloseRow {
  readonly row: string;
  readonly threshold: number | null;
  readonly results: readonly ToolResultNode[];
  readonly currentStep: number;
  readonly completedThroughTurn: number;
  readonly reason: "path-idle" | "turn-end";
  readonly closedAtStep: number;
  readonly closedAtTurn: number;
}

const CLOSE_ROWS: readonly CloseRow[] = [
  {
    row: "a completed turn under a null threshold",
    threshold: null,
    results: [result("a1", "alpha", 1, [path("a.ts")]), result("a2", "alpha", 2, [path("a.ts")])],
    currentStep: 2, completedThroughTurn: 1,
    reason: "turn-end", closedAtStep: 2, closedAtTurn: 1,
  },
  {
    row: "path-idle closing exactly three steps past the last new path",
    threshold: 3,
    results: [result("a1", "alpha", 1, [path("a.ts")]), result("a2", "alpha", 3, [path("a.ts")])],
    currentStep: 4, completedThroughTurn: 0,
    reason: "path-idle", closedAtStep: 4, closedAtTurn: 1,
  },
  {
    row: "path-idle winning when both closure conditions apply at one observation",
    threshold: 3,
    results: [result("a1", "alpha", 1, [path("a.ts")])],
    currentStep: 4, completedThroughTurn: 1,
    reason: "path-idle", closedAtStep: 4, closedAtTurn: 1,
  },
];

test("every closure reason is pinned: path-idle wins, turn-end needs a completed turn, null sets no limit", () => {
  for (const row of CLOSE_ROWS) {
    const tracker = new EpisodeTracker({ noNewPathSteps: row.threshold });
    const closed = episodeAt(tracker.detect(input(row.results, row.currentStep, row.completedThroughTurn)));
    assert.equal(closed.closeReason, row.reason, `row: ${row.row} — the close reason drifted`);
    assert.equal(closed.status, "closed", `row: ${row.row} — the episode is not closed`);
    assert.equal(closed.closedAtStep, row.closedAtStep, `row: ${row.row} — closedAtStep drifted`);
    assert.equal(closed.closedAtTurn, row.closedAtTurn, `row: ${row.row} — closedAtTurn drifted`);
    assert.equal(closed.lastNewPathStep, 1, `row: ${row.row} — the last new path moved`);
  }

  const idle = CLOSE_ROWS[1];
  assert.ok(idle !== undefined, "row: a fixed point — the path-idle row is missing");
  const tracker = new EpisodeTracker({ noNewPathSteps: idle.threshold });
  assert.deepEqual(episodeAt(tracker.detect(input(idle.results, 20))),
    episodeAt(tracker.detect(input(idle.results, idle.currentStep))),
    "row: a fixed point — a later current step rewrote a closed episode");

  const turnRow = CLOSE_ROWS[0];
  assert.ok(turnRow !== undefined, "row: no idle limit — the turn-end row is missing");
  const open = episodeAt(turnEndOnly().detect(input(turnRow.results, 100)));
  assert.equal(open.status, "open", "row: no idle limit — a null threshold closed the episode");
  assert.equal(open.closedAtStep, null, "row: no idle limit — closedAtStep is not null");
  assert.equal(open.closedAtTurn, null, "row: no idle limit — closedAtTurn is not null");
  assert.equal(open.closeReason, null, "row: no idle limit — a close reason was set");
  assert.equal(open.lastNewPathStep, 1, "row: no idle limit — the last new path moved");
  const turned = episodeAt(turnEndOnly().detect(input(turnRow.results, 100, 1)));
  assert.equal(turned.id, open.id, "row: no idle limit — the turn-end close changed the episode id");
  assert.equal(turned.closeReason, "turn-end",
    "row: no idle limit — the completed turn did not close the episode that the step could not");

  const below = episodeAt(tracker.detect(input(idle.results, 3)));
  assert.equal(below.status, "open", "row: one step below — the episode closed early");
  assert.equal(below.closeReason, null, "row: one step below — a close reason was set");
});

interface EvidenceRow {
  readonly row: string;
  readonly results: readonly ToolResultNode[];
  readonly completedThroughTurn: number;
  readonly hit: readonly string[];
  readonly miss: readonly string[];
  readonly unknown: readonly string[];
}

const EVIDENCE_ROWS: readonly EvidenceRow[] = [
  {
    row: "unknown-only, empty, mixed and a single hit",
    results: [
      result("unknown", "alpha", 1, [path("a.ts", "unknown")]),
      result("mixed", "alpha", 2, [path("b.ts"), path("c.ts", "unknown")]),
      result("empty", "alpha", 3, []),
      result("miss", "alpha", 4, [path("d.ts"), path("e.ts")]),
      result("hit", "alpha", 5, [path("f.ts", "unknown"), path("g.ts", "hit")]),
    ],
    completedThroughTurn: 0,
    unknown: ["unknown", "mixed", "empty"], miss: ["miss"], hit: ["hit"],
  },
  {
    row: "a hit surviving later misses and unknown observations of the same path",
    results: [
      result("miss", "alpha", 1, [path("a.ts")]),
      result("hit", "alpha", 2, [path("a.ts", "hit")]),
      result("later-miss", "alpha", 3, [path("a.ts")]),
      result("unknown", "alpha", 4, [path("a.ts", "unknown")]),
    ],
    completedThroughTurn: 1,
    unknown: ["unknown"], miss: ["miss", "later-miss"], hit: ["hit"],
  },
];

test("forgetting the first member keeps the episode id and blocks a duplicate seal (ISSUE-335)", () => {
  const tracker = new EpisodeTracker({ noNewPathSteps: 3 });
  const a1 = result("a1", "alpha", 1, [path("a.ts")]);
  const a2 = result("a2", "alpha", 2, [path("a.ts")]);
  const whole = episodeAt(tracker.detect(input([a1, a2], 4)));
  assert.equal(whole.status, "closed", "the miss-only episode must close path-idle");
  assert.deepEqual(whole.memberNodeIds, ["a1", "a2"], "both members join one episode");

  const seal = new SealRule();
  const firstPlan = seal.plan(ruleContext({
    snapshot: { currentTurnOrdinal: 1 }, episodes: [whole], sealedEpisodeIds: [],
  }));
  assert.ok(firstPlan !== null, "the closed miss-only episode must seal");
  const sealedIds = [whole.id];

  const afterForget = episodeAt(tracker.detect(input([a2], 4)));
  assert.equal(afterForget.id, whole.id,
    "forgetting the first member re-keyed the episode");

  const reSeal = seal.plan(ruleContext({
    snapshot: { currentTurnOrdinal: 1 }, episodes: [afterForget], sealedEpisodeIds: sealedIds,
  }));
  assert.equal(reSeal, null,
    "the re-keyed episode bypassed the seal duplicate-check and re-sealed");
});

test("a late hit reconciles into the sealed episode; no false negative fact (ISSUE-329)", () => {
  const tracker = new EpisodeTracker({ noNewPathSteps: 3 });
  const miss = result("m1", "alpha", 1, [path("a.ts")]);
  const closed = episodeAt(tracker.detect(input([miss], 4, 1)));
  assert.equal(closed.status, "closed", "the miss-only episode must close");
  assert.deepEqual(closed.missNodeIds, ["m1"], "the episode is miss-only before the late hit");

  const seal = new SealRule();
  const committed = seal.plan(ruleContext({
    snapshot: { currentTurnOrdinal: 1 }, episodes: [closed], sealedEpisodeIds: [],
  }));
  assert.ok(committed !== null, "the closed miss-only episode seals");
  const sealedIds = [closed.id];

  const hit = result("h1", "alpha", 5, [path("a.ts", "hit")], 2);
  const after = tracker.detect(input([miss, hit], 5, 1));
  assert.equal(after.length, 1,
    "the late hit opened a separate episode instead of reconciling into the sealed one");
  const reconciled = episodeAt(after);
  assert.equal(reconciled.id, closed.id, "the reconciled episode kept the sealed id");
  assert.deepEqual(reconciled.memberNodeIds, ["m1", "h1"], "the late hit did not join the episode");
  assert.deepEqual(reconciled.hitNodeIds, ["h1"], "the sealed episode does not reflect the late hit");

  assert.equal(seal.plan(ruleContext({
    snapshot: { currentTurnOrdinal: 1 }, episodes: after, sealedEpisodeIds: [],
  })), null, "a false negative fact is still planned after the late hit");
  assert.equal(seal.plan(ruleContext({
    snapshot: { currentTurnOrdinal: 1 }, episodes: after, sealedEpisodeIds: sealedIds,
  })), null, "the committed seal was re-asserted after the late hit");
});

test("a path observed unknown then missed is a miss in the closed episode (ISSUE-1326)", () => {
  const closed = episodeAt(new EpisodeTracker({ noNewPathSteps: null }).detect(input([
    result("u1", "alpha", 1, [path("file.ts", "unknown")]),
    result("m1", "alpha", 2, [path("file.ts")]),
  ], 2, 1)));
  assert.equal(closed.status, "closed", "the completed turn closed the episode");
  assert.deepEqual(closed.paths, [path("file.ts")],
    "the later miss upgraded the path instead of leaving it unknown");
  assert.match(negativeFact({ target: closed.target.label, entries: closed.paths }),
    /not found in: file\.ts/, "the negative fact names the path that was checked");

  const hitWins = episodeAt(new EpisodeTracker({ noNewPathSteps: null }).detect(input([
    result("h1", "alpha", 1, [path("file.ts", "hit")]),
    result("m1", "alpha", 2, [path("file.ts")]),
  ], 2, 1)));
  assert.equal(hitWins.paths[0]?.outcome, "hit", "the later miss overwrote the hit");

  const unknownOnly = episodeAt(new EpisodeTracker({ noNewPathSteps: null }).detect(input([
    result("u1", "beta", 1, [path("file.ts", "unknown")]),
  ], 1, 1)));
  assert.equal(unknownOnly.paths[0]?.outcome, "unknown",
    "a path with only unknown evidence was listed as a miss");
});

runSuite("packages/core/test/episodes.test.ts");

