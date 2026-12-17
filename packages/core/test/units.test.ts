import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { ruleConfig } from "./rules-fixtures.js";
import { checkSources } from "../src/guard/checks-sources.js";
import { context } from "./guard-fixtures.js";
import type { ValidationInput } from "../src/guard/types.js";
import type { UnitId, SourceRef } from "../src/types/identity.js";
import type {
  AssistantReasoningNode, MessageNode, SessionSnapshot, ToolCallArgumentsNode,
  ToolResultNode,
} from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { labelIssue, normalizeLabel } from "../src/verdicts/labels.js";
import { WholeResultSegmenter } from "../src/units/segmenter.js";
import { UnitTracker, unitRemoval, unitIdFor } from "../src/units/tracker.js";
import type { UnitSpan } from "../src/units/types.js";
import { buildPruneAskRows, isPruneAskRowTableable, renderPruneAskRows } from "../src/prune/ask.js";

const encoder = new TextEncoder();

function nodeOf(text: string, overrides: Partial<ToolResultNode> = {}): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    id: "result-1", kind: "tool-result", turnOrdinal: 2, stepOrdinal: 3,
    bytes, sha256, byteLength: bytes.length, callId: "call-1",
    evidence: {
      kind: "read", target: null, source: { nodeId: "result-1", sha256, byteLength: bytes.length },
      sourceRecallId: null,
      paths: [{ pathKey: "src/example.ts", displayPath: "src/example.ts", title: null,
        lineCount: 3, byteLength: bytes.length, outcome: "hit" }],
    },
    embeddedRecords: [],
    ...overrides,
  };
}

function messageNode(): MessageNode {
  const bytes = encoder.encode("assistant bytes");
  return { id: "assistant-1", kind: "message", role: "assistant", turnOrdinal: 1,
    stepOrdinal: 1, bytes, sha256: sha256Sync(bytes), byteLength: bytes.length, toolCallIds: [] };
}

function argumentsNodeOf(text: string,
  overrides: Partial<ToolCallArgumentsNode> = {}): ToolCallArgumentsNode {
  const bytes = encoder.encode(text);
  return {
    id: "arguments-1", kind: "tool-call-arguments", turnOrdinal: 2, stepOrdinal: 3,
    bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    callId: "call-1", parentMessageNodeId: "assistant-1", ...overrides,
  };
}

function reasoningNodeOf(text: string,
  overrides: Partial<AssistantReasoningNode> = {}): AssistantReasoningNode {
  const bytes = encoder.encode(text);
  return {
    id: "reasoning-1", kind: "assistant-reasoning", turnOrdinal: 2, stepOrdinal: 3,
    bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    parentMessageNodeId: "assistant-1", blockOrdinals: [0], ...overrides,
  };
}

function sourceOf(node: { id: string; sha256: string; bytes: Uint8Array }): SourceRef {
  return { nodeId: node.id, sha256: node.sha256, byteLength: node.bytes.length };
}

function snapshotOf(nodes: readonly ToolResultNode[]): SessionSnapshot {
  return {
    sessionId: "session-1", revision: "revision-1", currentTurnOrdinal: 2,
    completedThroughTurnOrdinal: 1, currentStepOrdinal: 3,
    nodes: [messageNode(), ...nodes],
    cache: { kind: "warm", watermarkNodeIndex: 0 },
    retentionEvidence: [],
  };
}


const BAR_ROWS: readonly {
  name: string;
  text: string;
  bar: number;
  spans: readonly UnitSpan[];
  refusal?: RegExp;
}[] = [
  { name: "a node below the bar", text: "0123456789", bar: 11, spans: [] },
  { name: "a node exactly at the bar", text: "0123456789", bar: 10, spans: [{
    byteRange: { startByte: 0, endByteExclusive: 10 },
    lineRange: { startLine: 1, endLineInclusive: 1 },
  }] },
  { name: "a node above the bar", text: "one\ntwo\nthree\n", bar: 1, spans: [{
    byteRange: { startByte: 0, endByteExclusive: 14 },
    lineRange: { startLine: 1, endLineInclusive: 3 },
  }] },
  ...[-1, 1.5, NaN, Infinity].map(bar => ({
    name: `an invalid bar ${String(bar)}`, text: "0123456789", bar,
    spans: [] as readonly UnitSpan[], refusal: /Unit bar must be a non-negative safe integer/u,
  })),
];

