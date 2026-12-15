import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { RacoonsConfig } from "../src/config.js";
import { checkInput } from "../src/guard/checks-input.js";
import { checkOperations } from "../src/guard/checks-operations.js";
import { checkSources, checkTranscript } from "../src/guard/checks-sources.js";
import { checkVerdicts, readVerdict } from "../src/guard/checks-verdicts.js";
import { Guard } from "../src/guard/guard.js";
import type { ValidationCode, ValidationInput, ValidationIssue } from "../src/guard/types.js";
import { salvageShare } from "../src/engine/telemetry.js";
import type { RulePlan } from "../src/rules/types.js";
import type { CapabilityFlags, MessageNode, SessionSnapshot, ToolResultNode } from "../src/types/transcript.js";
import { UnitTracker, unitIdFor } from '../src/units/tracker.js';
import type { ProcessingUnit } from "../src/units/types.js";
import { sha256Sync } from "../src/util/hash.js";
import { planVerdictApplication } from "../src/verdicts/plan.js";
import { VerdictTracker } from "../src/verdicts/tracker.js";
import type { Verdict, VerdictBatch, KeptLineSpan } from "../src/verdicts/types.js";
import { context, ledger, pruneEvent } from "./guard-fixtures.js";

const encoder = new TextEncoder();
const sessionId = "session";
const barBytes = 8;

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

function toolResult(index: number, text: string, step: number): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    id: `result-${index}`, kind: "tool-result", turnOrdinal: 1, stepOrdinal: step,
    bytes, sha256, byteLength: bytes.length, callId: `call-${index}`,
    evidence: {
      kind: "read", target: null,
      source: { nodeId: `result-${index}`, sha256, byteLength: bytes.length },
      sourceRecallId: null,
      paths: [{ pathKey: `src/file-${index}.ts`, displayPath: `src/file-${index}.ts`,
        title: null, lineCount: 1, byteLength: bytes.length, outcome: "hit" }],
    },
    embeddedRecords: [],
  };
}

function assistant(count: number): MessageNode {
  const bytes = encoder.encode("assistant bytes");
  return {
    id: "assistant", kind: "message", role: "assistant", bytes,
    sha256: sha256Sync(bytes), byteLength: bytes.length, turnOrdinal: 1, stepOrdinal: 0,
    toolCallIds: Array.from({ length: count }, (_, index) => `call-${index}`),
  };
}

function transcript(): { readonly snapshot: SessionSnapshot; readonly small: ToolResultNode } {
  const results = Array.from({ length: 3 }, (_, index) => toolResult(index, `result ${index} body\n`, index + 1));
  const small = toolResult(9, "tiny\n", 4);
  const snapshot: SessionSnapshot = {
    sessionId, revision: "revision-1", currentTurnOrdinal: 2, completedThroughTurnOrdinal: 1,
    currentStepOrdinal: 4, nodes: [assistant(10), ...results, small],
    cache: { kind: "warm", watermarkNodeIndex: 0 }, retentionEvidence: [],
  };
  return { snapshot, small };
}

function capabilities(revertHistory?: boolean): CapabilityFlags {
  return {
    mutateResult: true, rewriteHistory: false, atRest: true, liveTokens: false,
    log: true, appendRecords: true, rehydrateOnResume: false,
    ...(revertHistory === undefined ? {} : { revertHistory }),
  };
}

interface Scene {
  readonly snapshot: SessionSnapshot;
  readonly units: readonly ProcessingUnit[];
  readonly plans: readonly RulePlan[];
  readonly batch: VerdictBatch;
}

function scene(fields: { readonly forgotten?: number; readonly label?: string | null } = {}): Scene {
  const { snapshot } = transcript();
  const units = new UnitTracker({ sessionId, barBytes }).units(snapshot);
  assert.equal(units.length, 3, "fixture must produce exactly three units");
  const tracker = new VerdictTracker({ units, round: 1 });
  for (const [index, unit] of units.entries()) {
    const forget = index === fields.forgotten;
    tracker.judge(forget
      ? { unitId: unit.id, action: "forgetall",
        summary: fields.label === undefined ? "auth retry" : fields.label,
        answeredInRound: 1 }
      : { unitId: unit.id, action: "keepall", answeredInRound: 1 });
  }
  const state = tracker.state();
  const plan = planVerdictApplication({ state, baseRevision: snapshot.revision, nodes: snapshot.nodes });
  return { snapshot, units, plans: plan === null ? [] : [plan], batch: {
    round: 1, verdicts: state.verdicts,
  } };
}

