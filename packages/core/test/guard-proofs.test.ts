import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { RacoonsConfig } from "../src/config.js";
import { buildCandidate } from "../src/guard/candidate.js";
import { checkInput } from "../src/guard/checks-input.js";
import { checkOperations } from "../src/guard/checks-operations.js";
import { checkOutput } from "../src/guard/checks-output.js";
import { checkProofs } from "../src/guard/checks-proofs.js";
import { checkSources, checkTranscript } from "../src/guard/checks-sources.js";
import { checkVerdicts } from "../src/guard/checks-verdicts.js";
import { Guard } from "../src/guard/guard.js";
import type { ValidationCode, ValidationInput, ValidationIssue } from "../src/guard/types.js";
import type { ProofKind, RulePlan } from "../src/rules/types.js";
import type {
  CapabilityFlags, MessageNode, PathEvidence, ToolResultNode, TranscriptNode,
} from "../src/types/transcript.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";
import { sha256Sync } from "../src/util/hash.js";
import { context, ledger } from "./guard-fixtures.js";


const encoder = new TextEncoder();
const sessionId = "session";
const barBytes = 8;
const path = "src/app.ts";
const body = "alpha line\nbeta line\n";

const config: RacoonsConfig = {
  thresholds: {
    capBytes: 8, capHeadBytes: null, episodeNoNewPathSteps: null,
    sealMaxLatencyTurns: 1,
  },
  freshZone: { maxNodes: null, maxBytes: null },
  sealMode: "append",
  protocol: {
    barBytes, minCutFreedBytes: 4096,
  },
};

function toolResult(options: {
  readonly id: string;
  readonly step: number;
  readonly text?: string;
  readonly kind: ToolResultNode["evidence"]["kind"];
  readonly pathKey?: string;
  readonly targetKey?: string | null;
  readonly coverage?: PathEvidence["coverage"];
  readonly outcome?: PathEvidence["outcome"];
  readonly callArguments?: string;
  readonly failed?: boolean;
}): ToolResultNode {
  const bytes = encoder.encode(options.text ?? body);
  const sha256 = sha256Sync(bytes);
  const pathKey = options.pathKey ?? path;
  const targetKey = options.targetKey === undefined ? pathKey : options.targetKey;
  return {
    id: options.id, kind: "tool-result", turnOrdinal: 1, stepOrdinal: options.step,
    bytes, sha256, byteLength: bytes.length, callId: `call-${options.id}`,
    ...(options.callArguments === undefined
      ? {} : { callArguments: encoder.encode(options.callArguments) }),
    evidence: {
      kind: options.kind,
      target: targetKey === null ? null : { key: targetKey, label: targetKey },
      source: { nodeId: options.id, sha256, byteLength: bytes.length },
      sourceRecallId: null,
      ...(options.failed === true ? { failed: true } : {}),
      paths: [{ pathKey, displayPath: pathKey, title: null, lineCount: 2,
        byteLength: bytes.length,
        outcome: options.outcome ?? (options.kind === "write" ? "unknown" : "hit"),
        ...(options.coverage === undefined ? {} : { coverage: options.coverage }) }],
    },
    embeddedRecords: [],
  };
}

function assistant(resultIds: readonly string[]): MessageNode {
  const bytes = encoder.encode("assistant bytes");
  return {
    id: "assistant", kind: "message", role: "assistant", bytes,
    sha256: sha256Sync(bytes), byteLength: bytes.length, turnOrdinal: 1, stepOrdinal: 0,
    toolCallIds: resultIds.map(id => `call-${id}`),
  };
}

function capabilities(revertHistory = true): CapabilityFlags {
  return {
    mutateResult: true, rewriteHistory: false, atRest: true, liveTokens: false,
    log: true, appendRecords: true, rehydrateOnResume: false, revertHistory,
  };
}

function snapshotOf(nodes: readonly TranscriptNode[]) {
  return {
    sessionId, revision: "revision-1", currentTurnOrdinal: 2, completedThroughTurnOrdinal: 1,
    currentStepOrdinal: nodes.length, nodes,
    cache: { kind: "warm" as const, watermarkNodeIndex: 0 }, retentionEvidence: [],
  };
}

