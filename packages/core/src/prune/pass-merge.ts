
import type { UnitId } from "../types/identity.js";
import type { ProcessingUnit, UnitKind } from "../units/types.js";
import { keepsEveryLine } from "../verdicts/plan.js";
import type { KeptLineSpan } from "../verdicts/types.js";
import type { WireAnswer, WireVerdictErrorCode } from "../verdicts/wire.js";
import type { PruneAnswerRejection, PruneAnswerRefusalCode } from "./ask-answer.js";
import { isTwoVerdictGrammar } from "./ask-message.js";
import type { DedupeClass, DedupeProof } from "./dedupe/types.js";
import type { PrunePassPlan } from "./pass.js";
import { gateRemovals, unlocatedIdentities } from "./survivors.js";
import type { RemovalCancellation, RemovalClaim } from "./survivors.js";
import type { Level1Proof, Level1Rule } from "./types.js";
import { coversWholeResult, normalizeWireTwoVerdictAnswer } from "./two-verdict.js";

export interface PruneL1Removal {
  readonly unitId: UnitId;
  readonly origin: "l1";
  readonly action: "forgetall";
  readonly rule: Level1Rule;
  readonly proof: Level1Proof;
}

export interface PruneDedupeRemoval {
  readonly unitId: UnitId;
  readonly origin: "dedupe";
  readonly rule: DedupeClass;
  readonly proof: DedupeProof;
}

export type PruneL2Removal =
  | {
      readonly unitId: UnitId;
      readonly origin: "l2";
      readonly action: "keeplines";
      readonly ranges: readonly KeptLineSpan[];
      readonly keeplinesSummary?: string;
      readonly answeredInRound: number;
    }
  | {
      readonly unitId: UnitId;
      readonly origin: "l2";
      readonly action: "forgetlines";
      readonly ranges: readonly KeptLineSpan[];
      readonly forgetlinesSummary?: string;
      readonly answeredInRound: number;
    }
  | {
      readonly unitId: UnitId;
      readonly origin: "l2";
      readonly action: "forgetall";
      readonly summary: string | null;
      readonly answeredInRound: number;
    };

export type PruneRemoval = PruneL1Removal | PruneL2Removal | PruneDedupeRemoval;

export interface PrunePassRefusal {
  readonly unitId: UnitId;
  readonly index: number;
  readonly code: PruneAnswerRefusalCode;
  readonly message: string;
  readonly wireCode: WireVerdictErrorCode | null;
  readonly answerIndex: number | null;
}

export interface PrunePassRejection extends PruneAnswerRejection {
  readonly answerIndex: number;
}

export interface PruneWithheldVerdict {
  readonly unitId: UnitId;
  readonly kind: UnitKind;
  readonly action: "keepall" | "keeplines" | "forgetlines" | "forgetall";
  readonly answeredInRound: number;
  readonly keepWhole: boolean;
}

export interface PruneWholeKeep {
  readonly unitId: UnitId;
  readonly action: "keeplines" | "keepall";
}

export interface PrunePassApplication {
  readonly removals: readonly PruneRemoval[];
  readonly kept: readonly UnitId[];
  readonly withheld?: readonly PruneWithheldVerdict[];
  readonly refused: readonly PrunePassRefusal[];
  readonly rejected: readonly PrunePassRejection[];
  readonly cancellations?: readonly RemovalCancellation<Level1Rule | DedupeClass | "verdict">[];
  readonly wholeKeeps?: readonly PruneWholeKeep[];
}

