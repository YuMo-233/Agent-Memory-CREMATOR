import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { RacoonsEngine } from "../src/engine/engine.js";
import { liveUnits, unitsFromWindow } from "../src/engine/protocol.js";
import { Guard } from "../src/guard/guard.js";
import type { ValidationCode, ValidationIssue, ValidationInput } from "../src/guard/types.js";
import type { Rule, RuleContext, RulePlan } from "../src/rules/types.js";
import type { UnitId } from "../src/types/identity.js";
import type {
       AssistantReasoningNode, MessageNode, MessageProvenance, RacoonsRecordNode,
       SessionSnapshot, ToolCallArgumentsNode, ToolResultNode, TranscriptNode,
} from "../src/types/transcript.js";
import { isCandidateNode, UnitTracker, unitIdFor } from "../src/units/tracker.js";
import { sha256Sync } from "../src/util/hash.js";
import { fixture, protocolFixture } from "./engine-fixtures.js";
import { entry, ledger, pruneEvent } from "./guard-fixtures.js";
import type { EngineInput } from "../src/engine/types.js";
import type { PrunePassApplication } from "../src/prune/pass-merge.js";


const encoder = new TextEncoder();
const SESSION = "session-scope";
const BAR = 8;

function toolResult(id: string, text: string, stepOrdinal = 1): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { kind: "read", target: null, source: { nodeId: id, sha256, byteLength: bytes.length },
      sourceRecallId: null,
      paths: [{ pathKey: `src/${id}.ts`, displayPath: `src/${id}.ts`, title: null,
        lineCount: 1, byteLength: bytes.length, outcome: "hit" }] },
  };
}

function messageOf(
  role: MessageNode["role"], id: string, text: string,
  fields: {
    readonly turnOrdinal?: number;
    readonly stepOrdinal?: number;
    readonly toolCallIds?: readonly string[];
    readonly provenance?: MessageProvenance;
  } = {},
): MessageNode {
  const bytes = encoder.encode(text);
  return {
    kind: "message", id, role, bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    turnOrdinal: fields.turnOrdinal ?? 1, stepOrdinal: fields.stepOrdinal ?? 0,
    toolCallIds: fields.toolCallIds ?? [],
    ...fields.provenance === undefined ? {} : { provenance: fields.provenance },
  };
}

function recordOf(id: string, text: string, stepOrdinal = 1): RacoonsRecordNode {
  const bytes = encoder.encode(text);
  return {
    kind: "racoons-record", id, recordId: id, bytes, sha256: sha256Sync(bytes),
    byteLength: bytes.length, turnOrdinal: 1, stepOrdinal,
  };
}

function argumentsOf(id: string, text: string, stepOrdinal = 1): ToolCallArgumentsNode {
  const bytes = encoder.encode(text);
  return {
    kind: "tool-call-arguments", id, bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    turnOrdinal: 1, stepOrdinal, callId: `call-${id}`, parentMessageNodeId: "assistant-calls",
  };
}

function reasoningOf(id: string, text: string, stepOrdinal = 1): AssistantReasoningNode {
  const bytes = encoder.encode(text);
  return {
    kind: "assistant-reasoning", id, bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    turnOrdinal: 1, stepOrdinal, parentMessageNodeId: "assistant-calls", blockOrdinals: [0],
  };
}

function scoped(nodes: readonly TranscriptNode[]): SessionSnapshot {
  const calls = nodes.flatMap(node => node.kind === "tool-result" ? [node.callId] : []);
  const prelude = calls.length === 0 ? []
    : [messageOf("assistant", "assistant-calls", "Requested the calls.",
      { toolCallIds: calls })];
  const ordered = [...prelude, ...nodes].sort((a, b) =>
    a.turnOrdinal - b.turnOrdinal || a.stepOrdinal - b.stepOrdinal);
  return {
    sessionId: SESSION, revision: "revision-scope", currentTurnOrdinal: 2,
    completedThroughTurnOrdinal: 1, currentStepOrdinal: 3, nodes: ordered,
    cache: { kind: "warm", watermarkNodeIndex: 0 }, retentionEvidence: [],
  };
}

function nonCandidateUnitId(node: MessageNode | RacoonsRecordNode): UnitId {
  return unitIdFor(SESSION,
    { nodeId: node.id, sha256: node.sha256, byteLength: node.bytes.length }, {
      byteRange: { startByte: 0, endByteExclusive: node.bytes.length },
      lineRange: { startLine: 1, endLineInclusive: 1 },
    });
}

function guard(): Guard {
  return new Guard({ ledger: ledger() });
}

function codesOf(issues: readonly ValidationIssue[]): readonly ValidationCode[] {
  return [...new Set(issues.map(issue => issue.code))];
}


