
import type { PruneAskTurns, PrunePlanGrammar } from "../config.js";
import { bulkTableAskMessage } from "./bulk-table-ask.js";
import type { BulkTableRow } from "./bulk-table-ask.js";
import { ENTRY_ASK_END_ANCHOR } from "../rules/assets.js";
import type { ProcessingUnit, UnitKind } from "../units/types.js";
import { isRefusedPruneAnchor } from "./anchor.js";
import type { PruneAskRow } from "./ask-message.js";
import { isTwoVerdictGrammar } from "./ask-message.js";

export type { PruneAskTurns } from "../config.js";

export const PRUNE_ASK_TURN_KINDS: readonly UnitKind[] = [
  "tool-result",
  "assistant-reasoning",
  "tool-call-arguments",
  "checkpoint-card",
];

export type PruneAskTurnKind = UnitKind | "all";

export interface PruneAskTurn {
  readonly kind: PruneAskTurnKind;
  readonly rows: readonly PruneAskRow[];
  readonly text: string;
}

export interface PruneAskTurnOptions {
  readonly grammar?: PrunePlanGrammar;
  readonly firstTrigger?: boolean;
  readonly layout?: PruneAskTurns;
  readonly kinds?: readonly UnitKind[];
  readonly final?: boolean;
}

export function tableAskTurns(
  rows: readonly PruneAskRow[],
  options: PruneAskTurnOptions = {},
): readonly PruneAskTurn[] {
  if (rows.length === 0) return [];
  const grammar = options.grammar ?? "nokeepall";
  if (!isTwoVerdictGrammar(grammar)) {
    throw new RangeError(
      `tableAskTurns composes the jsonl-20-nokeepall message; grammar "${grammar}" has no `
      + "two-decision spelling.",
    );
  }
  const ordered = [...rows].sort((left, right) => left.index - right.index);
  const firstTrigger = options.firstTrigger ?? true;
  const final = options.final ?? true;
  if ((options.layout ?? "single") === "single") {
    return [{
      kind: "all",
      rows: ordered,
      text: messageFor(ordered, firstTrigger, final),
    }];
  }
  const kinds = options.kinds ?? PRUNE_ASK_TURN_KINDS;
  for (const row of ordered) {
    if (!kinds.includes(row.unit.kind)) {
      throw new RangeError(
        `tableAskTurns has no turn for unit kind "${row.unit.kind}"; its kinds are `
        + `${kinds.join(", ")}.`,
      );
    }
  }
  const groups = kinds
    .map(kind => ordered.filter(row => row.unit.kind === kind))
    .filter(group => group.length > 0);
  return groups.map((group, at) => ({
    kind: group[0]?.unit.kind ?? "all",
    rows: group,
    text: messageFor(group, firstTrigger && at === 0, final && at === groups.length - 1),
  }));
}

function messageFor(rows: readonly PruneAskRow[], firstTrigger: boolean, keepAnchor: boolean): string {
  const message = bulkTableAskMessage(bulkTableRowsOf(rows), firstTrigger);
  if (keepAnchor) return message;
  if (!message.endsWith(ENTRY_ASK_END_ANCHOR)) {
    throw new RangeError(
      "the jsonl-20-nokeepall repeat no longer ends with the ask's end anchor; "
      + "a non-final turn cannot drop it.",
    );
  }
  const head = message.slice(0, -ENTRY_ASK_END_ANCHOR.length);
  return head.endsWith("\n\n") ? head.slice(0, -2) : head;
}

export function bulkTableRowsOf(rows: readonly PruneAskRow[]): readonly BulkTableRow[] {
  return rows.map(row => {
    const anchor = row.anchor;
    const count = rowLineCountOf(row.unit);
    return {
      index: row.index,
      call: anchor.kind,
      ...(anchor.path === undefined ? {} : { path: anchor.path }),
      ...(isRefusedPruneAnchor(anchor)
        ? { anchorLines: [], anchorRefusal: anchor.refusal }
        : { anchorLines: anchor.anchors }),
      callOrdinal: anchor.callOrdinal,
      ...(anchor.rowDetail === undefined ? {} : { rowDetail: anchor.rowDetail }),
      lineCount: count ?? 0,
      ...(row.changedSinceRead === true ? { changedSinceRead: true } : {}),
    };
  });
}

export function rowLineCountOf(unit: ProcessingUnit | undefined): number | null {
  const range = unit?.span.lineRange;
  if (range === null || range === undefined) return null;
  const count = range.endLineInclusive - range.startLine + 1;
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}
