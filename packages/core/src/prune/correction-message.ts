
import type { PrunePlanGrammar } from "../config.js";
import type { PruneAnswerRefusalCode } from "./ask-answer.js";
import type { PruneAskRow } from "./ask-message.js";
import { isTwoVerdictGrammar, pruneAskFinalLineOf, renderPruneAskRows } from "./ask-message.js";

export const PRUNE_CORRECTION_COMPOSITE =
  '{"3":{"keeplines":[[88,95],"the TODO block superseded by the later edit"]},'
  + '"5":{"forgetall":"a stale config grep"}}';

function compositeFor(refused: readonly PruneAskRow[], totalRows: number): string {
  const example = JSON.parse(PRUNE_CORRECTION_COMPOSITE) as Record<string, unknown>;
  const keys = Object.keys(example);
  const refusedKeys = new Set(refused.map(row => String(row.index)));
  if (!keys.some(key => refusedKeys.has(key))) return PRUNE_CORRECTION_COMPOSITE;
  const rekeyed: Record<string, unknown> = {};
  for (const [at, key] of keys.entries()) {
    rekeyed[String(totalRows + 1 + at)] = example[key];
  }
  return JSON.stringify(rekeyed);
}

const POLICY_LINE =
  "keeplines keeps the named ranges (1-based, counted on that unit's own lines); the rest is "
  + "replaced by a required summary, a few words, aim under 15, never over 25. forgetall replaces "
  + "the whole unit with its summary. A missing, unknown or repeated key refuses that unit, and a "
  + "refused unit keeps.";

export interface PruneCorrectionReason {
  readonly index: number;
  readonly code: PruneAnswerRefusalCode;
  readonly detail?: string;
}

export interface PruneCorrectionInput {
  readonly refused: readonly PruneAskRow[];
  readonly totalRows: number;
  readonly reasons: readonly PruneCorrectionReason[];
  readonly grammar?: PrunePlanGrammar;
}

function reasonClause(code: PruneAnswerRefusalCode, index: number, detail?: string): string {
  const finer = detail === undefined ? null : detailClause(detail, index);
  if (finer !== null) return finer;
  switch (code) {
    case "missing-index":
      return `index ${String(index)} had no decision`;
    case "duplicate-index":
      return `index ${String(index)} appeared twice`;
    case "malformed-row":
      return `index ${String(index)} is not a readable decision`;
    case "answer-not-an-object":
      return "the answer was not one JSON object";
    case "answer-unreadable":
      return "the answer was not readable JSON";
    case "action-not-in-grammar":
      return `index ${String(index)} used an action this grammar does not offer`;
    case "spans-outside-result":
      return `index ${String(index)} named a line outside its own line count`;
    default:
      return `index ${String(index)} was not answered`;
  }
}

function detailClause(detail: string, index: number): string | null {
  if (detail === "mixed-keys") {
    return `index ${String(index)} had more than one action key or an extra key`;
  }
  if (detail === "summary-missing") {
    return `index ${String(index)} forgot without a summary`;
  }
  if (detail === "summary-too-long") {
    return `index ${String(index)} was once refused for the length of its summary; this build accepts any length`;
  }
  if (detail === "bad-range") {
    return `index ${String(index)} had malformed keeplines ranges`;
  }
  if (detail === "ranges-unordered") {
    return `index ${String(index)} had keeplines ranges out of order`;
  }
  return null;
}

const JSONL_CORRECTION_ANSWER = [
  "Answer again, once, with one JSON object per row on its own line, same indices, nothing else:",
  "",
  '{"N":{"forgetall":true,"summary":"<summary>"}}',
  '{"N":{"keeplines":[[start,end], ...],"summary":"<summary>"}}',
].join("\n");

export function pruneCorrectionMessage(input: PruneCorrectionInput): string {
  const { refused, totalRows, reasons } = input;
  const grammar = input.grammar ?? "3option";
  if (refused.length === 0) {
    throw new RangeError("A correction turn asks at least one refused row.");
  }
  if (!Number.isSafeInteger(totalRows) || totalRows < refused.length) {
    throw new RangeError("totalRows must be a safe integer at least the refused row count.");
  }
  const byIndex = new Map(reasons.map(reason => [reason.index, reason] as const));
  const clauses: string[] = [];
  for (const row of refused) {
    const reason = byIndex.get(row.index);
    if (reason === undefined) {
      throw new RangeError(`No refusal reason for refused index ${String(row.index)}.`);
    }
    const clause = reasonClause(reason.code, row.index, reason.detail);
    if (clauses[clauses.length - 1] !== clause) clauses.push(clause);
  }
  const opening = `Your previous answer could not be applied for ${String(refused.length)} of `
    + `${String(totalRows)} rows: ${clauses.join("; ")}. Those rows have no decision yet. This `
    + "turn asks those rows only; the rows you answered are accepted — do not answer them again.";
  if (isTwoVerdictGrammar(grammar)) {
    return [
      opening,
      "",
      renderPruneAskRows(refused, { grammar }),
      "",
      JSONL_CORRECTION_ANSWER,
    ].join("\n");
  }
  return [
    opening,
    "",
    renderPruneAskRows(refused, { grammar }),
    "",
    "Answer again, once, with exactly one JSON object, one key per row above, same indices:",
    "",
    compositeFor(refused, totalRows),
    "",
    POLICY_LINE,
    "",
    `Answer with one JSON object for the rows above and nothing else. ${pruneAskFinalLineOf(grammar)}`,
  ].join("\n");
}
