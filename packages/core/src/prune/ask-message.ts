
import type { PrunePlanGrammar } from "../config.js";
import {
  KEEP_WHOLE_SUMMARY, oneLine, PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT, PRUNE_ASK_SYSTEM_PROMPT,
} from "../rules/assets.js";
import type { ProcessingUnit } from "../units/types.js";
import type { PruneCarryEntry } from "./ask-carry.js";
import { isRefusedPruneAnchor } from "./anchor.js";
import type { PruneAnchorResult } from "./anchor.js";

export const PRUNE_ASK_TABLE_HEADING =
  "Units still in memory, by assigned index. Each row begins with the index you answer with and "
  + "names two lines of that unit's content by number.";

export const PRUNE_ASK_FINAL_LINE =
  "Answer with one JSON object that maps every index above to its decision, one entry per index: "
  + '{"1":{"keepall":true},"2":{"forgetall":"…"}}';

export const PRUNE_ASK_NOKEEPALL_FINAL_LINE =
  "Answer with one JSON object that maps every index above to its decision, one entry per index: "
  + `{"1":{"forgetall":"…"},"2":{"keeplines":[[1,3],"${KEEP_WHOLE_SUMMARY}"]}}`;

export const PRUNE_ASK_CHANGED_MARKER = " [file changed since this read]";

export interface PruneAskRow {
  readonly index: number;
  readonly unit: ProcessingUnit;
  readonly anchor: PruneAnchorResult;
  readonly changedSinceRead?: boolean;
}

export interface NextTableOptions {
  readonly carried?: readonly PruneCarryEntry[];
}

export interface PruneAskTable {
  readonly rows: readonly PruneAskRow[];
  readonly carried: number;
}

export function nextTable(
  queue: readonly PruneAskRow[],
  options: NextTableOptions = {},
): PruneAskTable {
  const carried = options.carried ?? [];
  const rows = [
    ...carried.map(entry => entry.row),
    ...queue,
  ];
  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.index)) {
      throw new RangeError(`The ask table names index ${String(row.index)} twice.`);
    }
    seen.add(row.index);
  }
  return { rows, carried: carried.length };
}

export function isTwoVerdictGrammar(grammar: PrunePlanGrammar | undefined): boolean {
  return grammar === "nokeepall" || grammar === "jsonl-20-nokeepall";
}

export interface PruneAskRenderOptions {
  readonly grammar?: PrunePlanGrammar;
}

export function renderPruneAskTable(
  rows: readonly PruneAskRow[],
  heading: string = PRUNE_ASK_TABLE_HEADING,
  options: PruneAskRenderOptions = {},
): string {
  return `${heading}\n\n${renderPruneAskRows(rows, options)}`;
}

export function renderPruneAskRows(
  rows: readonly PruneAskRow[],
  options: PruneAskRenderOptions = {},
): string {
  const grammar = checkedGrammar(options.grammar ?? "3option");
  return rows.map(row => renderPruneAskRow(row, grammar)).join("\n");
}

function renderPruneAskRow(row: PruneAskRow, grammar: PrunePlanGrammar): string {
  const rendered = renderPruneAskRowCore(row);
  return isTwoVerdictGrammar(grammar) ? `${rendered}${lineCountLabelOf(row.unit)}` : rendered;
}

function renderPruneAskRowCore(row: PruneAskRow): string {
  const anchor = row.anchor;
  const path = anchor.path === undefined ? "" : ` ${oneLine(anchor.path)}`;
  const head = `${String(row.index)}. [${oneLine(anchor.kind)}]${path} `
    + rowParentheticalOf(anchor);
  const changed = row.changedSinceRead === true ? PRUNE_ASK_CHANGED_MARKER : "";
  if (isRefusedPruneAnchor(anchor)) return `${head} — anchor unavailable: ${anchor.refusal}${changed}`;
  if (anchor.anchors.length === 0) return `${head}${changed}`;
  return `${head} — ${anchor.anchors.join(" · ")}${changed}`;
}

function rowParentheticalOf(anchor: PruneAnchorResult): string {
  const detail = anchor.rowDetail;
  if (detail === undefined) return `(call #${String(anchor.callOrdinal)})`;
  return oneLine(`(turn ${String(detail.turnOrdinal)} step ${String(detail.stepOrdinal)})`);
}

function lineCountLabelOf(unit: ProcessingUnit): string {
  const range = unit.span.lineRange;
  if (range === null) return " [0 lines]";
  const count = range.endLineInclusive - range.startLine + 1;
  if (!Number.isSafeInteger(count) || count < 1) return " [0 lines]";
  return ` [${String(count)} line${count === 1 ? "" : "s"}]`;
}

export function pruneAskSystemPromptOf(grammar: PrunePlanGrammar = "nokeepall"): string {
  const checked = checkedGrammar(grammar);
  if (checked === "jsonl-20-nokeepall") return PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT;
  return isTwoVerdictGrammar(checked) ? PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT : PRUNE_ASK_SYSTEM_PROMPT;
}

export function pruneAskFinalLineOf(grammar: PrunePlanGrammar = "nokeepall"): string {
  return isTwoVerdictGrammar(checkedGrammar(grammar))
    ? PRUNE_ASK_NOKEEPALL_FINAL_LINE : PRUNE_ASK_FINAL_LINE;
}

function checkedGrammar(grammar: string): PrunePlanGrammar {
  if (grammar !== "3option" && grammar !== "nokeepall"
    && grammar !== "jsonl-20-nokeepall") {
    throw new RangeError(
      'The ask grammar is "3option", "nokeepall" or "jsonl-20-nokeepall", '
      + `got ${String(grammar)}.`,
    );
  }
  return grammar;
}
