
import type { PendingWindowUnit } from './window-state.js';

export interface WindowLandedUnit {
  readonly unitId: string;
  readonly kind: PendingWindowUnit['kind'];
  readonly byteLength: number;
  readonly receiptBytes?: number;
  readonly recallId: string;
}

export function windowLandedUnits(
  units: readonly PendingWindowUnit[],
  receiptBytes: ReadonlyMap<string, number>,
): readonly WindowLandedUnit[] {
  return units.map((unit) => {
    const receipt = receiptBytes.get(unit.unitId);
    return {
      unitId: unit.unitId, kind: unit.kind, byteLength: unit.byteLength,
      ...(receipt === undefined ? {} : { receiptBytes: receipt }),
      recallId: unit.recallId,
    };
  });
}

export function windowFallbackUnitFields(
  units: readonly PendingWindowUnit[],
): {
  readonly unitIds: readonly string[];
  readonly recallIds: readonly string[];
  readonly byteLengths: readonly number[];
} {
  const landed = windowLandedUnits(units, new Map<string, number>());
  return {
    unitIds: landed.map(unit => unit.unitId),
    recallIds: landed.map(unit => unit.recallId),
    byteLengths: landed.map(unit => unit.byteLength),
  };
}