function known<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

interface Scene {
  readonly nodes: readonly TranscriptNode[];
  readonly units: readonly ProcessingUnit[];
}

function scene(kind: "stale" | "superseded" | "none", options: {
  readonly laterBytes?: string;
} = {}): Scene {
  const read = toolResult({ id: "result-0", step: 1, kind: "read" });
  const later: TranscriptNode[] = [];
  if (kind === "stale") later.push(toolResult({ id: "result-1", step: 2, kind: "write" }));
  if (kind === "superseded") later.push(toolResult({ id: "result-1", step: 2, kind: "read",
    ...(options.laterBytes === undefined ? {} : { text: options.laterBytes }) }));
  const nodes: TranscriptNode[] = [assistant(["result-0", "result-1"]), read, ...later];
  const snapshot = snapshotOf(nodes);
  const units = new UnitTracker({ sessionId, barBytes }).units(snapshot);
  return { nodes, units };
}

function proofPlan(unit: ProcessingUnit, proofKind: ProofKind,
  overrides: Partial<RulePlan> = {}): RulePlan {
  return {
    ruleId: proofKind,
    baseRevision: "revision-1",
    removals: [{ id: unit.id, title: `stale ${path}`, sources: [{
      source: { ...unit.source }, ranges: [{ ...unit.span.byteRange }],
    }] }],
    notes: [{ id: `receipt:${unit.id}`, kind: "proof-receipt", proofKind,
      removalId: unit.id, unitId: unit.id, path: unit.path ?? unit.nodeId, ranges: [] }],
    operations: [{ kind: "proof", proofKind, removalId: unit.id, unitId: unit.id,
      noteId: `receipt:${unit.id}` }],
    ...overrides,
  };
}

function inputFor(scene: Scene, plans: readonly RulePlan[], overrides: Partial<ValidationInput> = {}): ValidationInput {
  return {
    input: { kind: "at-rest", eventId: "at-rest-event", reason: "step" },
    snapshot: snapshotOf(scene.nodes),
    capabilities: capabilities(),
    config,
    plans: plans.length === 0 ? [] : [...plans],
    sealedEpisodeIds: [],
    nowMs: 10,
    ...overrides,
  };
}

function runChecks(value: ValidationInput): readonly ValidationIssue[] {
  const c = context(value);
  const report = (code: ValidationCode, detail: string): void => {
    c.issues.push({ code, detail, nodeId: null, ruleId: null, operationIndex: null });
  };
  checkInput(value, report);
  checkTranscript(c);
  checkVerdicts(c, value.plans);
  checkSources(c, value.plans);
  checkOperations(c, value.plans);
  checkProofs(c, value.plans);
  return [...c.issues];
}

function codes(issues: readonly ValidationIssue[]): ValidationCode[] {
  return [...new Set(issues.map(issue => issue.code))];
}

function guard(): Guard {
  return new Guard({ ledger: ledger() });
}


test("a proved read applies as one checkpoint-revert, its shape taken from the fact", async () => {
  const stale = scene("stale");
  const staleUnit = known(stale.units[0], "unit");
  const value = inputFor(stale, [proofPlan(staleUnit, "stale-read")]);
  assert.deepEqual(runChecks(value), [], "row: stale-read — a proven stale read passes every check");
  const validation = await guard().validate(value);
  if (!validation.ok) assert.fail(JSON.stringify(validation.issues));
  assert.equal(validation.application.archives[0]?.ruleId, "stale-read", "row: stale-read — rule id");

  const superseded = scene("superseded");
  const supersededUnit = known(superseded.units[0], "unit");
  const second = inputFor(superseded, [proofPlan(supersededUnit, "superseded-read")]);
  assert.deepEqual(runChecks(second), [], "row: superseded-read — passes every check");
  const applied = await guard().validate(second);
  if (!applied.ok) assert.fail(JSON.stringify(applied.issues));
  assert.equal(applied.application.archives[0]?.operationKind, "proof", "row: superseded-read — op kind");
  assert.equal(applied.application.archives[0]?.ruleId, "superseded-read", "row: superseded-read — rule id");
});

