import type { UnitId } from "../types/identity.js";
import type { ProcessingUnit } from "../units/types.js";
import type { Verdict, VerdictState } from "./types.js";

export type JudgeOutcome =
  | { readonly status: "accepted" }
  | { readonly status: "duplicate"; readonly existing: Verdict }
  | { readonly status: "stale-round" }
  | { readonly status: "unknown-unit" };

export interface VerdictTrackerOptions {
  readonly units: readonly ProcessingUnit[];
  readonly round?: number;
}

export class VerdictTracker {
  #round: number;
  readonly #order: readonly ProcessingUnit[];
  readonly #units: ReadonlyMap<UnitId, ProcessingUnit>;
  readonly #verdicts = new Map<UnitId, Verdict>();

  constructor(options: VerdictTrackerOptions) {
    const round = options.round ?? 0;
    if (!Number.isSafeInteger(round) || round < 0) {
      throw new Error("The decision round must be a non-negative safe integer");
    }
    const units = new Map<UnitId, ProcessingUnit>();
    for (const unit of options.units) {
      if (units.has(unit.id)) {
        throw new Error(`Duplicate processing unit ${unit.id} in one decision window`);
      }
      units.set(unit.id, unit);
    }
    this.#round = round;
    this.#order = [...options.units];
    this.#units = units;
  }

  get round(): number {
    return this.#round;
  }

  pending(): readonly ProcessingUnit[] {
    return this.#order.filter(unit => !this.#verdicts.has(unit.id));
  }

  isComplete(): boolean {
    return this.#order.every(unit => this.#verdicts.has(unit.id));
  }

  judge(verdict: Verdict): JudgeOutcome {
    if (!this.#units.has(verdict.unitId)) return { status: "unknown-unit" };
    if (verdict.answeredInRound !== this.#round) return { status: "stale-round" };
    const existing = this.#verdicts.get(verdict.unitId);
    if (existing !== undefined) return { status: "duplicate", existing };
    this.#verdicts.set(verdict.unitId, { ...verdict });
    return { status: "accepted" };
  }

  nextRound(): number {
    this.#round += 1;
    return this.#round;
  }

  state(): VerdictState {
    const verdicts: Verdict[] = [];
    for (const unit of this.#order) {
      const verdict = this.#verdicts.get(unit.id);
      if (verdict !== undefined) verdicts.push({ ...verdict });
    }
    return { round: this.#round, units: this.#order, verdicts };
  }
}
