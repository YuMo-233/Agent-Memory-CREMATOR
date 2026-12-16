import type { UnitId } from "../types/identity.js";
import type { ProcessingUnit } from "../units/types.js";

export type VerdictAction = "keepall" | "keeplines" | "forgetall" | "forgetlines";

export interface KeptLineSpan {
  readonly from: number;
  readonly to: number;
}

interface VerdictBase {
  readonly unitId: UnitId;
  readonly answeredInRound: number;
}

export interface KeepAllVerdict extends VerdictBase {
  readonly action: "keepall";
}

export interface KeepLinesVerdict extends VerdictBase {
  readonly action: "keeplines";
  readonly ranges: readonly KeptLineSpan[];
}

export interface ForgetLinesVerdict extends VerdictBase {
  readonly action: "forgetlines";
  readonly ranges: readonly KeptLineSpan[];
}

export interface ForgetAllVerdict extends VerdictBase {
  readonly action: "forgetall";
  readonly summary: string | null;
}

export type Verdict = KeepAllVerdict | KeepLinesVerdict | ForgetAllVerdict | ForgetLinesVerdict;

export interface VerdictBatch {
  readonly round: number;
  readonly verdicts: readonly Verdict[];
}

export interface VerdictState {
  readonly round: number;
  readonly units: readonly ProcessingUnit[];
  readonly verdicts: readonly Verdict[];
}
