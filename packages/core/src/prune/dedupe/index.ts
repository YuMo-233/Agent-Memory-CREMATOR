import type { NodeId, UnitId } from "../../types/identity.js";
import type { ProcessingUnit } from "../../units/types.js";
import { planCallEcho } from "./call-echo.js";
import { planSupersededByReread } from "./superseded-by-reread.js";
import { DEDUPE_CLASSES } from "./types.js";
import type {
  DedupeClass, DedupeInput, DedupePlan, DedupeRefusal, DedupeRemoval,
} from "./types.js";

export type {
  CallEchoFact, DedupeClass, DedupeClasses, DedupeFact, DedupeInput, DedupePlan,
  DedupeProof, DedupeRefusal, DedupeRefusalReason, DedupeRemoval,
  SupersededByRereadFact,
} from "./types.js";
export { DEDUPE_CLASSES } from "./types.js";
export { readPathKey } from "./identity.js";

export function planDedupe(input: DedupeInput): DedupePlan {
  const units: ProcessingUnit[] = [];
  const seen = new Set<UnitId>();
  for (const unit of input.units) {
    if (seen.has(unit.id)) continue;
    seen.add(unit.id);
    units.push(unit);
  }

  const claimed = new Set<UnitId>();
  const removals: DedupeRemoval[] = [];
  const refusals: DedupeRefusal[] = [];
  const claim = (planned: readonly DedupeRemoval[]): void => {
    for (const removal of planned) {
      if (claimed.has(removal.unitId)) continue;
      claimed.add(removal.unitId);
      removals.push(removal);
    }
  };
  const removedNodeIds = input.removedNodeIds ?? new Set<NodeId>();

  if (input.classes.supersededByReread === true) {
    claim(planSupersededByReread(units, input.nodes, removedNodeIds));
  }
  if (input.classes.callEcho === true) {
    const callEcho = planCallEcho(units, input.nodes, removedNodeIds);
    claim(callEcho.removals);
    refusals.push(...callEcho.refusals);
  }

  const counts: Record<DedupeClass, number> = Object.fromEntries(
    DEDUPE_CLASSES.map(name => [name, 0] as const),
  ) as Record<DedupeClass, number>;
  for (const removal of removals) counts[removal.rule] += 1;
  return { removals, counts, refusals };
}