test("a call echo applies only when the result restates its request and adds nothing", async () => {
  const todos = [{ content: "one", status: "pending" }];
  const echo = toolResult({
    id: "result-0", step: 1, kind: "other",
    text: JSON.stringify({ todos }),
    callArguments: JSON.stringify({ todos }),
  });
  const nodes: TranscriptNode[] = [assistant(["result-0"]), echo];
  const units = new UnitTracker({ sessionId, barBytes }).units(snapshotOf(nodes));
  const unit = known(units[0], "unit");

  const value = inputFor({ nodes, units }, [proofPlan(unit, "call-echo")]);
  assert.deepEqual(runChecks(value), [], "row: exact echo — passes every check");
  const validation = await guard().validate(value);
  if (!validation.ok) assert.fail(JSON.stringify(validation.issues));
  assert.equal(validation.application.mode, "revert", "row: exact echo — one checkpoint-revert");
  assert.equal(validation.application.archives[0]?.operationKind, "proof",
    "row: exact echo — a proof burn");
  assert.equal(validation.application.archives[0]?.ruleId, "call-echo",
    "row: exact echo — the class rule is the rule id");

  const withState = toolResult({
    id: "result-0", step: 1, kind: "other",
    text: JSON.stringify({ todos, oldTodos: [{ content: "yesterday" }] }),
    callArguments: JSON.stringify({ todos }),
  });
  const stateNodes: TranscriptNode[] = [assistant(["result-0"]), withState];
  const stateUnits = new UnitTracker({ sessionId, barBytes }).units(snapshotOf(stateNodes));
  const stateUnit = known(stateUnits[0], "unit");
  const issues = runChecks(inputFor({ nodes: stateNodes, units: stateUnits },
    [proofPlan(stateUnit, "call-echo")]));
  assert.deepEqual(codes(issues), ["proof-unproven"],
    "row: previous state — the only issue is the unproven proof");
  assert.ok(issues.some(issue => issue.detail.includes("argument echo")),
    "row: previous state — the refusal names the missing echo");

  const extra = toolResult({
    id: "result-0", step: 1, kind: "other",
    text: JSON.stringify({ todos: [...todos, { content: "two" }] }),
    callArguments: JSON.stringify({ todos }),
  });
  const extraNodes: TranscriptNode[] = [assistant(["result-0"]), extra];
  const extraUnits = new UnitTracker({ sessionId, barBytes }).units(snapshotOf(extraNodes));
  const extraIssues = runChecks(inputFor({ nodes: extraNodes, units: extraUnits },
    [proofPlan(known(extraUnits[0], "unit"), "call-echo")]));
  assert.deepEqual(codes(extraIssues), ["proof-unproven"],
    "row: added item — a different list does not prove the echo");
});


function samePathScene(options: {
  readonly coverage?: PathEvidence["coverage"];
  readonly outcome?: PathEvidence["outcome"];
  readonly kind?: ToolResultNode["evidence"]["kind"];
  readonly between?: readonly TranscriptNode[];
} = {}): Scene {
  const first = toolResult({ id: "result-0", step: 1, kind: options.kind ?? "read" });
  const later = toolResult({ id: "result-1", step: 3, kind: "read",
    text: "alpha line\nbeta line changed\n",
    ...(options.coverage === undefined ? {} : { coverage: options.coverage }),
    ...(options.outcome === undefined ? {} : { outcome: options.outcome }) });
  const nodes: TranscriptNode[] = [assistant(["result-0", "result-1", "result-2"]), first,
    ...(options.between ?? []), later];
  const snapshot = snapshotOf(nodes);
  const units = new UnitTracker({ sessionId, barBytes }).units(snapshot);
  return { nodes, units };
}

