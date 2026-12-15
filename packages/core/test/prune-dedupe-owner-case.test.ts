import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { planDedupe } from "../src/prune/dedupe/index.js";
import type { DedupeClasses, DedupePlan } from "../src/prune/dedupe/types.js";
import type {
  PathEvidence, ToolEvidence, ToolResultNode, TranscriptNode,
} from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";


const encoder = new TextEncoder();
const SESSION = "session-dedupe-owner-case";
const ON: DedupeClasses = { supersededByReread: true };
const OFF: DedupeClasses = {};

type RowCase = readonly [name: string, run: (row: string) => void];

function eachRow(cases: readonly RowCase[]): void {
  for (const [name, run] of cases) {
    try {
      run(name);
    } catch (error) {
      throw new Error(`row: ${name} failed`, { cause: error });
    }
  }
}

function evidenceOf(
  kind: ToolEvidence["kind"], target: string | null, paths: readonly PathEvidence[],
): ToolEvidence {
  return {
    kind,
    target: target === null ? null : { key: target, label: target },
    paths,
    source: { nodeId: "", sha256: "", byteLength: 0 },
    sourceRecallId: null,
  };
}

function observed(pathKey: string, options: {
  readonly outcome?: PathEvidence["outcome"];
  readonly coverage?: "full" | "partial";
} = {}): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 3,
    byteLength: 8, outcome: options.outcome ?? "hit",
    ...(options.coverage === undefined ? {} : { coverage: options.coverage }) };
}

function resultNode(options: {
  readonly id: string;
  readonly step: number;
  readonly kind: ToolEvidence["kind"];
  readonly target: string | null;
  readonly paths: readonly PathEvidence[];
  readonly text?: string;
}): ToolResultNode {
  const bytes = encoder.encode(options.text ?? "body\n");
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id: options.id, turnOrdinal: 1, stepOrdinal: options.step,
    bytes, sha256, byteLength: bytes.length, callId: `call-${options.id}`,
    embeddedRecords: [],
    evidence: {
      ...evidenceOf(options.kind, options.target, options.paths),
      source: { nodeId: options.id, sha256, byteLength: bytes.length },
    },
  };
}

function readNode(options: {
  readonly id: string;
  readonly step: number;
  readonly path: string;
  readonly text?: string;
  readonly coverage?: "full" | "partial";
}): ToolResultNode {
  return resultNode({
    id: options.id, step: options.step, kind: "read", target: options.path,
    text: options.text ?? `${options.path} body\n`,
    paths: [observed(options.path, { coverage: options.coverage ?? "full" })],
  });
}

function rewriteNode(options: {
  readonly id: string;
  readonly step: number;
  readonly path: string;
  readonly shape: "edit" | "apply_patch" | "write";
}): ToolResultNode {
  return resultNode({
    id: options.id, step: options.step, kind: "write", target: options.path,
    text: `${options.shape} ok\n`,
    paths: [observed(options.path, { outcome: "unknown" })],
  });
}

function shellNode(options: { readonly id: string; readonly step: number }): ToolResultNode {
  return resultNode({
    id: options.id, step: options.step, kind: "other", target: null, paths: [],
    text: "sed -n 1,3p src/a.ts\n",
  });
}

function unitsOf(nodes: readonly TranscriptNode[]): readonly ProcessingUnit[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  return nodes.flatMap(node => tracker.unitsFor(node));
}

function planOf(nodes: readonly TranscriptNode[], classes: DedupeClasses = ON): DedupePlan {
  return planDedupe({ units: unitsOf(nodes), nodes, classes });
}


test("a later partial rewrite of a read file plans no removal", () => {
  eachRow([
    ["a whole-file write of the same path removes nothing", row => {
      const nodes = [
        readNode({ id: "r1", step: 1, path: "src/a.ts", text: "alpha\nbeta\n" }),
        rewriteNode({ id: "w1", step: 2, path: "src/a.ts", shape: "write" }),
      ];
      assert.deepEqual(planOf(nodes).removals, [],
        `row: ${row} — a write is not a read, so it leaves no witness for a burn`);
    }],
    ["an edit carrying old_string and new_string removes nothing", row => {
      const nodes = [
        readNode({ id: "r1", step: 1, path: "src/a.ts", text: "alpha\nbeta\ngamma\n" }),
        rewriteNode({ id: "e1", step: 2, path: "src/a.ts", shape: "edit" }),
      ];
      assert.deepEqual(planOf(nodes).removals, [],
        `row: ${row} — the whole file the read holds is still the only copy of it`);
    }],
    ["an apply_patch of hunks removes nothing", row => {
      const nodes = [
        readNode({ id: "r1", step: 1, path: "src/a.ts", text: "alpha\nbeta\ngamma\n" }),
        rewriteNode({ id: "p1", step: 2, path: "src/a.ts", shape: "apply_patch" }),
      ];
      assert.deepEqual(planOf(nodes).removals, [],
        `row: ${row} — a hunk result carries the hunk, never the file`);
    }],
    ["a shell print of part of the file removes nothing", row => {
      const nodes = [
        readNode({ id: "r1", step: 1, path: "src/a.ts", text: "alpha\nbeta\n" }),
        shellNode({ id: "s1", step: 2 }),
      ];
      assert.deepEqual(planOf(nodes).removals, [],
        `row: ${row} — an other-kind result names no path and is never a witness`);
    }],
    ["a write of another path holding the same text removes nothing", row => {
      const nodes = [
        readNode({ id: "r1", step: 1, path: "src/a.ts", text: "alpha\n" }),
        rewriteNode({ id: "w2", step: 2, path: "src/b.ts", shape: "write" }),
      ];
      assert.deepEqual(planOf(nodes).removals, [],
        `row: ${row} — the identity key is the path the call named`);
    }],
  ]);
});


runSuite("packages/core/test/prune-dedupe-owner-case.test.ts");

