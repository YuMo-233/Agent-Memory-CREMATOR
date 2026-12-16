import type { LineRange, NodeId, NoteId, RemovalId } from "../types/identity.js";
import type { ToolResultNode } from "../types/transcript.js";
import { UnitTracker, unitRemoval } from "../units/tracker.js";
import type { ProcessingUnit } from "../units/types.js";
import type {
  Note, ProofKind, ProofOp, Removal, RuleContext, RulePlan,
} from "./types.js";


export interface ProofSubject {
  readonly unit: ProcessingUnit;
  readonly node: ToolResultNode;
  readonly index: number;
}

export function proofSubjects(context: RuleContext): readonly ProofSubject[] {
  if (context.input.kind !== "at-rest") return [];
  if (context.capabilities.revertHistory !== true) return [];
  const snapshot = context.snapshot;
  const reserved = new Set(context.reservedNodeIds);
  const tracker = new UnitTracker({
    sessionId: snapshot.sessionId,
    barBytes: context.config.protocol.barBytes,
  });
  const subjects: ProofSubject[] = [];
  for (const unit of tracker.units(snapshot)) {
    if (reserved.has(unit.nodeId)) continue;
    const index = snapshot.nodes.findIndex(candidate => candidate.id === unit.nodeId);
    const node = index < 0 ? undefined : snapshot.nodes[index];
    if (node === undefined || node.kind !== "tool-result") continue;
    if (node.evidence.kind !== "read") continue;
    if (snapshot.cache.kind === "warm" && index < context.freshZone.startNodeIndex) continue;
    subjects.push({ unit, node, index });
  }
  return subjects;
}

export function planProofs(
  context: RuleContext,
  kind: ProofKind,
  proves: (subject: ProofSubject) => boolean,
): RulePlan | null {
  const removals: Removal[] = [];
  const notes: Note[] = [];
  const operations: ProofOp[] = [];
  const claimed = new Set<NodeId>();
  for (const subject of proofSubjects(context)) {
    if (claimed.has(subject.node.id) || !proves(subject)) continue;
    claimed.add(subject.node.id);
    const removal = unitRemoval(subject.unit);
    const noteId = `proof:${subject.unit.id}`;
    removals.push(removal);
    notes.push(proofReceipt(noteId, kind, removal.id, subject.unit));
    operations.push({
      kind: "proof",
      proofKind: kind,
      removalId: removal.id,
      unitId: subject.unit.id,
      noteId,
    });
  }
  if (operations.length === 0) return null;
  return {
    ruleId: kind,
    baseRevision: context.snapshot.revision,
    removals,
    notes,
    operations,
  };
}

function proofReceipt(
  id: NoteId,
  kind: ProofKind,
  removalId: RemovalId,
  unit: ProcessingUnit,
): Note {
  return {
    id,
    kind: "proof-receipt",
    proofKind: kind,
    removalId,
    unitId: unit.id,
    path: unit.path ?? unit.nodeId,
    ranges: receiptRanges(unit),
  };
}

function receiptRanges(unit: ProcessingUnit): readonly LineRange[] {
  const { byteRange } = unit.span;
  const wholeNode = byteRange.startByte === 0
    && byteRange.endByteExclusive === unit.source.byteLength;
  if (wholeNode || unit.span.lineRange === null) return [];
  return [{ ...unit.span.lineRange }];
}