const CANDIDATE_ROWS: readonly {
  name: string;
  node: () => TranscriptNode;
  candidate: boolean;
  check?: (node: TranscriptNode) => void;
}[] = [
  { name: "a tool-result", candidate: true,
    node: () => toolResult("result-1", "read body ".repeat(4), 2) },
  { name: "a system message", candidate: false,
    node: () => messageOf("system", "system-1", "system prompt ".repeat(4)) },
  { name: "a developer message", candidate: false,
    node: () => messageOf("developer", "developer-1", "developer text ".repeat(4)) },
  { name: "a user message", candidate: false,
    node: () => messageOf("user", "user-1", "explain the build ".repeat(8)) },
  { name: "an assistant message", candidate: false,
    node: () => messageOf("assistant", "assistant-1", "assistant output ".repeat(4)) },
  { name: "a RACOONS record", candidate: false,
    node: () => recordOf("record-1", "RACOONS receipt ".repeat(4)) },
  { name: "a typed user message and a harness message differ only in provenance",
    candidate: false,
    node: () => messageOf("user", "declared-1", "identical declared bytes ".repeat(4),
      { provenance: { sourceKind: "user" } }),
    check: node => {
      const harness = messageOf("user", "declared-1", "identical declared bytes ".repeat(4),
        { provenance: { sourceKind: "harness" } });
      assert.equal(node.sha256, harness.sha256,
        "row: identical bytes — the sha256 is the same");
      assert.notDeepEqual(node.kind === "message" ? node.provenance : undefined,
        harness.kind === "message" ? harness.provenance : undefined,
        "row: identical bytes — the provenance is what differs");
    } },
  { name: "a message with no provenance key",
    candidate: false,
    node: () => messageOf("user", "undeclared-1", "undeclared message ".repeat(4)),
    check: node => {
      assert.equal("provenance" in node, false,
        "row: undeclared — the key is absent, not `undefined`");
    } },
];

test("selection — a message and a RACOONS record mint no unit, at any bar", () => {
  const s = scoped(CANDIDATE_ROWS.map(row => row.node()));
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: BAR });
  const live = liveUnits(s, SESSION, BAR);
  for (const row of CANDIDATE_ROWS) {
    const node = row.node();
    const expected = row.candidate ? 1 : 0;
    assert.equal(isCandidateNode(node), row.candidate, `row: ${row.name} — the candidate predicate`);
    assert.equal(tracker.unitsFor(node).length, expected, `row: ${row.name} — units for the node`);
    assert.equal(tracker.units(s).filter(unit => unit.nodeId === node.id).length, expected,
      `row: ${row.name} — units in the snapshot`);
    assert.equal(live.some(unit => unit.nodeId === node.id), row.candidate,
      `row: ${row.name} — units in the live set`);
    assert.equal(new UnitTracker({ sessionId: SESSION, barBytes: 0 }).unitsFor(node).length, expected,
      `row: ${row.name} — units at bar zero`);
    row.check?.(node);
    if (!row.candidate) {
      assert.deepEqual(unitsFromWindow(s, SESSION, BAR,
        [nonCandidateUnitId(node as MessageNode | RacoonsRecordNode)]), [],
      `row: ${row.name} — a window naming its would-be id resolves nothing`);
    }
  }
  assert.deepEqual(live.map(unit => unit.nodeId), ["result-1"],
    "row: the live set is its toolcall results");
  assert.deepEqual(new UnitTracker({ sessionId: SESSION, barBytes: 0 }).units(scoped([
    messageOf("system", "system-1", "system prompt ".repeat(4)),
    toolResult("result-1", "read body ".repeat(4)),
  ])).map(unit => unit.nodeId), ["result-1"], "row: the same position, unlike scope");
});


const EXPANDED_ROWS: readonly {
  name: string;
  kind: "tool-call-arguments" | "assistant-reasoning";
  node: () => TranscriptNode;
}[] = [
  { name: "tool-call arguments", kind: "tool-call-arguments",
    node: () => argumentsOf("arguments-1", "argument body ".repeat(4), 2) },
  { name: "assistant reasoning", kind: "assistant-reasoning",
    node: () => reasoningOf("reasoning-1", "reasoning body ".repeat(4), 3) },
];

test("expanded scope — the two declared kinds are candidates, withheld, and in scopeNodes", () => {
  const result = toolResult("result-1", "read body ".repeat(4));
  const surface = scoped([result]);
  for (const row of EXPANDED_ROWS) {
    const node = row.node();
    const snapshot: SessionSnapshot = { ...surface, scopeNodes: [node] };
    assert.equal(isCandidateNode(node), true, `row: ${row.name} — the candidate predicate`);
    assert.equal(new UnitTracker({ sessionId: SESSION, barBytes: 0 }).unitsFor(node).length, 1,
      `row: ${row.name} — one unit at bar zero`);
    const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR }).units(snapshot);
    assert.deepEqual(units.map(unit => unit.nodeId), ["result-1", node.id],
      `row: ${row.name} — the surface list first, then the scope list`);
    assert.deepEqual(units.map(unit => unit.kind), ["tool-result", row.kind],
      `row: ${row.name} — the kinds are tagged`);
    assert.equal(units[1]?.apply, "withheld", `row: ${row.name} — its answer is withheld`);
    assert.deepEqual(liveUnits(snapshot, SESSION, BAR).map(unit => unit.nodeId), ["result-1"],
      `row: ${row.name} — the live lane is the surface-aligned list`);
  }
  const both: SessionSnapshot = { ...surface,
    scopeNodes: EXPANDED_ROWS.map(row => row.node()) };
  assert.deepEqual(new UnitTracker({ sessionId: SESSION, barBytes: BAR }).units(both)
    .map(unit => unit.nodeId), ["result-1", "arguments-1", "reasoning-1"],
  "row: both kinds — nodes then scopeNodes, transcript order");
  assert.equal(isCandidateNode(messageOf("assistant", "assistant-1", "assistant text ".repeat(8))),
    false, "row: both kinds — an assistant message is still not a candidate");
});


