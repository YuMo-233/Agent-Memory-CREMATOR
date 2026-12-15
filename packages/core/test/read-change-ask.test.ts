import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { DEFAULT_CONFIG } from "../src/config.js";
import { renderPruneAskTable } from "../src/prune/ask.js";
import { planPrunePass } from "../src/prune/pass.js";
import type { PrunePassPlan } from "../src/prune/pass.js";
import { createDefaultRules } from "../src/rules/defaults.js";
import type { RuleContext } from "../src/rules/types.js";
import type {
  PathEvidence, ToolEvidence, ToolResultNode, TranscriptNode,
} from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";


const encoder = new TextEncoder();
const SESSION = "session-read-change";
const PATH = "src/app.ts";

function observed(pathKey: string, coverage: "full" | "partial" | null,
  outcome: PathEvidence["outcome"] = "hit"): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 3, byteLength: 24, outcome,
    ...(coverage === null ? {} : { coverage }) };
}

function resultNode(options: {
  readonly id: string; readonly step: number; readonly kind: ToolEvidence["kind"];
  readonly target: string | null; readonly paths: readonly PathEvidence[]; readonly text?: string;
}): ToolResultNode {
  const bytes = encoder.encode(options.text ?? "export const answer = 42;\n");
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id: options.id, turnOrdinal: 1, stepOrdinal: options.step,
    bytes, sha256, byteLength: bytes.length, callId: `call-${options.id}`, embeddedRecords: [],
    evidence: {
      kind: options.kind,
      target: options.target === null ? null : { key: options.target, label: options.target },
      paths: options.paths,
      source: { nodeId: options.id, sha256, byteLength: bytes.length },
      sourceRecallId: null,
    },
  };
}

function readNode(id: string, step: number, options: { readonly path?: string;
  readonly text?: string } = {}): ToolResultNode {
  const path = options.path ?? PATH;
  return resultNode({ id, step, kind: "read", target: path,
    text: options.text ?? "export const answer = 42;\n",
    paths: [observed(path, "full")] });
}

function writeNode(id: string, step: number, options: { readonly path?: string } = {}): ToolResultNode {
  const path = options.path ?? PATH;
  return resultNode({ id, step, kind: "write", target: path, text: "written\n",
    paths: [observed(path, null, "unknown")] });
}

function unitsOf(nodes: readonly TranscriptNode[]): readonly ProcessingUnit[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 8 });
  return nodes.flatMap(node => tracker.unitsFor(node));
}

function planOf(nodes: readonly TranscriptNode[],
  classes: { readonly supersededByReread?: boolean } = {}): PrunePassPlan {
  return planPrunePass({
    units: unitsOf(nodes), nodes: nodes as readonly ToolResultNode[],
    episodes: [], classes, round: 1,
  });
}

function removedIds(plan: PrunePassPlan): readonly string[] {
  return [...plan.l1.removals.map(removal => removal.unitId),
    ...plan.dedupe.removals.map(removal => removal.unitId)];
}

function unitIdOf(nodes: readonly TranscriptNode[], nodeId: string): string {
  const unit = unitsOf(nodes).find(candidate => candidate.nodeId === nodeId);
  assert.ok(unit, `missing unit for ${nodeId}`);
  return unit.id;
}

test("a later write of any shape leaves the read in place and marked on the ask", () => {
  const shapes: readonly { readonly name: string; readonly id: string }[] = [
    { name: "an edit of a few lines", id: "edit-1" },
    { name: "an apply_patch of one hunk", id: "patch-1" },
    { name: "a whole-file write", id: "write-1" },
  ];
  for (const shape of shapes) {
    const nodes = [readNode("read-1", 1), writeNode(shape.id, 2)];
    const plan = planOf(nodes);
    assert.deepEqual(removedIds(plan), [], `row: ${shape.name} - nothing removes the read`);
    const row = plan.askRows.find(candidate => candidate.unit.nodeId === "read-1");
    assert.ok(row !== undefined, `row: ${shape.name} - the read is asked about`);
    assert.equal(row.changedSinceRead, true, `row: ${shape.name} - the row says the file changed`);
    const table = renderPruneAskTable(plan.tables[0]?.rows ?? []);
    assert.match(table, /\[file changed since this read\]/u,
      `row: ${shape.name} - the marker is in the table the model reads`);
  }
});

test("no shipped rule plans the read away at rest", () => {
  const rules = createDefaultRules(DEFAULT_CONFIG);
  assert.deepEqual(rules.map(rule => rule.id), ["seal", "verdict", "superseded-read"],
    "the default set holds no stale-read rule");
  assert.equal(rules.some(rule => rule.id === "stale-read"), false,
    "no shipped rule can plan a stale-read removal");
});

test("one file spelled two ways is one path for class 2 (ISSUE-1290)", () => {
  const displayOnly = resultNode({ id: "read-1", step: 1, kind: "read", target: PATH,
    text: "export const answer = 1;\n",
    paths: [{ pathKey: PATH, displayPath: "app.ts", title: null, lineCount: 3,
      byteLength: 24, outcome: "hit", coverage: "full" }] });
  const spelled = planOf([
    displayOnly,
    writeNode("write-1", 2, { path: "app.ts" }),
    readNode("read-2", 3, { text: "export const answer = 2;\n" }),
  ], { supersededByReread: true });
  const same = planOf([
    readNode("read-1", 1, { text: "export const answer = 1;\n" }),
    writeNode("write-1", 2, { path: PATH }),
    readNode("read-2", 3, { text: "export const answer = 2;\n" }),
  ], { supersededByReread: true });
  assert.deepEqual(spelled.dedupe.removals, same.dedupe.removals,
    "the two spellings plan the same thing: the write is seen either way");
  assert.deepEqual(spelled.dedupe.removals, [], "and what they plan is nothing");
});

runSuite("packages/core/test/read-change-ask.test.ts");

