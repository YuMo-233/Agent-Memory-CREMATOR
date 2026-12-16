
import type { PruneAnchorRefusal, PruneAnchorResult, PruneRowDetail } from "./anchor.js";
import { renderPruneAskRows } from "./ask-message.js";
import type { PruneAskRow } from "./ask-message.js";
import {
  PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT,
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT, PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_JSONL_20_SLOT,
} from "../rules/assets.js";
import type { ProcessingUnit } from "../units/types.js";

export interface BulkTableRow {
  readonly index: number;
  readonly call: string;
  readonly path?: string;
  readonly anchorLines: readonly string[];
  readonly anchorRefusal?: PruneAnchorRefusal;
  readonly callOrdinal?: number;
  readonly rowDetail?: PruneRowDetail;
  readonly lineCount?: number;
  readonly changedSinceRead?: boolean;
}

export function bulkTableAskMessage(
  rows: readonly BulkTableRow[],
  firstTrigger = true,
): string {
  const checked = checkedRows(rows);
  const prompt = firstTrigger
    ? PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT
    : PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT;
  const repeat = firstTrigger
    ? PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT
    : PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT;
  if (!prompt.includes(PRUNE_ASK_JSONL_20_SLOT)) {
    throw new RangeError("the jsonl-20-nokeepall prompt lost its table slot");
  }
  const rendered = renderPruneAskRows(rendererRows(checked)).split("\n");
  const table = rendered.map((line, at) => `${line}${lineCountLabelOf(checked[at])}`).join("\n");
  return `${prompt.replace(PRUNE_ASK_JSONL_20_SLOT, () => table)}\n\n${repeat}`;
}

function lineCountLabelOf(row: BulkTableRow | undefined): string {
  const count = row?.lineCount;
  if (count === undefined) {
    throw new RangeError(`the jsonl-20-nokeepall table needs index ${String(row?.index)}'s line count`);
  }
  if (!Number.isSafeInteger(count) || count < 1) return " [0 lines]";
  return ` [${String(count)} line${count === 1 ? "" : "s"}]`;
}

function checkedRows(rows: readonly BulkTableRow[]): readonly BulkTableRow[] {
  if (rows.length === 0) throw new RangeError("A table ask renders at least one row.");
  const seen = new Set<number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.index) || row.index < 1) {
      throw new RangeError("Every table row's index must be a positive safe integer.");
    }
    if (seen.has(row.index)) {
      throw new RangeError(`A table ask names index ${String(row.index)} twice.`);
    }
    seen.add(row.index);
  }
  return [...rows].sort((left, right) => left.index - right.index);
}

function rendererRows(rows: readonly BulkTableRow[]): readonly PruneAskRow[] {
  const counts = new Map<string, number>();
  return rows.map(row => {
    const key = `${row.call}\u0000${row.path ?? ''}`;
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return {
      index: row.index,
      unit: placeholderUnit(row.index),
      anchor: anchorOf(row, row.callOrdinal ?? next),
      ...(row.changedSinceRead === true ? { changedSinceRead: true } : {}),
    };
  });
}

function anchorOf(row: BulkTableRow, ordinal: number): PruneAnchorResult {
  const head = {
    kind: row.call,
    ...(row.path === undefined ? {} : { path: row.path }),
    callOrdinal: ordinal,
    ...(row.rowDetail === undefined ? {} : { rowDetail: row.rowDetail }),
  };
  return row.anchorRefusal === undefined
    ? { ...head, anchors: [...row.anchorLines] }
    : { ...head, refusal: row.anchorRefusal };
}

function placeholderUnit(index: number): ProcessingUnit {
  return {
    id: `bulk-table-row:${String(index)}`,
    nodeId: "",
    kind: "tool-result",
    source: { nodeId: "", sha256: "", byteLength: 0 },
    path: null,
    span: { byteRange: { startByte: 0, endByteExclusive: 0 }, lineRange: null },
    byteLength: 0,
  };
}
