import type { RulePlan } from "../rules/types.js";
import { isProofRuleId } from "../rules/types.js";
import type { EngineInput } from "../engine/types.js";
import type { PruneL1Removal, PruneL2Removal } from "../prune/pass-merge.js";
import type { LineRange, RemovalId, UnitId } from "../types/identity.js";
import type { TranscriptNode } from "../types/transcript.js";
import { UnitTracker } from "../units/tracker.js";
import type { ProcessingUnit } from "../units/types.js";
import {
  deriveVerdictRemoval, keepsEveryLine, normalizeKeptSpans, receiptLabelFor, VERDICT_RULE_ID,
} from "../verdicts/plan.js";
import type { KeptLineSpan, Verdict, VerdictBatch } from "../verdicts/types.js";
import type { CheckContext } from "./context.js";
import { reporter } from "./context.js";

export function checkVerdicts(c: CheckContext, plans: readonly RulePlan[]): void {
  const verdictPlans = plans.filter(plan => plan.ruleId === VERDICT_RULE_ID);
  const input = c.value.input;
  if (input.kind !== "prune") {
    for (const plan of verdictPlans) {
      reporter(c, plan.ruleId, null)("invalid-plan",
        "A decision plan applies only on a cremation pass");
    }
    return;
  }
  const batch: unknown = pruneVerdicts(input);
  if (!isBatch(batch)) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
      "A cremation event must have a round and a list of decisions");
    return;
  }
  if (input.window !== null && (!Number.isSafeInteger(input.window) || input.window <= 0)) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
      "A cremation event names a positive context window or none at all");
  }
  for (const plan of plans) {
    if (plan.ruleId !== VERDICT_RULE_ID && !isProofRuleId(plan.ruleId)) {
      reporter(c, plan.ruleId, null)("wrong-rule",
        "A cremation event holds decision plans and the proofs it re-derives only");
    }
  }
  const units = windowUnits(c, pruneWindow(input));
  const pointed = batch.round >= 1;
  if (!pointed) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
      "A decision batch must name the pass round it settles");
  }

  const answered = new Map<UnitId, Verdict>();
  for (const raw of batch.verdicts) {
    const verdict = readVerdict(raw);
    if (verdict === null) {
      reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
        "A decision needs a unit id, one of keepall/keeplines/forgetall, its payload and an integral round");
      continue;
    }
    const unit = units.get(verdict.unitId);
    if (answered.has(verdict.unitId)) {
      reporter(c, VERDICT_RULE_ID, null)("conflicting-operations",
        "One unit has more than one decision", unit?.nodeId ?? null);
      continue;
    }
    answered.set(verdict.unitId, verdict);
    if (unit === undefined) {
      reporter(c, VERDICT_RULE_ID, null)("unknown-unit", "A decision names a unit outside the window");
    }
    if (pointed && (verdict.answeredInRound < 1 || verdict.answeredInRound > batch.round)) {
      reporter(c, VERDICT_RULE_ID, null)("unknown-unit",
        `The decision answers round ${String(verdict.answeredInRound)}, which this pass never assigned`,
        unit?.nodeId ?? null);
    }
    checkAnswerShape(c, verdict, unit);
  }

  const forgotten = new Set<UnitId>();
  for (const plan of verdictPlans) {
    plan.operations.forEach((op, index) => {
      if (op.kind !== "verdict") return;
      const report = reporter(c, plan.ruleId, index);
      const unit = units.get(op.unitId);
      if (unit === undefined) {
        report("unknown-unit", "A decision removal names a unit outside the window");
        return;
      }
      if (forgotten.has(op.unitId)) {
        report("conflicting-operations", "A unit is forgotten more than once", unit.nodeId);
        return;
      }
      forgotten.add(op.unitId);
      const verdict = answered.get(op.unitId);
      if (verdict === undefined) {
        report("incomplete-verdicts", "A forgotten unit has no decision in this batch", unit.nodeId);
        return;
      }
      if (verdict.action === "keepall") {
        report("invalid-plan", "A keepall decision cannot produce a removal", unit.nodeId);
        return;
      }
      const expected = deriveVerdictRemoval(unit, verdict, nodeBytesOf(c, unit));
      if (expected === null || !declaresExactly(plan, op.removalId, unit, expected.byteRanges)) {
        report("invalid-plan",
          "A decision removal must archive exactly the ranges its answer gives up", unit.nodeId);
        return;
      }
      const receipt = plan.notes.find(note => note.id === op.noteId);
      if (receipt === undefined || receipt.kind !== "receipt") return;
      if (receipt.path !== (unit.path ?? unit.nodeId)) {
        report("invalid-note", "A tombstone names a path other than its unit's", unit.nodeId);
      }
      if (receipt.label !== receiptLabelFor(verdict)) {
        report("invalid-note", "The tombstone differs from the one the decision gave", unit.nodeId);
      }
      if (!sameLines(receipt.ranges, expected.receiptRanges)) {
        report("invalid-note", "A tombstone names ranges other than the ones the answer gives up", unit.nodeId);
      }
    });
  }
  for (const [unitId, verdict] of answered) {
    if (verdict.action === "keepall" || forgotten.has(unitId)) continue;
    const unit = units.get(unitId);
    if (unit === undefined) continue;
    c.unapplied.push({ unitId, action: verdict.action,
      keepsWhole: keepsEveryLine(verdict, unit) });
  }
}