function lineTranscript(): SessionSnapshot {
  const body = (index: number): string => `head ${index}\nbanner ${index}\nvalue ${index}\nfooter ${index}\n`;
  const results = Array.from({ length: 3 }, (_, index) => toolResult(index, body(index), index + 1));
  return {
    sessionId, revision: "revision-1", currentTurnOrdinal: 2, completedThroughTurnOrdinal: 1,
    currentStepOrdinal: 4, nodes: [assistant(10), ...results, toolResult(9, "tiny\n", 4)],
    cache: { kind: "warm", watermarkNodeIndex: 0 }, retentionEvidence: [],
  };
}

function trimmedScene(
  ranges: readonly KeptLineSpan[], trimmed = 1,
  action: "keeplines" | "forgetlines" = "keeplines",
): Scene {
  const snapshot = lineTranscript();
  const units = new UnitTracker({ sessionId, barBytes }).units(snapshot);
  assert.equal(units.length, 3, "fixture must produce exactly three units");
  const tracker = new VerdictTracker({ units, round: 1 });
  for (const [index, unit] of units.entries()) {
    tracker.judge(index === trimmed
      ? { unitId: unit.id, action, ranges, answeredInRound: 1 }
      : { unitId: unit.id, action: "keepall", answeredInRound: 1 });
  }
  const state = tracker.state();
  const plan = planVerdictApplication({ state, baseRevision: snapshot.revision, nodes: snapshot.nodes });
  return { snapshot, units, plans: plan === null ? [] : [plan], batch: {
    round: 1, verdicts: state.verdicts,
  } };
}