test("the byte bar — one row per edge, and the tracker agrees", () => {
  for (const row of BAR_ROWS) {
    const node = nodeOf(row.text);
    if (row.refusal !== undefined) {
      assert.throws(() => new UnitTracker({ sessionId: "session-1", barBytes: row.bar }),
        row.refusal, `row: ${row.name} — the tracker refuses the bar by name`);
      continue;
    }
    const spans = new WholeResultSegmenter().split(node, row.bar);
    assert.deepEqual(spans, row.spans, `row: ${row.name} — the segmenter's spans`);
    const tracked = new UnitTracker({ sessionId: "session-1", barBytes: row.bar }).unitsFor(node);
    assert.equal(tracked.length, row.spans.length, `row: ${row.name} — the tracker's unit count`);
  }
});


const SPAN: UnitSpan = {
  byteRange: { startByte: 0, endByteExclusive: 4 },
  lineRange: { startLine: 1, endLineInclusive: 1 },
};

const IDENTITY_ROWS: readonly {
  name: string;
  same: boolean;
  ids: () => readonly [UnitId, UnitId];
}[] = [
  { name: "two snapshots of the same content", same: true, ids: () => {
    const first = new UnitTracker({ sessionId: "session-1", barBytes: 1 })
      .units(snapshotOf([nodeOf("alpha\nbeta\n")]));
    const second = new UnitTracker({ sessionId: "session-1", barBytes: 1 })
      .units(snapshotOf([nodeOf("alpha\nbeta\n")]));
    assert.equal(first.length, 1, "row: two snapshots of the same content — one unit in the first");
    assert.equal(second.length, 1, "row: two snapshots of the same content — one unit in the second");
    return [first[0]!.id, second[0]!.id];
  } },
  { name: "a changed node sha256", same: false, ids: () => [
    unitIdFor("session-1", sourceOf(nodeOf("abcd")), SPAN),
    unitIdFor("session-1",
      sourceOf({ ...nodeOf("abcd"), sha256: sha256Sync(encoder.encode("different")) }), SPAN),
  ] },
  { name: "a changed session", same: false, ids: () => [
    unitIdFor("session-1", sourceOf(nodeOf("abcd")), SPAN),
    unitIdFor("session-2", sourceOf(nodeOf("abcd")), SPAN),
  ] },
  { name: "a changed span", same: false, ids: () => [
    unitIdFor("session-1", sourceOf(nodeOf("abcd")), SPAN),
    unitIdFor("session-1", sourceOf(nodeOf("abcd")), {
      byteRange: { startByte: 0, endByteExclusive: 3 },
      lineRange: { startLine: 1, endLineInclusive: 1 },
    }),
  ] },
];

const SOURCE_ROWS: readonly {
  name: string;
  text: string;
  outcome: "hit" | "miss";
  path: string | null;
}[] = [
  { name: "a hit path", text: "alpha\nbeta\n", outcome: "hit", path: "src/example.ts" },
  { name: "no hit path", text: "alpha", outcome: "miss", path: null },
];