function checkAnswerShape(c: CheckContext, verdict: Verdict, unit: ProcessingUnit | undefined): void {
  if (verdict.action !== "keeplines" && verdict.action !== "forgetlines") return;
  const named = normalizeKeptSpans(verdict.ranges);
  const name = verdict.action;
  if (named === null) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      `A ${name} decision needs spans of at least one line, each within its own bounds`,
      unit?.nodeId ?? null);
    return;
  }
  if (named.length === 0) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      name === "keeplines"
        ? "A keeplines decision that keeps no line is a forgetall without a descriptor; it must name spans"
        : "A forgetlines decision that names no line gives up nothing; it must name spans",
      unit?.nodeId ?? null);
    return;
  }
  if (unit === undefined) return;
  const lines = unit.span.lineRange;
  if (lines === null) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      `A ${name} decision needs a line-addressable unit`, unit.nodeId);
    return;
  }
  const count = lines.endLineInclusive - lines.startLine + 1;
  const last = named[named.length - 1];
  if (last !== undefined && last.to > count) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      name === "keeplines"
        ? `A keeplines span ends past the unit's ${String(count)} lines, so the row is kept whole`
        : `A forgetlines span runs past the unit's ${String(count)} lines; spans are never clamped`,
      unit.nodeId);
    return;
  }
  const namesEverything = named.length === 1 && named[0]?.from === 1 && named[0]?.to === count;
  if (verdict.action === "forgetlines" && namesEverything) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      "A forgetlines decision that names every line is a forgetall without a descriptor",
      unit.nodeId);
  }
}


function declaresExactly(
  plan: RulePlan, removalId: RemovalId, unit: ProcessingUnit,
  expected: readonly { readonly startByte: number; readonly endByteExclusive: number }[],
): boolean {
  const removal = plan.removals.find(candidate => candidate.id === removalId);
  if (removal === undefined || removal.sources.length !== 1) return false;
  const only = removal.sources[0];
  if (only === undefined) return false;
  if (only.source.nodeId !== unit.nodeId
    || only.source.sha256 !== unit.source.sha256
    || only.source.byteLength !== unit.source.byteLength) return false;
  const declared = only.ranges;
  return declared.length === expected.length && declared.every((range, index) => {
    const want = expected[index];
    return want !== undefined && range.startByte === want.startByte
      && range.endByteExclusive === want.endByteExclusive;
  });
}

function nodeBytesOf(c: CheckContext, unit: ProcessingUnit): Uint8Array | null {
  const node: TranscriptNode | undefined = c.nodes.get(unit.nodeId);
  return node !== undefined && node.kind === "tool-result" ? node.bytes : null;
}

type PruneInput = Extract<EngineInput, { readonly kind: "prune" }>;