function verdictInput(scene: Scene, overrides: Partial<ValidationInput> = {}): ValidationInput {
  return {
    input: pruneEvent(scene.batch.verdicts, scene.batch.round),
    snapshot: scene.snapshot,
    capabilities: capabilities(true),
    config,
    plans: scene.plans,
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
  return c.issues;
}

function codes(issues: readonly ValidationIssue[]): ValidationCode[] {
  return [...new Set(issues.map(issue => issue.code))];
}

function guard(): Guard {
  return new Guard({ ledger: ledger() });
}

function planOf(scene: Scene): RulePlan {
  const plan = scene.plans[0];
  assert.ok(plan !== undefined, "fixture must produce a plan");
  return plan;
}

function withBatch(value: ValidationInput, verdicts: readonly Verdict[]): ValidationInput {
  return { ...value, input: pruneEvent(verdicts, 1) };
}


test("a removal no decision backs is refused; a decision no removal backs is named once", async () => {
  const withForget = scene({ forgotten: 1 });
  const forgotten = withForget.units[1];
  assert.ok(forgotten !== undefined);
  const keptNotForgotten: Verdict = { unitId: forgotten.id, action: "keepall", answeredInRound: 1 };
  const value = withBatch(verdictInput(withForget), withForget.batch.verdicts.map(verdict =>
    verdict.unitId === forgotten.id ? keptNotForgotten : verdict));
  assert.deepEqual(codes(runChecks(value)), ["incomplete-verdicts"],
    "row: a plan removal the document does not back");

  const ignored = { ...verdictInput(scene({ forgotten: 1 })), plans: [] as readonly RulePlan[] };
  assert.deepEqual(codes(runChecks(ignored)), [],
    "row: a decision the plan applies nothing for raises no issue");
  const named = await guard().validate(ignored);
  if (!named.ok) assert.fail(JSON.stringify(named.issues));
  assert.equal(named.application.replacements.length, 0, "nothing is removed for the row");
  assert.deepEqual(named.unapplied, [{ unitId: forgotten.id, action: "forgetall",
    keepsWhole: false }], "the ignored row is named once, with its action");

  const whole = trimmedScene([{ from: 1, to: 4 }]);
  assert.deepEqual(whole.plans, [], "a whole-range keep plans nothing");
  assert.deepEqual(codes(runChecks(verdictInput(whole))), [],
    "row: a keeplines that names every line raises no issue");
  const keptWhole = await guard().validate(verdictInput(whole));
  if (!keptWhole.ok) assert.fail(JSON.stringify(keptWhole.issues));
  assert.equal(keptWhole.application.replacements.length, 0, "nothing is removed for a keep");
  const trimmedUnit = whole.units[1];
  assert.ok(trimmedUnit !== undefined);
  assert.deepEqual(keptWhole.unapplied, [{ unitId: trimmedUnit.id, action: "keeplines",
    keepsWhole: true }], "the keep is named once, as a keep");

  const keepNothing = withBatch(verdictInput({ ...scene({ forgotten: 1 }), plans: [] }),
    [scene().batch.verdicts[0]!, { unitId: forgotten.id, action: "keeplines", ranges: [],
      answeredInRound: 1 }, scene().batch.verdicts[2]!]);
  assert.deepEqual(codes(runChecks(keepNothing)), ["invalid-line-span"],
    "row: a keeplines naming no line is still refused");
  const forgetEverything = trimmedScene([{ from: 1, to: 4 }], 1, "forgetlines");
  assert.deepEqual(codes(runChecks(verdictInput(forgetEverything))), ["invalid-line-span"],
    "row: a forgetlines naming every line is still refused");
});


test("window membership and round ordinals — one refusal row per case", () => {
  const allKeep = scene();
  const stranger: Verdict = { unitId: "unit:sha256:stranger", action: "forgetall",
    summary: "no such unit", answeredInRound: 1 };
  assert.deepEqual(codes(runChecks(withBatch(verdictInput(allKeep),
    [...allKeep.batch.verdicts, stranger]))), ["unknown-unit"], "row: a stranger unit");

  const { small } = transcript();
  const belowBar = unitIdFor(sessionId,
    { nodeId: small.id, sha256: small.sha256, byteLength: small.bytes.length }, {
    byteRange: { startByte: 0, endByteExclusive: small.byteLength },
    lineRange: { startLine: 1, endLineInclusive: 1 },
  });
  const belowBarVerdict: Verdict = { unitId: belowBar, action: "forgetall", summary: "tiny",
    answeredInRound: 1 };
  assert.deepEqual(codes(runChecks(withBatch(verdictInput(scene()),
    [...scene().batch.verdicts, belowBarVerdict]))), ["unknown-unit"], "row: a node below the bar");

  const withForget = scene({ forgotten: 1 });
  const forgotten = withForget.batch.verdicts.find(verdict => verdict.action === "forgetall");
  assert.ok(forgotten !== undefined);
  const base = verdictInput(withForget);
  const restamp = (round: number): ValidationInput => withBatch(base,
    withForget.batch.verdicts.map(verdict => verdict.unitId === forgotten.unitId
      ? { ...verdict, answeredInRound: round } : verdict));
  assert.deepEqual(codes(runChecks(restamp(2))), ["unknown-unit"], "row: round 2, never assigned");
  assert.deepEqual(codes(runChecks(restamp(0))), ["unknown-unit"], "row: round 0");
  assert.deepEqual(codes(runChecks(restamp(1.5))), ["invalid-plan", "incomplete-verdicts"],
    "row: a fractional round");

  assert.ok(codes(runChecks({ ...base, input: pruneEvent([], 0) })).includes("invalid-plan"),
    "row: a pass at round zero");

  const doubled: Verdict = { ...forgotten, summary: null };
  assert.deepEqual(codes(runChecks(withBatch(verdictInput(scene({ forgotten: 1 })),
    [...scene({ forgotten: 1 }).batch.verdicts, doubled]))), ["conflicting-operations"],
  "row: two removal rows for one unit");

  const capLike: RulePlan = { ruleId: "cap", baseRevision: withForget.snapshot.revision,
    removals: [], notes: [], operations: [] };
  assert.ok(codes(runChecks(verdictInput({ ...withForget,
    plans: [...withForget.plans, capLike] }))).includes("wrong-rule"),
  "row: a cap plan in a verdict event");

  const plan = planOf(withForget);
  const other = withForget.units[0];
  assert.ok(other !== undefined);
  const widened: RulePlan = { ...plan, removals: plan.removals.map(removal => ({ ...removal,
    sources: [{ source: { ...other.source }, ranges: [{ ...other.span.byteRange }] }] })) };
  const widenedIssues = runChecks(verdictInput({ ...withForget, plans: [widened] }));
  assert.deepEqual(codes(widenedIssues), ["invalid-plan"], "row: a removal over another node's bytes");
  assert.ok(widenedIssues.some(issue => issue.detail.includes("exactly the ranges its answer gives up")),
    JSON.stringify(widenedIssues));
});


test("a keeplines and a forgetlines answer both pass the guard and remove the same spans", async () => {
  const trimmed = trimmedScene([{ from: 1, to: 1 }, { from: 4, to: 4 }]);
  assert.deepEqual(runChecks(verdictInput(trimmed)), [], "a legal partial keep passes every check");
  const plan = planOf(trimmed);
  assert.equal(plan.removals.length, 1);
  assert.deepEqual(plan.removals[0]?.sources[0]?.ranges, [{ startByte: 7, endByteExclusive: 24 }]);
  const note = plan.notes[0];
  assert.equal(note?.kind, "receipt");
  if (note?.kind !== "receipt") assert.fail("expected a receipt");
  assert.deepEqual(note.ranges, [{ startLine: 2, endLineInclusive: 3 }]);
  assert.equal(note.label, null, "a keeplines receipt names ranges, not a descriptor");

  const validation = await guard().validate(verdictInput(trimmed));
  if (!validation.ok) assert.fail(JSON.stringify(validation.issues));
  assert.equal(validation.application.mode, "revert");
  assert.equal(validation.application.appendRecords.length, 1);
  assert.match(new TextDecoder().decode(validation.application.appendRecords[0]?.bytes),
    /lines 2–3 · necromancy recall:sha256:/u);

  const mirrored = trimmedScene([{ from: 2, to: 3 }], 1, "forgetlines");
  assert.deepEqual(runChecks(verdictInput(mirrored)), [], "a legal partial drop passes every check");
  assert.deepEqual(planOf(mirrored).removals, planOf(trimmed).removals,
    "the two classes tile the unit identically");
  const mirrorNote = planOf(mirrored).notes[0];
  if (mirrorNote?.kind !== "receipt") assert.fail("expected a receipt");
  assert.deepEqual(mirrorNote.ranges, [{ startLine: 2, endLineInclusive: 3 }]);
  assert.equal(mirrorNote.label, null, "a forgetlines receipt names ranges, not a descriptor");
  const mirrorValidation = await guard().validate(verdictInput(mirrored));
  if (!mirrorValidation.ok) assert.fail(JSON.stringify(mirrorValidation.issues));
  assert.equal(mirrorValidation.application.mode, "revert");
  assert.match(new TextDecoder().decode(mirrorValidation.application.appendRecords[0]?.bytes),
    /lines 2–3 · necromancy recall:sha256:/u);
});



test("a verdict carrying a reason field is refused as an unknown field", () => {
  const clean = scene().units.map(unit => ({ unitId: unit.id, action: "keepall" as const,
    answeredInRound: 1 }));
  for (const raw of clean) assert.notEqual(readVerdict(raw), null, JSON.stringify(raw));
  const withReason = [
    { ...clean[0]!, reason: null },
    { ...clean[1]!, reason: "because the file is stale" },
    { ...clean[2]!, action: "forgetall" as const, summary: "header only", reason: null },
  ] as unknown[];
  for (const raw of withReason) assert.equal(readVerdict(raw), null, JSON.stringify(raw));

  const typed = (verdict: Verdict): Verdict => verdict;
  // @ts-expect-error `reason` was dropped from every verdict variant.
  const keep = typed({ unitId: "unit:sha256:x", action: "keepall", answeredInRound: 1, reason: null });
  // @ts-expect-error `reason` was dropped from every verdict variant.
  const forget = typed({ unitId: "unit:sha256:x", action: "forgetall", summary: null, answeredInRound: 1, reason: "why" });
  assert.equal(readVerdict(keep), null);
  assert.equal(readVerdict(forget), null);
});


test("a forget plan carries one op, one removal and one receipt through the full guard", async () => {
  const withForget = scene({ forgotten: 1 });
  const plan = planOf(withForget);
  assert.equal(plan.ruleId, "verdict");
  assert.equal(plan.operations.length, 1);
  assert.equal(plan.removals.length, 1);
  assert.equal(plan.notes.length, 1);
  const op = plan.operations[0];
  if (op?.kind !== "verdict") assert.fail("expected one verdict operation");
  assert.equal(plan.removals[0]?.sources[0]?.source.nodeId, withForget.units[1]?.nodeId);
  assert.deepEqual(plan.removals[0]?.sources[0]?.ranges, [withForget.units[1]?.span.byteRange]);
  assert.equal(plan.notes[0]?.kind, "receipt");
  assert.deepEqual(runChecks(verdictInput(withForget)), []);

  const settled = scene({ forgotten: 1, label: "a".repeat(50) });
  const value = verdictInput(settled);
  assert.deepEqual(runChecks(value), [], "every earlier check still passes");
  const validation = await guard().validate(value);
  if (!validation.ok) assert.fail(JSON.stringify(validation.issues));
  assert.equal(validation.application.mode, "revert");
  assert.equal(validation.application.phase, "at-rest");
  assert.equal(validation.application.archives.length, 1);
  assert.equal(validation.application.archives[0]?.operationKind, "verdict");
  assert.equal(validation.application.appendRecords.length, 1);
  const revert = validation.application.revert;
  assert.ok(revert !== undefined, "a revert application carries its approved plan");
  assert.equal(revert.cutIndex, 2, "the forgotten unit is node index 2");
  const unit = settled.units[1];
  assert.ok(unit !== undefined);
  assert.deepEqual(revert.unitIds, [unit.id]);
  assert.deepEqual(revert.appends.map(append => append.afterNodeId), ["result-0"],
    "the first receipt anchors at the prefix tail, not at the transcript head");
});

runSuite("packages/core/test/guard-verdicts.test.ts");