function receiptFor(unit: ProcessingUnit, proofKind: ProofKind): RulePlan {
  return proofPlan(unit, proofKind);
}

interface UnprovenRow {
  readonly name: string;
  readonly kind: ProofKind;
  readonly detail: string | null;
  readonly build: () => Scene;
  readonly subject: string;
  readonly armed?: (settled: Scene) => void;
}

const UNPROVEN_ROWS: readonly UnprovenRow[] = [
  {
    name: "stale-read with no later write at all",
    kind: "stale-read",
    detail: "No later write",
    build: () => scene("none"),
    subject: "result-0",
    armed: settled => assert.equal(settled.nodes.length, 2,
      "row: no later write — the snapshot holds only the read, so no write can witness it"),
  },
  {
    name: "stale-read whose only later write failed",
    kind: "stale-read",
    detail: "No later write",
    build: () => {
      const read = toolResult({ id: "result-0", step: 1, kind: "read" });
      const failedWrite = toolResult({ id: "result-1", step: 2, kind: "write", failed: true });
      const nodes: TranscriptNode[] = [assistant(["result-0", "result-1"]), read, failedWrite];
      const snapshot = snapshotOf(nodes);
      return { nodes, units: new UnitTracker({ sessionId, barBytes }).units(snapshot) };
    },
    subject: "result-0",
    armed: settled => {
      const later = settled.nodes[2];
      assert.equal(later?.kind === "tool-result" && later.evidence.kind, "write",
        "row: failed write — the later node is a write");
      assert.equal(later?.kind === "tool-result" && later.evidence.failed, true,
        "row: failed write — the host declared the failure");
    },
  },
  {
    name: "stale-read over a miss read, which holds no file bytes",
    kind: "stale-read",
    detail: "No later write",
    build: () => {
      const missRead = toolResult({ id: "result-0", step: 1, kind: "read", outcome: "miss" });
      const laterWrite = toolResult({ id: "result-1", step: 2, kind: "write" });
      const nodes: TranscriptNode[] = [assistant(["result-0", "result-1"]), missRead, laterWrite];
      const snapshot = snapshotOf(nodes);
      return { nodes, units: new UnitTracker({ sessionId, barBytes }).units(snapshot) };
    },
    subject: "result-0",
    armed: settled => {
      const read = settled.nodes[1];
      const later = settled.nodes[2];
      assert.equal(read?.kind === "tool-result" && read.evidence.paths[0]?.outcome, "miss",
        "row: miss read — the read declared a miss");
      assert.equal(later?.kind === "tool-result" && later.evidence.paths[0]?.pathKey, path,
        "row: miss read — the write names the read's own pathKey");
    },
  },
  {
    name: "stale-read over a write, which is never a proof subject",
    kind: "stale-read",
    detail: null,
    build: () => {
      const read = toolResult({ id: "result-1", step: 2, kind: "read" });
      const nodes: TranscriptNode[] = [assistant(["result-0", read.id]),
        toolResult({ id: "result-0", step: 1, kind: "write" }), read];
      const snapshot = snapshotOf(nodes);
      return { nodes, units: new UnitTracker({ sessionId, barBytes }).units(snapshot) };
    },
    subject: "result-1",
  },
  {
    name: "superseded-read with a later read of different bytes",
    kind: "superseded-read",
    detail: "No later read",
    build: () => scene("superseded", { laterBytes: "alpha line\nbeta lines\n" }),
    subject: "result-0",
    armed: settled => assert.equal(settled.nodes.length, 3,
      "row: different bytes — a later same-target read exists, so only the byte comparison refuses it"),
  },
  {
    name: "superseded-by-reread whose later read declares partial coverage",
    kind: "superseded-by-reread",
    detail: "No later whole-file read",
    build: () => samePathScene({ coverage: "partial" }),
    subject: "result-0",
  },
  {
    name: "superseded-by-reread whose later read failed",
    kind: "superseded-by-reread",
    detail: "No later whole-file read",
    build: () => samePathScene({ coverage: "full", outcome: "miss" }),
    subject: "result-0",
  },
  {
    name: "superseded-by-reread whose later read declares no coverage at all",
    kind: "superseded-by-reread",
    detail: "No later whole-file read",
    build: () => samePathScene({}),
    subject: "result-0",
  },
  {
    name: "superseded-by-reread whose later read covers the whole file but a write sits between",
    kind: "superseded-by-reread",
    detail: "No later whole-file read",
    build: () => samePathScene({ coverage: "full",
      between: [toolResult({ id: "result-2", step: 2, kind: "write" })] }),
    subject: "result-0",
    armed: settled => {
      assert.equal(settled.nodes.length, 4, "row: intervening write — the write node is in the snapshot");
      const later = settled.nodes[3];
      assert.equal(later?.kind === "tool-result" && later.evidence.kind, "read",
        "row: intervening write — the last node is still the whole-file read");
    },
  },
  {
    name: "superseded-by-reread whose window holds a shell result of unknown effect",
    kind: "superseded-by-reread",
    detail: "No later whole-file read",
    build: () => samePathScene({ coverage: "full",
      between: [toolResult({ id: "result-2", step: 2, kind: "other" })] }),
    subject: "result-0",
    armed: settled => {
      const between = settled.nodes[2];
      assert.equal(between?.kind === "tool-result" && between.evidence.kind, "other",
        "row: shell between — the window node is kind other");
    },
  },
  {
    name: "superseded-by-reread whose window holds a call with no result node",
    kind: "superseded-by-reread",
    detail: "No later whole-file read",
    build: () => {
      const aborted: MessageNode = {
        id: "assistant-abort", kind: "message", role: "assistant",
        bytes: encoder.encode("aborted request"), sha256: sha256Sync(encoder.encode("aborted request")),
        byteLength: encoder.encode("aborted request").length, turnOrdinal: 1, stepOrdinal: 2,
        toolCallIds: ["call-aborted"],
      };
      return samePathScene({ coverage: "full", between: [aborted] });
    },
    subject: "result-0",
    armed: settled => {
      const between = settled.nodes[2];
      assert.equal(between?.kind === "message" && between.toolCallIds.includes("call-aborted"), true,
        "row: aborted call — the window declares the call");
      assert.equal(settled.nodes.some(node => node.kind === "tool-result"
        && node.callId === "call-aborted"), false,
      "row: aborted call — no result node answers it");
    },
  },
  {
    name: "superseded-by-reread over a write, which is never an older snapshot",
    kind: "superseded-by-reread",
    detail: null,
    build: () => samePathScene({ coverage: "full", kind: "write" }),
    subject: "result-0",
    armed: settled => {
      const witness = settled.nodes[2];
      assert.equal(witness?.kind === "tool-result" && witness.evidence.kind, "read",
        "row: write subject — the later node is a read");
      const observation = witness?.kind === "tool-result"
        ? witness.evidence.paths.find(entry => entry.pathKey === path) : undefined;
      assert.equal(observation?.outcome, "hit", "row: write subject — the witness read succeeded");
      assert.equal(observation.coverage, "full", "row: write subject — the witness read is whole-file");
    },
  },
];