test("unit identity, source and removal — one row per input", () => {
  for (const row of IDENTITY_ROWS) {
    const [first, second] = row.ids();
    assert.match(first, /^unit:sha256:[0-9a-f]{64}$/u, `row: ${row.name} — the first id's shape`);
    assert.match(second, /^unit:sha256:[0-9a-f]{64}$/u, `row: ${row.name} — the second id's shape`);
    if (row.same) assert.equal(first, second, `row: ${row.name} — the id must not move`);
    else assert.notEqual(first, second, `row: ${row.name} — the id must move`);
  }

  for (const row of SOURCE_ROWS) {
    const plain = nodeOf(row.text);
    const node = nodeOf(row.text, { evidence: { ...plain.evidence,
      paths: [{ ...plain.evidence.paths[0]!, outcome: row.outcome }] } });
    const snapshot = snapshotOf([node]);
    const unit = new UnitTracker({ sessionId: snapshot.sessionId, barBytes: 1 }).unitsFor(node)[0];
    assert.ok(unit !== undefined, `row: ${row.name} — the node yields one unit`);
    if (unit === undefined) continue;
    assert.deepEqual(unit.source, {
      nodeId: node.id, sha256: node.sha256, byteLength: node.bytes.length,
    }, `row: ${row.name} — the unit carries the exact node source`);
    assert.equal(unit.byteLength, node.bytes.length, `row: ${row.name} — the unit's own byte length`);
    assert.equal(unit.path, row.path, `row: ${row.name} — the unit's path`);

    const removal = unitRemoval(unit);
    assert.equal(removal.id, unit.id, `row: ${row.name} — the removal keeps the unit id`);
    assert.equal(removal.title,
      row.path === null ? "not retained" : `not retained ${row.path}`,
      `row: ${row.name} — the removal title`);
    assert.deepEqual(removal.sources, [{
      source: { nodeId: node.id, sha256: node.sha256, byteLength: node.bytes.length },
      ranges: [{ startByte: 0, endByteExclusive: node.bytes.length }],
    }], `row: ${row.name} — the removal names the whole node`);
    assert.equal(removal.title.length > 0, true, `row: ${row.name} — the title is never empty`);

    const before = structuredClone(removal);
    const value: ValidationInput = {
      input: { kind: "at-rest", eventId: "event-1", reason: "revisit" },
      snapshot,
      capabilities: { mutateResult: true, rewriteHistory: false, atRest: true, liveTokens: false,
        log: true, appendRecords: true, rehydrateOnResume: false },
      config: ruleConfig(),
      plans: [{ ruleId: "verdict", baseRevision: snapshot.revision,
        removals: [removal], notes: [], operations: [] }],
      sealedEpisodeIds: [],
      nowMs: 10,
    };
    const c = context(value);
    checkSources(c, value.plans);
    assert.deepEqual(c.issues, [], `row: ${row.name} — checkSources accepts the removal`);
    assert.deepEqual(removal, before, `row: ${row.name} — checkSources leaves the removal unchanged`);
  }
});


const SCOPE_KINDS: readonly {
  name: string;
  kind: "tool-call-arguments" | "assistant-reasoning";
  node: (text: string) => ToolCallArgumentsNode | AssistantReasoningNode;
}[] = [
  { name: "tool-call arguments", kind: "tool-call-arguments", node: argumentsNodeOf },
  { name: "assistant reasoning", kind: "assistant-reasoning", node: reasoningNodeOf },
];

test("a removal receipt in call arguments mints no unit", () => {
  const recallId = `recall:sha256:${"a".repeat(64)}`;
  const shapes = [
    { name: "dsh rebuilt marker", text: JSON.stringify({ cremator: "removed", v: 1, recall: recallId }) },
    { name: "dsh legacy marker", text: JSON.stringify({ __cremator_removed: recallId }) },
    { name: "OpenCode receipt marker", text: JSON.stringify({
      racoonsReceipt: `[not retained] read (call #1) arguments · necromancy ${recallId}`,
    }) },
  ];
  const tracker = new UnitTracker({ sessionId: "session-1", barBytes: 1 });
  for (const shape of shapes) {
    assert.deepEqual(tracker.unitsFor(argumentsNodeOf(shape.text)), [], shape.name);
  }
});


test("expanded scope — same content keeps the id, a changed body moves it", () => {
  const tracker = new UnitTracker({ sessionId: "session-1", barBytes: 512 });
  for (const row of SCOPE_KINDS) {
    const text = "scope body ".repeat(60);
    const first = tracker.unitsFor(row.node(text))[0];
    const second = new UnitTracker({ sessionId: "session-1", barBytes: 512 })
      .unitsFor(row.node(text))[0];
    const changed = tracker.unitsFor(row.node(`${text}!`))[0];
    assert.ok(first !== undefined && second !== undefined && changed !== undefined,
      `row: ${row.name} — each body yields one unit`);
    if (first === undefined || second === undefined || changed === undefined) continue;
    assert.equal(first.id, second.id, `row: ${row.name} — the same content keeps the id`);
    assert.notEqual(first.id, changed.id, `row: ${row.name} — a changed body yields a new id`);
  }
});


const LABEL_ROWS: readonly {
  name: string;
  label: string;
  expect: "label-too-long" | null;
  normalizedLength: number;
}[] = [
  { name: "50 characters pass", label: "a".repeat(50), expect: null, normalizedLength: 50 },
  { name: "51 characters are refused", label: "a".repeat(51), expect: "label-too-long",
    normalizedLength: 51 },
  { name: "a trailing line break is trimmed and does not count", label: `${"a".repeat(50)}\n`,
    expect: null, normalizedLength: 50 },
  { name: "an internal line break becomes a space and counts",
    label: `${"a".repeat(50)}\n b`, expect: "label-too-long", normalizedLength: 53 },
];


runSuite("packages/core/test/units.test.ts");
