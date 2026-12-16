import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { SealRule } from "../src/rules/seal.js";
import type { Episode } from "../src/episodes/types.js";
import type { RuleContext } from "../src/rules/types.js";
import { episode, ruleContext, pathEvidence, ruleConfig } from "./rules-fixtures.js";

const rule = new SealRule();

type Fixture = Parameters<typeof ruleContext>[0];

const PLAN_ROWS: readonly {
  readonly name: string;
  readonly episodes: readonly Episode[];
  readonly fixture?: Omit<Fixture, "episodes">;
  readonly operations: readonly object[];
  readonly noteIds: readonly string[];
}[] = [
  {
    name: "one episode: one append, one negative fact, zero removals",
    episodes: [episode()],
    operations: [{
      kind: "seal", mode: "append", episodeId: "episode-1", removalId: null,
      noteId: "episode:episode-1",
    }],
    noteIds: ["episode:episode-1"],
  },
  {
    name: "misses seal beside unknown evidence without removing either result",
    episodes: [episode({
      memberNodeIds: ["result-1", "unknown-1"],
      unknownNodeIds: ["unknown-1"],
      paths: [pathEvidence(), pathEvidence({ displayPath: "unknown.ts", outcome: "unknown" })],
    })],
    operations: [{
      kind: "seal", mode: "append", episodeId: "episode-1", removalId: null,
      noteId: "episode:episode-1",
    }],
    noteIds: ["episode:episode-1"],
  },
  {
    name: "all timely episodes share one plan while the late one is excluded",
    episodes: [
      episode({ id: "late", closedAtTurn: 1 }),
      episode({ id: "first" }),
      episode({ id: "second", closedAtTurn: 3 }),
    ],
    operations: [
      { kind: "seal", mode: "append", episodeId: "first", removalId: null, noteId: "episode:first" },
      { kind: "seal", mode: "append", episodeId: "second", removalId: null, noteId: "episode:second" },
    ],
    noteIds: ["episode:first", "episode:second"],
  },
];

test("append seal — one row per plan shape, a note and never a removal", () => {
  for (const row of PLAN_ROWS) {
    const context = ruleContext({ ...(row.fixture ?? {}), episodes: row.episodes });
    const before = structuredClone(context);
    const plan = rule.plan(context);
    assert.ok(plan !== null, `row: ${row.name} — no plan where a seal was due`);
    assert.equal(plan.ruleId, "seal", `row: ${row.name} — wrong rule id`);
    assert.equal(plan.baseRevision, "revision-1", `row: ${row.name} — wrong base revision`);
    assert.deepEqual(plan.removals, [], `row: ${row.name} — a seal removes nothing`);
    assert.deepEqual(plan.operations, row.operations, `row: ${row.name} — wrong seal operations`);
    assert.deepEqual(plan.notes.map(note => ({ id: note.id, kind: note.kind })),
      row.noteIds.map(id => ({ id, kind: "negative-fact" })),
      `row: ${row.name} — wrong negative facts`);
    assert.deepEqual(context, before, `row: ${row.name} — planning mutated the context`);
  }
});

interface SkipRow {
  readonly name: string;
  readonly episodes: readonly Episode[];
  readonly fixture?: Omit<Fixture, "episodes">;
}

const SKIP_ROWS: readonly SkipRow[] = [
  { name: "an episode with a hit", episodes: [episode({ hitNodeIds: ["hit-1"] })] },
  { name: "a hit in path evidence", episodes: [episode({ paths: [pathEvidence({ outcome: "hit" })] })] },
  { name: "an episode with zero misses",
    episodes: [episode({ missNodeIds: [], unknownNodeIds: ["result-1"] })] },
  { name: "an already sealed episode", episodes: [episode()],
    fixture: { sealedEpisodeIds: ["episode-1"] } },
  { name: "an open episode", episodes: [episode({
    status: "open", closedAtTurn: null, closedAtStep: null, closeReason: null })] },
  { name: "a closed episode with no closure turn", episodes: [episode({ closedAtTurn: null })] },
  { name: "an episode closing after the current turn", episodes: [episode({ closedAtTurn: 4 })] },
  { name: "an episode past the latency window", episodes: [episode({ closedAtTurn: 2 })],
    fixture: { snapshot: { currentTurnOrdinal: 4 } } },
];

const CAPABILITY_ROWS: readonly {
  readonly name: string;
  readonly capabilities: Partial<RuleContext["capabilities"]>;
}[] = [
  { name: "atRest false", capabilities: { atRest: false } },
  { name: "appendRecords false", capabilities: { appendRecords: false } },
];

test("zero-turn latency permits the closure turn and skips the next turn", () => {
  const fixture = {
    config: ruleConfig({ sealMaxLatencyTurns: 0 }),
    episodes: [episode({ closedAtTurn: 2 })],
  };
  assert.ok(rule.plan(ruleContext({ ...fixture, snapshot: { currentTurnOrdinal: 2 } })) !== null,
    "row: latency 0 at the closure turn — it must seal");
  assert.equal(rule.plan(ruleContext({ ...fixture, snapshot: { currentTurnOrdinal: 3 } })), null,
    "row: latency 0 one turn later — it must be skipped");
});

runSuite("packages/core/test/seal.test.ts");

