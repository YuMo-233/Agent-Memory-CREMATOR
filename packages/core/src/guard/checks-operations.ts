import { PROOF_RULE_IDS } from "../rules/types.js";
import type { Note, Operation, RulePlan } from "../rules/types.js";
import type { CheckContext } from "./context.js";
import { reporter } from "./context.js";
import { checkEpisode } from "./checks-episodes.js";
import { FORGET_RULE_ID } from "./checks-forget.js";

function declaresRevert(c: CheckContext): boolean {
  return c.value.capabilities.revertHistory === true;
}

function namesSeam(what: string): string {
  return `${what} requires the programmatic revert seam`;
}

function proofUnderItsRule(plan: RulePlan, op: Operation): boolean {
  return op.kind === "proof"
    && (PROOF_RULE_IDS as readonly string[]).includes(plan.ruleId)
    && plan.ruleId === op.proofKind;
}

function forgetUnderItsRule(c: CheckContext, plan: RulePlan, op: Operation): boolean {
  return op.kind === "verdict" && plan.ruleId === FORGET_RULE_ID && c.value.input.kind === "forget";
}

function noteMatches(note: Note, op: Operation): boolean {
  switch (op.kind) {
    case "cap": return note.kind === "cap-marker" && note.removalId === op.removalId;
    case "seal": return note.kind === "negative-fact" && note.episodeId === op.episodeId;
    case "verdict": return note.kind === "receipt" && note.removalId === op.removalId
      && note.unitId === op.unitId;
    case "proof": return note.kind === "proof-receipt" && note.removalId === op.removalId
      && note.unitId === op.unitId && note.proofKind === op.proofKind;
  }
}
export function checkOperations(c: CheckContext, plans: readonly RulePlan[]): void {
  const ruleIds = new Set<string>(), episodeIds = new Set<string>();
  for (const plan of plans) {
    const planReport = reporter(c, plan.ruleId, null);
    if (ruleIds.has(plan.ruleId)) planReport("conflicting-operations", "Rule returned more than one plan");
    ruleIds.add(plan.ruleId);
    const usedRemovals = new Set<string>(), usedNotes = new Set<string>();
    if (new Set(plan.notes.map(n => n.id)).size !== plan.notes.length) planReport("invalid-note", "Duplicate note IDs");
    plan.operations.forEach((op, index) => {
      const report = reporter(c, plan.ruleId, index);
      if (plan.ruleId !== op.kind && !proofUnderItsRule(plan, op)
        && !forgetUnderItsRule(c, plan, op)) {
        report("wrong-rule", `Rule ${plan.ruleId} cannot issue a ${op.kind} operation`);
      }
      const note = plan.notes.find(n => n.id === op.noteId);
      if (note === undefined || !noteMatches(note, op) || usedNotes.has(op.noteId)) {
        report("invalid-note", "Operation requires one matching, uniquely consumed structured note");
      }
      usedNotes.add(op.noteId);
      const removal = op.removalId === null ? undefined : plan.removals.find(r => r.id === op.removalId);
      if (op.removalId !== null) {
        if (removal === undefined) report("unaccounted-removal", "Operation references an undeclared removal");
        if (usedRemovals.has(op.removalId)) report("conflicting-operations", "Removal is consumed by multiple operations");
        usedRemovals.add(op.removalId);
      }
      if (op.kind === "seal") {
        if (episodeIds.has(op.episodeId)) report("conflicting-operations", "Episode has multiple operations in one application");
        episodeIds.add(op.episodeId);
        checkEpisode(c, op, removal, report);
      }
      if (op.kind === "seal" && op.mode === "append") {
        if (op.removalId !== null) report("unaccounted-removal", "Append seal must contribute no removal");
        if (c.value.input.kind !== "at-rest" || !c.value.capabilities.atRest || !c.value.capabilities.appendRecords
          || c.value.config.sealMode !== "append") {
          report("unsupported-capability", "Append seal requires configured append mode and an at-rest append-record seam");
        }
      }
      if (op.kind === "seal" && op.mode === "replace") {
        report("unsupported-capability", namesSeam("A replace-mode seal"));
      }
      if (op.kind === "verdict" && !declaresRevert(c)) {
        report("unsupported-capability", namesSeam("A decision removal"));
      }
      if (op.kind === "proof" && !declaresRevert(c)) {
        report("unsupported-capability", namesSeam("A proof removal"));
      }
    });
    for (const removal of plan.removals) if (!usedRemovals.has(removal.id)) {
      planReport("unused-removal", `Declared removal ${removal.id} is not used by an operation`);
    }
    for (const note of plan.notes) if (!usedNotes.has(note.id)) {
      planReport("invalid-note", `Note ${note.id} is not consumed by an operation`);
    }
  }
}
