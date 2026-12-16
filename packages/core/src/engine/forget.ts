import { FORGET_RULE_ID } from "../guard/checks-forget.js";
import type { Note, Removal, RulePlan, VerdictOp } from "../rules/types.js";
import type { SessionSnapshot } from "../types/transcript.js";
import { resolveForget } from "../units/lookup.js";
import { unitRemoval } from "../units/tracker.js";
import { normalizeLabel } from "../verdicts/labels.js";
import type { EngineOptions, ForgetRequest } from "./types.js";

export function planForget(
  options: EngineOptions, snapshot: SessionSnapshot, request: ForgetRequest,
): RulePlan[] {
  const resolution = resolveForget({ snapshot, sessionId: options.sessionId, request });
  if (resolution.status === "refused") return [];
  const unit = resolution.unit;
  const removal: Removal = unitRemoval(unit);
  const noteId = `receipt:${unit.id}`;
  const normalized = request.label === null ? "" : normalizeLabel(request.label);
  const note: Note = {
    id: noteId,
    kind: "receipt",
    removalId: removal.id,
    unitId: unit.id,
    path: resolution.path,
    ranges: resolution.receiptRanges.map(range => ({ ...range })),
    label: normalized.length === 0 ? null : normalized,
  };
  const op: VerdictOp = { kind: "verdict", removalId: removal.id, unitId: unit.id, noteId };
  return [{
    ruleId: FORGET_RULE_ID,
    baseRevision: snapshot.revision,
    removals: [removal],
    notes: [note],
    operations: [op],
  }];
}
