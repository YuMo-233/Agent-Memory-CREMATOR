import type { RevertAppend, RevertNodeAppend, RevertPlan } from "../revert/types.js";
import { freedBytesOf, revertCost } from "../revert/cost.js";
import type { TranscriptNode } from "../types/transcript.js";
import type { UnitId } from "../types/identity.js";
import type { Candidate } from "./candidate.js";
import type { CheckContext, Report } from "./context.js";
import { reporter } from "./context.js";
import { renderedNoteId } from "./render.js";
import type { RenderedRecord } from "./types.js";

export interface RevertApplication {
  readonly plan: RevertPlan;
  readonly unitIds: readonly UnitId[];
  readonly receipts: readonly RenderedRecord[];
}

interface ForgottenUnit {
  readonly index: number;
  readonly unitId: UnitId;
  readonly receipt: RenderedRecord;
  readonly freedBytes: number;
}

export function checkRevertApplication(c: CheckContext, candidate: Candidate): void {
  const report = reporter(c, null, null);
  const revert = candidate.revert;
  if (revert === null) {
    report("invalid-plan", "A decision application holds no revert plan");
    return;
  }
  const nodes = c.value.snapshot.nodes;
  const plan = revert.plan;
  if (!Number.isSafeInteger(plan.cutIndex) || plan.cutIndex < 0 || plan.cutIndex > nodes.length) {
    report("invalid-plan", "A revert cut must name a node boundary inside the transcript");
    return;
  }
  if (plan.baseRevision !== c.value.snapshot.revision) {
    report("stale-revision",
      `Revert plan revision ${plan.baseRevision} differs from snapshot ${c.value.snapshot.revision}`);
  }
  const forgotten = forgottenUnits(c, candidate, report);
  if (forgotten === null) return;

  if (!forgotten.has(plan.cutIndex)) {
    report("invalid-plan", "A revert cut must fall on a forgotten node");
  }
  for (const index of forgotten.keys()) {
    if (index >= plan.cutIndex) continue;
    report("unaccounted-removal",
      "A declared decision removal lies before the cut and would not be applied", nodeIdAt(nodes, index));
  }

  const expectedSurvivors = nodes.slice(plan.cutIndex)
    .filter((_, offset) => !forgotten.has(plan.cutIndex + offset))
    .map(node => node.id);
  if (!sameIds(plan.survivors, expectedSurvivors)) {
    report("invalid-plan", "Survivors differ from the nodes after the cut minus the forgotten ones");
  }
  checkAppends(nodes, plan, forgotten, candidate, report);
  checkPerNode(nodes, plan, forgotten, report);
  checkCost(plan, forgotten, nodes, report);
  const expectedUnits = [...forgotten.entries()].sort((a, b) => a[0] - b[0]).map(([, unit]) => unit.unitId);
  if (!sameIds(revert.unitIds, expectedUnits)) {
    report("invalid-plan", "Approved unit ids differ from the forgotten units in transcript order");
  }
}

function forgottenUnits(
  c: CheckContext, candidate: Candidate, report: Report,
): ReadonlyMap<number, ForgottenUnit> | null {
  const receipts = new Map(candidate.revert?.receipts.map(record => [record.recordId, record]) ?? []);
  const nodes = c.value.snapshot.nodes;
  const result = new Map<number, ForgottenUnit>();
  for (const plan of c.value.plans) for (const op of plan.operations) {
    if (op.kind !== "verdict" && op.kind !== "proof") continue;
    const removal = plan.removals.find(candidate => candidate.id === op.removalId);
    const source = removal?.sources[0];
    const index = source === undefined ? -1 : nodes.findIndex(node => node.id === source.source.nodeId);
    const receipt = receipts.get(renderedNoteId(c.value, plan.ruleId, op.noteId));
    if (source === undefined || index < 0 || receipt === undefined) {
      report("invalid-note", `A ${op.kind} removal lacks its node or its rendered tombstone`, source?.source.nodeId ?? null);
      return null;
    }
    if (result.has(index)) {
      report("invalid-plan", "Two reverted units share one node; a revert anchors one tombstone per node",
        nodes[index]?.id ?? null);
      return null;
    }
    result.set(index, { index, unitId: op.unitId, receipt,
      freedBytes: freedBytesOf(source.ranges) });
  }
  return result;
}