async function refusedAsRule(messageNode: MessageNode, row: string): Promise<void> {
  const f = await protocolFixture();
  const unitId = nonCandidateUnitId(messageNode);
  const rule: Rule = { id: "stale-read",
    plan: (context: RuleContext): RulePlan => ({
      ruleId: "stale-read", baseRevision: context.snapshot.revision,
      removals: [{ id: unitId, title: "agent output", sources: [{
        source: { nodeId: messageNode.id, sha256: messageNode.sha256,
          byteLength: messageNode.bytes.length },
        ranges: [{ startByte: 0, endByteExclusive: messageNode.bytes.length }],
      }] }],
      notes: [{ id: `receipt:${unitId}`, kind: "proof-receipt", proofKind: "stale-read",
        removalId: unitId, unitId, path: messageNode.id, ranges: [] }],
      operations: [{ kind: "proof", proofKind: "stale-read", removalId: unitId,
        unitId, noteId: `receipt:${unitId}` }],
    }) };
  const outcome = await (await RacoonsEngine.open({ ...f.options, rules: [rule] })).process(f.atRest);
  assert.equal(outcome.status, "rejected", `row: ${row} — the engine rejects the plan`);
  const validation = outcome.validation;
  if (validation === null || validation.ok) {
    assert.fail(`row: ${row} — the plan produced no refusal`);
    return;
  }
  const refusal = validation.issues.find(issue => issue.code === "proof-unproven");
  assert.ok(refusal !== undefined, `row: ${row} — expected proof-unproven, got ${
    JSON.stringify(validation.issues.map(i => i.code))}`);
  assert.ok(refusal.detail.includes("no unit the snapshot holds"), `row: ${row} — ${refusal.detail}`);
  assert.equal(f.port.requests.length, 0, `row: ${row} — the forged plan applied nothing`);
}

async function refusedAsPruneRemoval(role: MessageNode["role"], row: string): Promise<void> {
  const base = entry();
  const node = messageOf(role, `${role}-1`, "message body ".repeat(4));
  const s = scoped([node, toolResult("result-1", "read body ".repeat(4))]);
  assert.equal(liveUnits(s, SESSION, BAR).length, 1, `row: ${row} — the snapshot holds one candidate`);
  const value: ValidationInput = {
    input: pruneEvent([{ unitId: nonCandidateUnitId(node), action: "forgetall",
      summary: "agent output", answeredInRound: 1 }]),
    snapshot: s, capabilities: base.capabilities,
    config: { ...base.config, protocol: { ...base.config.protocol, barBytes: BAR } },
    plans: [], sealedEpisodeIds: [], nowMs: 10,
  };
  const validation = await guard().validate(value);
  assert.equal(validation.ok, false, `row: ${row} — the removal is refused`);
  if (validation.ok) return;
  assert.deepEqual(codesOf(validation.issues), ["unknown-unit"],
    `row: ${row} — ${JSON.stringify(validation.issues)}`);
}

async function refusedAsPrunePass(row: string): Promise<void> {
  const base = entry();
  const message = messageOf("assistant", "assistant-1", "agent output ".repeat(4));
  const record = recordOf("record-1", "RACOONS receipt ".repeat(4));
  const s = scoped([message, record, toolResult("result-1", "read body ".repeat(4))]);
  assert.equal(liveUnits(s, SESSION, BAR).length, 1, `row: ${row} — the snapshot holds one candidate`);
  const verdicts: PrunePassApplication = {
    removals: [message, record].map(node => ({
      unitId: nonCandidateUnitId(node), origin: "l2", action: "forgetall",
      summary: "junk", answeredInRound: 1,
    })),
    kept: [], refused: [], rejected: [],
  };
  const validation = await guard().validate({ ...base, snapshot: s,
    config: { ...base.config, protocol: { ...base.config.protocol, barBytes: BAR } },
    input: { kind: "prune", eventId: "prune-message", round: 1, verdicts, window: 1000 }, plans: [] });
  assert.equal(validation.ok, false, `row: ${row} — the pass is refused`);
  if (validation.ok) return;
  assert.deepEqual(codesOf(validation.issues), ["unknown-unit"],
    `row: ${row} — ${JSON.stringify(validation.issues)}`);
}


runSuite("packages/core/test/scope.test.ts");

