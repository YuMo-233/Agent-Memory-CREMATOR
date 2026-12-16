import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { PRUNE_ANCHOR_POSITION_A, PRUNE_ANCHOR_POSITION_B, buildPruneAnchor, isRefusedPruneAnchor, assignCallOrdinals } from "../src/prune/anchor.js";
import type { PruneAnchor, PruneAnchorNode } from "../src/prune/anchor.js";
import type { PathEvidence, ToolEvidence, ToolResultNode } from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";
import { buildPruneAnchors, pruneAnchorPositions } from "../src/prune/anchor-positions.js";
import { oneLineAnchors, quoteLineEndingAt } from "../src/rules/anchors.js";


const encoder = new TextEncoder();
const SESSION = "session-1";

function evidenceOf(
  kind: ToolEvidence["kind"],
  target: string | null = "config.ts",
  paths: readonly PathEvidence[] = [],
): ToolEvidence {
  return {
    kind,
    target: target === null ? null : { key: target, label: target },
    paths,
    source: { nodeId: "", sha256: "", byteLength: 0 },
    sourceRecallId: null,
  };
}

function nodeOf(
  id: string,
  text: string,
  evidence = evidenceOf("read"),
  stepOrdinal = 1,
): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidence, source: { nodeId: id, sha256, byteLength: bytes.length } },
  };
}

function unitOf(node: ToolResultNode): ProcessingUnit {
  const unit = new UnitTracker({ sessionId: SESSION, barBytes: 1 }).unitsFor(node)[0];
  assert.ok(unit, `expected a unit for ${node.id}`);
  return unit;
}

function anchorOf(node: ToolResultNode, patch: Partial<ProcessingUnit> = {}): PruneAnchor {
  const result = buildPruneAnchor(unitWith(unitOf(node), patch), node);
  assert.ok(!isRefusedPruneAnchor(result), `unexpected refusal: ${JSON.stringify(result)}`);
  return result;
}

function numberedLines(count: number, overrides: ReadonlyMap<number, string> = new Map()): string {
  return Array.from({ length: count },
    (_, index) => overrides.get(index + 1) ?? `row ${index + 1} alpha beta`).join("\n") + "\n";
}

const BLANK_LINE = " ".repeat("row 31 alpha beta".length);

function unitWith(unit: ProcessingUnit, patch: Partial<ProcessingUnit>): ProcessingUnit {
  return { ...unit, ...patch };
}

const codePoints = (value: string): string[] => Array.from(value);

function handBuilt(body: Uint8Array, id: string): { node: ToolResultNode; unit: ProcessingUnit } {
  const sha256 = sha256Sync(body);
  const node: ToolResultNode = {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal: 1, bytes: body, sha256,
    byteLength: body.byteLength, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidenceOf("read"), source: { nodeId: id, sha256, byteLength: body.byteLength } },
  };
  const unit: ProcessingUnit = {
    id: `unit:${id}`,
    nodeId: node.id,
    kind: "tool-result",
    source: { nodeId: node.id, sha256, byteLength: body.byteLength },
    path: null,
    span: { byteRange: { startByte: 0, endByteExclusive: body.byteLength }, lineRange: null },
    byteLength: body.byteLength,
  };
  return { node, unit };
}

test("the row carries the shared anchor format at the 0.3 and 0.7 byte shares", () => {
  assert.equal(PRUNE_ANCHOR_POSITION_A, 0.3);
  assert.equal(PRUNE_ANCHOR_POSITION_B, 0.7);
  const node = nodeOf("n", numberedLines(100));
  assert.equal(node.byteLength, 1792);
  assert.deepEqual(anchorOf(node).anchors, [
    'line 31 of 100 ends with "row 31 alpha beta"',
    'line 71 of 100 ends with "row 71 alpha beta"',
  ]);

  assert.deepEqual(
    anchorOf(nodeOf("lone", numberedLines(100, new Map([[31, BLANK_LINE]])))).anchors,
    [
      'line 30 of 100 ends with "row 30 alpha beta"',
      'line 71 of 100 ends with "row 71 alpha beta"',
    ],
    "row: a lone blank line falls back to the nearest earlier content line",
  );

  const band = new Map([[31, BLANK_LINE], [32, BLANK_LINE], [33, BLANK_LINE]]);
  assert.deepEqual(anchorOf(nodeOf("band", numberedLines(100, band))).anchors, [
    "lines 31–33 are blank",
    'line 71 of 100 ends with "row 71 alpha beta"',
  ], "row: a blank band is stated plainly");

  const moved = buildPruneAnchor(unitOf(node), node, { positionA: 0.05, positionB: 0.95 });
  assert.ok(!isRefusedPruneAnchor(moved));
  assert.deepEqual(moved.anchors, [
    'line 6 of 100 ends with "row 6 alpha beta"',
    'line 96 of 100 ends with "row 96 alpha beta"',
  ], "row: a moved share moves the anchor");

  const crlf = Array.from({ length: 100 }, (_, i) => `row ${i + 1} alpha beta\r`).join("\n") + "\n";
  const crlfAnchors = anchorOf(nodeOf("crlf", crlf)).anchors;
  assert.deepEqual(crlfAnchors, [
    'line 31 of 100 ends with "row 31 alpha beta"',
    'line 71 of 100 ends with "row 71 alpha beta"',
  ], "row: a CRLF unit quotes after the CR is trimmed");
  assert.equal(crlfAnchors.some(anchor => anchor.includes("\r")), false,
    "row: a CRLF unit — no CR survives into the row");

  const hugeLine = `${"word ".repeat(12).trim()}\n`;
  const huge = nodeOf("huge", hugeLine.repeat(2000));
  const hugeAnchors = anchorOf(huge).anchors;
  assert.equal(hugeAnchors.length, 2, "row: a huge unit ships two anchors");
  for (const anchor of hugeAnchors) {
    assert.match(anchor, /^line \d+ of 2000 ends with "word word word word word word"$/u,
      `row: a huge unit — got ${anchor}`);
    assert.ok(anchor.length < 80, `row: a huge unit — an anchor is short: ${anchor}`);
  }
  const hugePositions = pruneAnchorPositions(huge.bytes);
  assert.equal(hugePositions.length, 2);
  assert.ok((hugePositions[1] ?? 0) - (hugePositions[0] ?? 0) > 500,
    "row: a huge unit — the two shares are far apart");
});