export function mergePass(
  plan: PrunePassPlan,
  verdicts: ReadonlyMap<UnitId, WireAnswer>,
  refusals: ReadonlyMap<UnitId, PrunePassRefusal>,
  rejected: readonly PrunePassRejection[],
): PrunePassApplication {
  const normalized = normalizeAnswers(plan, verdicts, refusals);
  const removed = new Map<UnitId, PruneRemoval>();
  for (const removal of plan.l1.removals) {
    removed.set(removal.unitId, {
      unitId: removal.unitId, origin: "l1", action: "forgetall",
      rule: removal.rule, proof: removal.proof,
    });
  }
  for (const removal of plan.dedupe.removals) {
    removed.set(removal.unitId, {
      unitId: removal.unitId, origin: "dedupe", rule: removal.rule, proof: removal.proof,
    });
  }
  const withheldAnswers = new Map<UnitId, WireAnswer>();
  for (const [unitId, answer] of normalized.verdicts) {
    if (plan.askOnly.has(unitId)) { withheldAnswers.set(unitId, answer); continue; }
    if (removed.has(unitId)) continue;
    const removal = l2Removal(unitId, answer);
    if (removal !== null) removed.set(unitId, removal);
  }

  const claims: RemovalClaim<Level1Rule | DedupeClass | "verdict">[] = [];
  for (const removal of removed.values()) {
    const claim = claimOf(removal);
    if (claim !== null) claims.push(claim);
  }
  const removableUnits = plan.units.filter(unit => unit.apply !== "withheld");
  const cancellations = gateRemovals(plan.contents, claims,
    unlocatedIdentities(removableUnits, plan.contents));
  const cancelled = new Set(cancellations.map(entry => entry.unitId));
  for (const unitId of cancelled) removed.delete(unitId);

  const removals: PruneRemoval[] = [];
  const kept: UnitId[] = [];
  const withheld: PruneWithheldVerdict[] = [];
  const denied: PrunePassRefusal[] = [];
  for (const unit of plan.units) {
    const removal = removed.get(unit.id);
    if (removal !== undefined && !cancelled.has(unit.id)) removals.push(removal);
    else kept.push(unit.id);
    const answer = withheldAnswers.get(unit.id);
    if (answer !== undefined && plan.askOnly.has(unit.id) && removal === undefined) {
      withheld.push({ unitId: unit.id, kind: unit.kind, action: answer.verdict.action,
        answeredInRound: answer.verdict.answeredInRound, ...keepWholeOf(answer, unit) });
    }
    const refusal = normalized.refusals.get(unit.id);
    if (refusal !== undefined) denied.push(refusal);
  }
  const twoVerdict = isTwoVerdictGrammar(plan.grammar ?? "3option");
  const wholeKeeps: PruneWholeKeep[] = [];
  const unitsById = new Map(plan.units.map(unit => [unit.id, unit] as const));
  for (const [unitId, answer] of verdicts) {
    if (plan.askOnly.has(unitId) || removed.has(unitId)) continue;
    const unit = unitsById.get(unitId);
    if (unit === undefined || !wholeKeepOf(answer, unit, twoVerdict)) continue;
    wholeKeeps.push({ unitId,
      action: answer.verdict.action === "keepall" ? "keepall" : "keeplines" });
  }
  return { removals, kept, withheld, refused: denied, rejected, cancellations, wholeKeeps };
}

interface NormalizedAnswers {
  readonly verdicts: ReadonlyMap<UnitId, WireAnswer>;
  readonly refusals: ReadonlyMap<UnitId, PrunePassRefusal>;
}

function normalizeAnswers(
  plan: PrunePassPlan,
  verdicts: ReadonlyMap<UnitId, WireAnswer>,
  refusals: ReadonlyMap<UnitId, PrunePassRefusal>,
): NormalizedAnswers {
  const twoVerdict = isTwoVerdictGrammar(plan.grammar ?? "3option");
  const units = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const indices = new Map(plan.askRows.map(row => [row.unit.id, row.index] as const));
  const normalized = new Map<UnitId, WireAnswer>();
  const refused = new Map(refusals);
  for (const [unitId, answer] of verdicts) {
    if (!twoVerdict && answer.verdict.action !== "keeplines") {
      normalized.set(unitId, answer);
      continue;
    }
    const outcome = normalizeWireTwoVerdictAnswer(answer, lineCountOf(units.get(unitId)));
    if (outcome.status === "answered") {
      normalized.set(unitId, outcome.answer);
      continue;
    }
    if (plan.askOnly.has(unitId) && outcome.code === "action-not-in-grammar") {
      normalized.set(unitId, answer);
      continue;
    }
    const index = indices.get(unitId);
    if (index === undefined) {
      throw new RangeError(
        `A ${String(plan.grammar)} decision names unit ${unitId}, which this pass never asked about.`,
      );
    }
    refused.set(unitId, {
      unitId, index, code: outcome.code, message: outcome.message,
      wireCode: null, answerIndex: null,
    });
  }
  return { verdicts: normalized, refusals: refused };
}