function checkAppends(
  nodes: readonly TranscriptNode[], plan: RevertPlan, forgotten: ReadonlyMap<number, ForgottenUnit>,
  candidate: Candidate, report: Report,
): void {
  const expected: RevertAppend[] = [];
  let anchor: string | null = plan.cutIndex > 0 ? (nodes[plan.cutIndex - 1]?.id ?? null) : null;
  for (let index = plan.cutIndex; index < nodes.length; index++) {
    const node = nodes[index], unit = forgotten.get(index);
    if (node === undefined) break;
    if (unit === undefined) { anchor = node.id; continue; }
    expected.push({ afterNodeId: anchor, noteId: unit.receipt.recordId });
  }
  const rendered = new Set(candidate.appendRecords.map(record => record.recordId));
  for (const append of plan.appends) {
    if (!rendered.has(append.noteId)) {
      report("invalid-note", "A revert append names no rendered tombstone", append.afterNodeId);
    }
  }
  if (!sameIds(plan.appends.map(append => append.noteId), expected.map(append => append.noteId))) {
    report("invalid-note", "A revert plan must anchor exactly one tombstone per forgotten node after the cut");
    return;
  }
  if (!sameIds(plan.appends.map(append => append.afterNodeId ?? ""),
    expected.map(append => append.afterNodeId ?? ""))) {
    report("adjacency-changed",
      "The tombstones differ from the survivors and the prefix tail the cut leaves in place");
  }
}

function checkPerNode(
  nodes: readonly TranscriptNode[], plan: RevertPlan,
  forgotten: ReadonlyMap<number, ForgottenUnit>, report: Report,
): void {
  const perNode: readonly RevertNodeAppend[] = Array.isArray(plan.perNode) ? plan.perNode : [];
  const expected = [...forgotten.entries()]
    .filter(([index]) => index >= plan.cutIndex)
    .sort((a, b) => a[0] - b[0]);
  if (perNode.length !== forgotten.size || perNode.length !== expected.length) {
    report("invalid-plan", "A revert plan must name one per-node replacement per forgotten node");
    return;
  }
  if (!sameIds(perNode.map(entry => entry.nodeId), expected.map(([index]) => nodeIdAt(nodes, index) ?? ""))) {
    report("invalid-plan", "Per-node replacements differ from the forgotten nodes in transcript order");
    return;
  }
  if (!sameIds(perNode.map(entry => entry.noteId), expected.map(([, unit]) => unit.receipt.recordId))) {
    report("invalid-note", "A per-node replacement does not hold its own node's tombstone");
    return;
  }
  if (!sameIds(perNode.map(entry => entry.noteId), plan.appends.map(append => append.noteId))) {
    report("invalid-plan", "The per-node shape and the batched appends must name the same tombstones");
  }
}

function checkCost(
  plan: RevertPlan, forgotten: ReadonlyMap<number, ForgottenUnit>,
  nodes: readonly TranscriptNode[], report: Report,
): void {
  const cost: unknown = plan.cost;
  if (typeof cost !== "object" || cost === null) {
    report("invalid-plan", "A revert plan must have a cost");
    return;
  }
  const fields = cost as Readonly<Record<string, unknown>>;
  for (const key of ["cutIndex", "freedBytes", "keptBytes", "receiptBytes", "netFreedBytes"]) {
    if (typeof fields[key] !== "number" || !Number.isSafeInteger(fields[key])) {
      report("invalid-plan", `A revert cost must have an integral ${key}`);
      return;
    }
  }
  for (const key of ["freedBytes", "keptBytes", "receiptBytes"]) {
    if ((fields[key] as number) < 0) {
      report("invalid-plan", `A revert cost must not have a negative ${key}`);
      return;
    }
  }
  if (fields["cutIndex"] !== plan.cutIndex) {
    report("invalid-plan", "A revert cost must describe the plan's own cut");
  }
  const computed = revertCost({
    nodes: nodes.map((node, index) => {
      const unit = forgotten.get(index);
      return { id: node.id, nodeId: node.id, byteLength: node.bytes.length,
        ...(unit === undefined ? {} : { freedByteLength: unit.freedBytes }) };
    }),
    forgotten: new Set(forgotten.keys()),
    cutIndex: plan.cutIndex,
    receiptBytes: index => forgotten.get(index)?.receipt.bytes.length ?? 0,
  });
  if (computed.freedBytes !== fields["freedBytes"] || computed.keptBytes !== fields["keptBytes"]
    || computed.receiptBytes !== fields["receiptBytes"]
    || computed.netFreedBytes !== fields["netFreedBytes"]) {
    report("invalid-plan", "A revert cost differs from the byte arithmetic for its cut");
  }
}

function nodeIdAt(nodes: readonly TranscriptNode[], index: number): string | null {
  return nodes[index]?.id ?? null;
}
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}