test("the kind and path come from the node's evidence, and callFacts only fill a blank", () => {
  const searchNode = nodeOf("n", "anything\n", evidenceOf("search", "needle"));
  const searchAnchor = anchorOf(searchNode);
  assert.deepEqual(Object.keys(searchAnchor).sort(), ["anchors", "callOrdinal", "kind", "path"],
    "row: no callFacts — the row is exactly four keys");
  assert.equal(searchAnchor.kind, "search", "row: no callFacts — kind is the node's");
  assert.equal(searchAnchor.path, "needle", "row: no callFacts — path is the node's target");

  const globAnchor = anchorOf(nodeOf("n", "anything\n", evidenceOf("glob", null)));
  assert.ok(!("path" in globAnchor), "row: no target — no path key");
  assert.deepEqual(globAnchor, {
    kind: "glob", callOrdinal: 1, anchors: ['line 1 of 1 ends with "anything"'],
  }, "row: no target — the row omits path entirely");

  const expected = ['line 1 of 1 ends with "anything"'];
  const node = nodeOf("n", "anything\n", evidenceOf("search", "needle"));
  assert.deepEqual(buildPruneAnchor(unitOf(node), node, { callFacts: { toolName: "Grep" } }), {
    kind: "Grep", path: "needle", callOrdinal: 1, anchors: expected,
  }, "row: callFacts toolName wins, the path stays the node's");
  assert.deepEqual(buildPruneAnchor(unitOf(node), node, { callFacts: { targetPath: "src/a.ts" } }), {
    kind: "search", path: "src/a.ts", callOrdinal: 1, anchors: expected,
  }, "row: callFacts targetPath wins, the kind stays the node's");
  const blankNode = nodeOf("b", "x\n", evidenceOf("glob", null));
  assert.ok(!("path" in buildPruneAnchor(unitOf(blankNode), blankNode,
    { callFacts: { toolName: "  ", targetPath: "" } })), "row: a blank fact never becomes a path");
});

test("the ordinal disambiguates two byte-identical calls in one ask", () => {
  const first = nodeOf("a", "same bytes\n", evidenceOf("read", "src/a.ts"), 1);
  const second = nodeOf("b", "same bytes\n", evidenceOf("read", "src/a.ts"), 2);
  const other = nodeOf("c", "other bytes\n", evidenceOf("read", "src/b.ts"), 3);
  const units = [first, second, other].map(unitOf);
  const ordinals = assignCallOrdinals(units, [first, second, other]);
  assert.equal(ordinals.get(units[0]!.id), 1);
  assert.equal(ordinals.get(units[1]!.id), 2);
  assert.equal(ordinals.get(units[2]!.id), 1);

  const rows = units.map((unit, index) => {
    const callOrdinal = ordinals.get(unit.id);
    assert.ok(callOrdinal !== undefined);
    return buildPruneAnchor(unit, [first, second, other][index], { callOrdinal });
  });
  assert.deepEqual(rows.map(row => row.callOrdinal), [1, 2, 1]);
  assert.equal(rows[0]?.kind, rows[1]?.kind);
  assert.equal((rows[0] as PruneAnchor).path, (rows[1] as PruneAnchor).path);
  assert.notDeepEqual(rows[0], rows[1]);
});



function scopeBodyOf(text: string): { node: PruneAnchorNode; unit: ProcessingUnit } {
  const body = encoder.encode(text);
  const sha256 = sha256Sync(body);
  const node: PruneAnchorNode = {
    id: "reasoning-1", turnOrdinal: 4, stepOrdinal: 13,
    bytes: body, sha256, byteLength: body.byteLength,
  };
  const unit: ProcessingUnit = {
    id: "unit:reasoning-1",
    nodeId: node.id,
    kind: "assistant-reasoning",
    source: { nodeId: node.id, sha256, byteLength: body.byteLength },
    path: null,
    span: {
      byteRange: { startByte: 0, endByteExclusive: body.byteLength },
      lineRange: { startLine: 1, endLineInclusive: 1 },
    },
    byteLength: body.byteLength,
  };
  return { node, unit };
}

runSuite("packages/core/test/prune-anchor.test.ts");

