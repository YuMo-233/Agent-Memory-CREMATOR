import type { RulePlan } from "../rules/types.js";
import type { ByteRange } from "../types/identity.js";
import { computeInvalidation } from "../units/invalidation.js";
import type { InvalidatedUnit } from "../units/invalidation.js";
import { UnitTracker } from "../units/tracker.js";
import type { ProcessingUnit } from "../units/types.js";
import type { CheckContext } from "./context.js";
import { reporter } from "./context.js";

export function checkInvalidation(c: CheckContext, plans: readonly RulePlan[]): void {
  if (!hasWrite(c)) return;
  const tracker = new UnitTracker({
    sessionId: c.value.snapshot.sessionId,
    barBytes: c.value.config.protocol.barBytes,
  });
  const invalidation = computeInvalidation({ snapshot: c.value.snapshot, units: tracker.units(c.value.snapshot) });
  if (invalidation.units.length === 0) return;
  for (const plan of plans) {
    plan.operations.forEach((op, index) => {
      if (op.kind !== "verdict" && op.kind !== "proof") return;
      const row = invalidation.byUnit.get(op.unitId);
      if (row === undefined) return;
      const removal = plan.removals.find(candidate => candidate.id === op.removalId);
      if (removal === undefined || removal.sources.length !== 1) return;
      const only = removal.sources[0];
      if (only === undefined || only.source.nodeId !== row.unit.nodeId) return;
      if (coversWholeSpan(only.ranges, row.unit)) return;
      reporter(c, plan.ruleId, index)("edit-outside-coverage", detailFor(row), row.unit.nodeId);
    });
  }
}

function hasWrite(c: CheckContext): boolean {
  return c.value.snapshot.nodes.some(node => node.kind === "tool-result" && node.evidence.kind === "write");
}

function coversWholeSpan(ranges: readonly ByteRange[], unit: ProcessingUnit): boolean {
  if (ranges.length !== 1) return false;
  const only = ranges[0];
  return only !== undefined
    && only.startByte === unit.span.byteRange.startByte
    && only.endByteExclusive === unit.span.byteRange.endByteExclusive;
}

function detailFor(row: InvalidatedUnit): string {
  const path = row.unit.path ?? row.write.pathKey;
  return `A partial removal holds lines of ${path} that the write at step `
    + `${String(row.write.atStep)} (node ${row.write.nodeId}, path ${row.write.pathKey}) replaced;`
    + " the kept ranges are not current file state";
}