test("a claim the snapshot does not prove is refused as proof-unproven, one clause per row", async () => {
  for (const row of UNPROVEN_ROWS) {
    const settled = row.build();
    row.armed?.(settled);
    const unit = known(settled.units.find(candidate => candidate.nodeId === row.subject)
      ?? settled.units[0], "unit");
    const issues = runChecks(inputFor(settled, [proofPlan(unit, row.kind)]));
    assert.deepEqual(codes(issues), ["proof-unproven"], `row: ${row.name} — only the proof gate speaks`);
    if (row.detail !== null) {
      assert.ok(issues.some(issue => issue.detail.includes(row.detail!)), `row: ${row.name} — ${
        JSON.stringify(issues.map(issue => issue.detail))}`);
    }
    assert.equal(issues[0]?.nodeId, row.subject, `row: ${row.name} — the refusal names the read`);
  }
  const partial = samePathScene({ coverage: "partial" });
  const unit = known(partial.units[0], "unit");
  const validation = await guard().validate(inputFor(partial, [proofPlan(unit, "superseded-by-reread")]));
  assert.equal(validation.ok, false, "row: partial witness — the application is refused");
  assert.equal("application" in validation, false,
    "row: partial witness — a refused proof removes nothing");
});



test("a later whole-file read of the same path proves an older snapshot, and two burns on one node are refused", async () => {
  const settled = samePathScene({ coverage: "full" });
  const unit = known(settled.units[0], "unit");
  const value = inputFor(settled, [proofPlan(unit, "superseded-by-reread")]);
  assert.deepEqual(runChecks(value), [], "row: full read — a whole-file later read proves the burn");
  const validation = await guard().validate(value);
  if (!validation.ok) assert.fail(JSON.stringify(validation.issues));
  const application = validation.application;
  assert.equal(application.mode, "revert", "row: full read — mode");
  assert.equal(application.appendRecords.length, 1, "row: full read — one receipt");
  assert.equal(application.archives.length, 1, "row: full read — one archive");
  assert.equal(application.archives[0]?.operationKind, "proof", "row: full read — op kind");
  assert.equal(application.archives[0]?.ruleId, "superseded-by-reread", "row: full read — rule id");
  const recallId = known(application.archives[0], "archive").recall.id;
  const line = new TextDecoder().decode(known(application.appendRecords[0], "record").bytes);
  assert.ok(line.includes(recallId), `row: full read — the receipt names its recall id: ${line}`);
  assert.ok(line.includes(path), `row: full read — the receipt names the path: ${line}`);
  const revert = known(application.revert, "revert plan");
  assert.equal(revert.cutIndex, 1, "row: full read — cut index");
  assert.deepEqual(revert.unitIds, [unit.id], "row: full read — the burned unit");

  const first = receiptFor(unit, "superseded-by-reread");
  const second = proofPlan(unit, "superseded-by-reread", {
    removals: [{ id: `${unit.id}:again`, title: `again ${path}`, sources: [{
      source: { ...unit.source }, ranges: [{ ...unit.span.byteRange }] }] }],
    notes: [{ id: `receipt:again:${unit.id}`, kind: "proof-receipt",
      proofKind: "superseded-by-reread", removalId: `${unit.id}:again`, unitId: unit.id,
      path: unit.path ?? unit.nodeId, ranges: [] }],
    operations: [{ kind: "proof", proofKind: "superseded-by-reread",
      removalId: `${unit.id}:again`, unitId: unit.id, noteId: `receipt:again:${unit.id}` }],
  });
  const doubled = inputFor(settled, [first, second]);
  assert.equal(codes(runChecks(doubled)).includes("conflicting-operations"), true,
    "row: two burns on one node — the checks report the contradiction");
  await assert.rejects(() => buildCandidate(context(doubled)),
    /Two reverted removals share one node/u,
    "row: two burns on one node — materialization refuses");
});


test("a corrupted proof receipt render is caught by the output check, not self-approved", async () => {
  const settled = scene("stale");
  const unit = known(settled.units[0], "unit");
  const value = inputFor(settled, [proofPlan(unit, "stale-read")]);
  const candidate = await buildCandidate(context(value));
  const record = known(candidate.appendRecords[0], "receipt record");
  const honest = context(value);
  checkOutput(honest, candidate);
  assert.deepEqual(honest.issues, [], "the honest proof receipt passes the output check");
  record.bytes[0] = (record.bytes[0] ?? 0) ^ 0xff;
  candidate.appendRecords[0] = { ...record, sha256: sha256Sync(record.bytes) };
  const corrupted = context(value);
  checkOutput(corrupted, candidate);
  assert.ok(corrupted.issues.some(issue => issue.code === "invalid-generated-record"),
    `a corrupted receipt render must be caught: ${JSON.stringify(corrupted.issues)}`);
});

runSuite("packages/core/test/guard-proofs.test.ts");