export function pruneVerdicts(input: PruneInput): VerdictBatch {
  const verdicts: Verdict[] = [];
  for (const removal of input.verdicts.removals) {
    if (removal.origin === "dedupe") continue;
    verdicts.push(toVerdict(removal, input.round));
  }
  return { round: input.round, verdicts };
}

function toVerdict(removal: PruneL1Removal | PruneL2Removal, round: number): Verdict {
  if (removal.action === "keeplines" || removal.action === "forgetlines") {
    return {
      unitId: removal.unitId, action: removal.action,
      ranges: removal.ranges, answeredInRound: removal.answeredInRound,
    };
  }
  return removal.origin === "l2"
    ? { unitId: removal.unitId, action: "forgetall", summary: removal.summary,
        answeredInRound: removal.answeredInRound }
    : { unitId: removal.unitId, action: "forgetall", summary: null, answeredInRound: round };
}

export function pruneWindow(input: PruneInput): readonly UnitId[] {
  const seen = new Set<UnitId>();
  const window: UnitId[] = [];
  for (const removal of input.verdicts.removals) add(removal.unitId);
  for (const unitId of input.verdicts.kept) add(unitId);
  return window;

  function add(unitId: UnitId): void {
    if (seen.has(unitId)) return;
    seen.add(unitId);
    window.push(unitId);
  }
}

function windowUnits(
  c: CheckContext, window: readonly UnitId[],
): ReadonlyMap<UnitId, ProcessingUnit> {
  const tracker = new UnitTracker({
    sessionId: c.value.snapshot.sessionId,
    barBytes: c.value.config.protocol.barBytes,
  });
  const units = new Map<UnitId, ProcessingUnit>();
  const named = new Set(window);
  for (const unit of tracker.units(c.value.snapshot)) {
    if (!named.has(unit.id)) continue;
    units.set(unit.id, unit);
  }
  return units;
}

function sameLines(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  return a.length === b.length && a.every((range, index) => {
    const other = b[index];
    return other !== undefined && range.startLine === other.startLine
      && range.endLineInclusive === other.endLineInclusive;
  });
}

function isBatch(value: unknown): value is VerdictBatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const batch = value as { readonly round?: unknown; readonly verdicts?: unknown };
  return Number.isSafeInteger(batch.round) && Array.isArray(batch.verdicts);
}

const VERDICT_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["keepall", ["unitId", "action", "answeredInRound"]],
  ["keeplines", ["unitId", "action", "answeredInRound", "ranges"]],
  ["forgetlines", ["unitId", "action", "answeredInRound", "ranges"]],
  ["forgetall", ["unitId", "action", "answeredInRound", "summary"]],
]);

function closedShape(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

export function readVerdict(value: unknown): Verdict | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const verdict = value as Record<string, unknown>;
  const unitId = verdict["unitId"];
  if (typeof unitId !== "string" || unitId.length === 0) return null;
  if (!Number.isSafeInteger(verdict["answeredInRound"])) return null;
  const answeredInRound = verdict["answeredInRound"] as number;
  const action = verdict["action"];
  if (typeof action !== "string") return null;
  const allowed = VERDICT_FIELDS.get(action);
  if (allowed === undefined || !closedShape(verdict, allowed)) return null;
  if (action === "keepall") return { unitId, action, answeredInRound };
  if (action === "keeplines" || action === "forgetlines") {
    const ranges = readSpans(verdict["ranges"]);
    if (ranges === null) return null;
    return { unitId, action, answeredInRound, ranges };
  }
  const summary = verdict["summary"];
  if (summary !== undefined && summary !== null && typeof summary !== "string") return null;
  return { unitId, action: "forgetall", answeredInRound, summary: summary ?? null };
}

function readSpans(value: unknown): readonly KeptLineSpan[] | null {
  if (!Array.isArray(value)) return null;
  const spans: KeptLineSpan[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const from: unknown = (item as { readonly from?: unknown }).from;
    const to: unknown = (item as { readonly to?: unknown }).to;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
    spans.push({ from: from as number, to: to as number });
  }
  return spans;
}