function lineCountOf(unit: ProcessingUnit | undefined): number | null {
  const range = unit?.span.lineRange;
  if (range === null || range === undefined) return null;
  const count = range.endLineInclusive - range.startLine + 1;
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

function keepWholeOf(answer: WireAnswer, unit: ProcessingUnit): { keepWhole: boolean } {
  const verdict = answer.verdict;
  if (verdict.action === "keepall") return { keepWhole: true };
  if (verdict.action === "keeplines") {
    const count = lineCountOf(unit);
    return { keepWhole: count !== null && coversWholeResult(verdict.ranges, count) };
  }
  return { keepWhole: false };
}

function wholeKeepOf(answer: WireAnswer, unit: ProcessingUnit, twoVerdict: boolean): boolean {
  if (keepsEveryLine(answer.verdict, unit)) return true;
  return twoVerdict && answer.verdict.action === "keepall";
}

function claimOf(
  removal: PruneRemoval,
): RemovalClaim<Level1Rule | DedupeClass | "verdict"> | null {
  if (removal.origin === "l1") {
    if (removal.rule === "stale-exact-reread" && removal.proof.rule === "stale-exact-reread") {
      return { unitId: removal.unitId, rule: removal.rule, origin: "l1",
        survivorUnitId: removal.proof.survivorUnitId,
        cancelsOnContentLoss: true };
    }
    if (removal.rule === "byte-identical-duplicates"
      && removal.proof.rule === "byte-identical-duplicates") {
      return { unitId: removal.unitId, rule: removal.rule, origin: "l1",
        survivorUnitId: removal.proof.keptUnitId,
        cancelsOnContentLoss: true };
    }
    return { unitId: removal.unitId, rule: removal.rule, origin: "l1",
      survivorUnitId: null, cancelsOnContentLoss: false };
  }
  if (removal.origin === "dedupe") {
    return { unitId: removal.unitId, rule: removal.rule, origin: "dedupe",
      survivorUnitId: removal.proof.witnessUnitId,
      cancelsOnContentLoss: removal.rule !== "call-echo" };
  }
  if (removal.action !== "forgetall") return null;
  return { unitId: removal.unitId, rule: "verdict", origin: "l2",
    survivorUnitId: null, cancelsOnContentLoss: true };
}

function l2Removal(unitId: UnitId, answer: WireAnswer): PruneL2Removal | null {
  const verdict = answer.verdict;
  if (verdict.action === "keepall") return null;
  if (verdict.action === "keeplines") {
    return {
      unitId, origin: "l2", action: "keeplines", ranges: verdict.ranges,
      answeredInRound: verdict.answeredInRound,
      ...(answer.keeplinesSummary === undefined ? {} : { keeplinesSummary: answer.keeplinesSummary }),
    };
  }
  if (verdict.action === "forgetlines") {
    return {
      unitId, origin: "l2", action: "forgetlines", ranges: verdict.ranges,
      answeredInRound: verdict.answeredInRound,
      ...(answer.forgetlinesSummary === undefined
        ? {} : { forgetlinesSummary: answer.forgetlinesSummary }),
    };
  }
  return {
    unitId, origin: "l2", action: "forgetall", summary: verdict.summary,
    answeredInRound: verdict.answeredInRound,
  };
}
