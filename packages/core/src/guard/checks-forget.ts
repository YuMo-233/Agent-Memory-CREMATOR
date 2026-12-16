import type { Removal } from "../rules/types.js";
import type { LineRange } from "../types/identity.js";
import { resolveForget } from "../units/lookup.js";
import type { ProcessingUnit } from "../units/types.js";
import { labelIssue } from "../verdicts/labels.js";
import type { CheckContext } from "./context.js";
import { reporter } from "./context.js";

export const FORGET_RULE_ID = "forget";

export function checkForget(c: CheckContext): void {
  const input = c.value.input;
  const plans = c.value.plans;
  if (input.kind !== "forget") {
    for (const plan of plans) if (plan.ruleId === FORGET_RULE_ID) {
      reporter(c, plan.ruleId, null)("invalid-plan",
        "A forget plan applies only on a forget event");
    }
    return;
  }
  for (const plan of plans) if (plan.ruleId !== FORGET_RULE_ID) {
    reporter(c, plan.ruleId, null)("wrong-rule", "A forget event holds forget plans only");
  }
  const resolution = resolveForget({
    snapshot: c.value.snapshot, sessionId: c.value.snapshot.sessionId, request: input.request,
  });
  if (resolution.status === "refused") {
    reporter(c, FORGET_RULE_ID, null)("unresolved-request", resolution.detail);
    return;
  }
  const forgetPlans = plans.filter(plan => plan.ruleId === FORGET_RULE_ID);
  if (forgetPlans.length === 0) {
    reporter(c, FORGET_RULE_ID, null)("invalid-plan",
      "A forget request that resolves to a unit reached no forget plan");
    return;
  }
  for (const plan of forgetPlans) {
    plan.operations.forEach((op, index) => {
      if (op.kind !== "verdict") return;
      const report = reporter(c, plan.ruleId, index);
      if (op.unitId !== resolution.unit.id) {
        report("invalid-plan", "A forget plan must name the one unit its request resolves to",
          resolution.unit.nodeId);
        return;
      }
      const removal = plan.removals.find(candidate => candidate.id === op.removalId);
      if (removal === undefined || !isOwnSpan(removal, resolution.unit)) {
        report("invalid-plan", "A forget removal must archive exactly the unit's own span",
          resolution.unit.nodeId);
        return;
      }
      const note = plan.notes.find(candidate => candidate.id === op.noteId);
      if (note === undefined || note.kind !== "receipt") return;
      if (note.removalId !== removal.id || note.unitId !== resolution.unit.id
        || note.path !== resolution.path || !sameLineRanges(note.ranges, resolution.receiptRanges)) {
        report("invalid-note",
          "A forget tombstone must name the request's path and the forgotten unit's lines",
          resolution.unit.nodeId);
      }
      if (note.label !== null && labelIssue(note.label) !== null) {
        report("label-too-long",
          "A forget tombstone must keep its label within the advertised limit",
          resolution.unit.nodeId);
      }
    });
  }
}

function isOwnSpan(removal: Removal, unit: ProcessingUnit): boolean {
  if (removal.sources.length !== 1) return false;
  const only = removal.sources[0];
  if (only === undefined || only.ranges.length !== 1) return false;
  const range = only.ranges[0];
  return only.source.nodeId === unit.nodeId
    && only.source.sha256 === unit.source.sha256
    && only.source.byteLength === unit.source.byteLength
    && range !== undefined
    && range.startByte === unit.span.byteRange.startByte
    && range.endByteExclusive === unit.span.byteRange.endByteExclusive;
}

function sameLineRanges(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  return a.length === b.length && a.every((range, index) => {
    const other = b[index];
    return other !== undefined && range.startLine === other.startLine
      && range.endLineInclusive === other.endLineInclusive;
  });
}
