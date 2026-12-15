import type { LineRange, UnitId } from "../types/identity.js";

export interface EpochCall {
  readonly callId: string;
  readonly turnIndex: number;
}

export interface EpochDecision {
  readonly turn: number;
  readonly unitId: UnitId;
  readonly ranges: readonly LineRange[];
}

export interface AppliedRemoval {
  readonly unitId: UnitId;
  readonly ranges: readonly LineRange[];
}

export interface EpochSameTurnGroup {
  readonly turnIndex: number;
  readonly callIds: readonly string[];
}

export interface Epoch {
  readonly epochIndex: number;
  readonly firstCallId: string;
  readonly lastCallId: string;
  readonly firstTurnIndex: number;
  readonly lastTurnIndex: number;
  readonly callCount: number;
  readonly callIds: readonly string[];
  readonly appliedRemovalSet: string;
  readonly basePrefixRequired: true;
  readonly sameTurnGroups: readonly EpochSameTurnGroup[];
  readonly activatedUnitIds: readonly UnitId[];
}
