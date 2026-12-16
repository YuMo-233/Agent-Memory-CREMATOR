
import type { UnitId } from "../types/identity.js";
import type { WireAnswer, WireStamp, WireVerdictErrorCode } from "../verdicts/wire.js";
import { parseWireVerdict, WireVerdictError } from "../verdicts/wire.js";
import { canonicalIndex, orderedKeys, topLevelKeys } from "./ask-keys.js";

export const PRUNE_ANSWER_REFUSAL_CODES = [
  "missing-index",
  "duplicate-index",
  "malformed-row",
  "answer-not-an-object",
  "answer-unreadable",
  "action-not-in-grammar",
  "spans-outside-result",
] as const;

export type PruneAnswerRefusalCode = (typeof PRUNE_ANSWER_REFUSAL_CODES)[number];

export type PruneAnswerRejectionCode = "unknown-index" | "out-of-range" | "duplicate-index";

export interface PruneAnswerRowAnswered {
  readonly index: number;
  readonly unitId: UnitId;
  readonly status: "answered";
  readonly answer: WireAnswer;
  readonly keptWhole?: true;
}

export interface PruneAnswerRowRefused {
  readonly index: number;
  readonly unitId: UnitId;
  readonly status: "refused";
  readonly code: PruneAnswerRefusalCode;
  readonly message: string;
  readonly wireCode: WireVerdictErrorCode | null;
  readonly detail?: string;
}

export type PruneAnswerRow = PruneAnswerRowAnswered | PruneAnswerRowRefused;

export interface PruneAnswerRejection {
  readonly key: string;
  readonly index: number | null;
  readonly code: PruneAnswerRejectionCode;
  readonly message: string;
}

export interface PruneAnswerParse {
  readonly rows: readonly PruneAnswerRow[];
  readonly rejected: readonly PruneAnswerRejection[];
}

export interface ParsePruneAnswerOptions {
  readonly indices: readonly number[];
  readonly stamps: ReadonlyMap<number, WireStamp>;
}

export function parsePruneAnswer(
  value: unknown,
  options: ParsePruneAnswerOptions,
): PruneAnswerParse {
  const indices = checkedIndices(options);
  const assigned = new Set(indices);
  const highest = indices[indices.length - 1] ?? 0;
  const answer = readAnswer(value);
  const answered = new Map<number, WireAnswer>();
  const refusals = new Map<number, PruneAnswerRowRefused>();
  const rejected: PruneAnswerRejection[] = [];
  const refuseAll = (code: PruneAnswerRefusalCode, message: string): void => {
    for (const index of indices) {
      refusals.set(index, refusalRow(index, options, code, message, null));
    }
  };

  if (answer.kind !== "record") {
    refuseAll(answer.kind, answer.kind === "answer-unreadable"
      ? "The answer is not readable JSON; every unit is kept."
      : "The answer is not one JSON object; every unit is kept.");
  } else {
    const duplicates = new Set(answer.duplicateKeys);
    for (const key of orderedKeys(answer.record)) {
      const index = canonicalIndex(key);
      if (index === null) {
        rejected.push({ key, index: null, code: "unknown-index",
          message: `Key ${JSON.stringify(key)} is not an index; no unit is affected.` });
      } else if (duplicates.has(key)) {
        if (assigned.has(index)) {
          refusals.set(index, refusalRow(index, options, "duplicate-index",
            `Index ${key} appears more than once; that unit is kept.`, null));
        } else {
          rejected.push({ key, index, code: "duplicate-index",
            message: `Index ${key} appears more than once; no unit is affected.` });
        }
      } else if (!assigned.has(index)) {
        const outOfRange = index < 1 || index > highest;
        rejected.push({
          key, index,
          code: outOfRange ? "out-of-range" : "unknown-index",
          message: outOfRange
            ? `Index ${key} is outside the assigned range; no unit is affected.`
            : `Index ${key} was not assigned by this ask; no unit is affected.`,
        });
      } else {
        try {
          answered.set(index, parseWireVerdict(answer.record[key], stampAt(options, index)));
        } catch (error) {
          const wireCode = error instanceof WireVerdictError ? error.code : null;
          refusals.set(index,
            refusalRow(index, options, "malformed-row", messageOf(error), wireCode));
        }
      }
    }
    for (const index of indices) {
      if (answered.has(index) || refusals.has(index)) continue;
      refusals.set(index, refusalRow(index, options, "missing-index",
        `No decision was given for index ${String(index)}; that unit is kept.`, null));
    }
  }

  const rows: PruneAnswerRow[] = indices.map(index => {
    const verdict = answered.get(index);
    if (verdict !== undefined) {
      return { index, unitId: stampAt(options, index).unitId, status: "answered", answer: verdict };
    }
    return refusals.get(index) ?? refusalRow(index, options, "missing-index",
      `No decision was given for index ${String(index)}; that unit is kept.`, null);
  });
  return { rows, rejected };
}

function checkedIndices(options: ParsePruneAnswerOptions): readonly number[] {
  if (options.indices.length === 0) {
    throw new RangeError("indices must name at least one assigned index.");
  }
  const sorted = [...options.indices].sort((left, right) => left - right);
  for (const [position, index] of sorted.entries()) {
    if (!Number.isSafeInteger(index) || index < 1) {
      throw new RangeError("Every assigned index must be a positive safe integer.");
    }
    if (position > 0 && sorted[position - 1] === index) {
      throw new RangeError(`Assigned index ${index} is duplicated.`);
    }
    stampAt(options, index);
  }
  return sorted;
}

function stampAt(options: ParsePruneAnswerOptions, index: number): WireStamp {
  const stamp = options.stamps.get(index);
  if (stamp === undefined) throw new RangeError(`No stamp for index ${String(index)}.`);
  if (typeof stamp.unitId !== "string" || stamp.unitId.length === 0) {
    throw new RangeError(`The stamp for index ${String(index)} has an empty unit id.`);
  }
  if (!Number.isSafeInteger(stamp.answeredInRound)) {
    throw new RangeError(`The stamp for index ${String(index)} has a non-integer round.`);
  }
  return stamp;
}

function refusalRow(
  index: number,
  options: ParsePruneAnswerOptions,
  code: PruneAnswerRefusalCode,
  message: string,
  wireCode: WireVerdictErrorCode | null,
): PruneAnswerRowRefused {
  const unitId = stampAt(options, index).unitId;
  return { index, unitId, status: "refused", code, message, wireCode };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ReadAnswer =
  | {
      readonly kind: "record";
      readonly record: Record<string, unknown>;
      readonly duplicateKeys: readonly string[];
    }
  | { readonly kind: "answer-not-an-object" }
  | { readonly kind: "answer-unreadable" };

function readAnswer(value: unknown): ReadAnswer {
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return { kind: "answer-unreadable" };
    }
    if (!isRecord(parsed)) return { kind: "answer-not-an-object" };
    const counts = new Map<string, number>();
    for (const key of topLevelKeys(value) ?? []) counts.set(key, (counts.get(key) ?? 0) + 1);
    return {
      kind: "record",
      record: parsed,
      duplicateKeys: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
    };
  }
  if (!isRecord(value)) return { kind: "answer-not-an-object" };
  return { kind: "record", record: value, duplicateKeys: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
