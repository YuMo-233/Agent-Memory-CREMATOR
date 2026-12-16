/**
 * The bulk prune ask split into one turn or one per unit kind (ADR-0081, Branch B).
 *
 * The shipped table ask is ONE user turn: the `jsonl-20-nokeepall` three-piece
 * message (`bulkTableAskMessage`) over every pending row. Branch B asks the
 * same rows in one conversation but in per-kind turns — tool results, reasoning,
 * arguments, then checkpoint cards — each turn carrying the shipped message over that
 * turn's own rows only. No prompt asset, no paraphrase and no per-turn row
 * renderer exist here: the table and the reader stay the shipped ones, so the
 * two cannot drift.
 *
 * The properties this module owns:
 *
 * - **The order is fixed**: `PRUNE_ASK_TURN_KINDS`, tool results first. A row
 *   appears in exactly one turn; a row whose kind the layout does not name is a
 *   caller bug and is refused by name instead of being dropped.
 * - **Indices are global**: rows arrive numbered over the whole pass
 *   (`buildPruneAskRows`), and a turn keeps those numbers unchanged. Nothing
 *   renumbers a group.
 * - **The end anchor is on the last turn only**: every non-final turn's message
 *   drops the `[[entry-ask-end:…]]` line from its post-table repeat, and
 *   composition refuses by name when the repeat no longer ends with it. The
 *   model sees the batch's end once, after the last kind.
 * - **The share line follows the send**: turn 1 states the pass's share
 *   (`firstTrigger`: 70 percent on a fresh session, 40 after), every later turn
 *   states the 40 percent one.
 *
 * `bulkTableRowsOf` is the ONE conversion from a prune row to the table
 * message's row shape, shared with `src/judge-tables.ts`'s `tableAsk`, so the
 * single-turn bytes and each Branch B turn are built from the same data.
 *
 * Pure and deterministic: same rows and options yield the same turns and bytes,
 * no input is mutated. Only invalid options throw, because those are caller
 * bugs, not transcript data.
 */

import type { PruneAskTurns, PrunePlanGrammar } from "../config.js";
import { bulkTableAskMessage } from "./bulk-table-ask.js";
import type { BulkTableRow } from "./bulk-table-ask.js";
import { ENTRY_ASK_END_ANCHOR } from "../rules/assets.js";
import type { ProcessingUnit, UnitKind } from "../units/types.js";
import { isRefusedPruneAnchor } from "./anchor.js";
import type { PruneAskRow } from "./ask-message.js";
import { isTwoVerdictGrammar } from "./ask-message.js";

// Re-exported from the config module so `prune/ask-turns.js` stays the one
// import site for the layout name; the config module owns the type because the
// host row declares it.
export type { PruneAskTurns } from "../config.js";

/**
 * The turn order of a `per-kind` ask: tool results, reasoning, arguments, then
 * checkpoint cards (ADR-0081 Decision 2; Issue #19). The order is the layout's,
 * never the rows' bytes. The reasoning turn sits before arguments because
 * ISSUE-652 may hide it; the other kinds stay usable if it is blind.
 */
export const PRUNE_ASK_TURN_KINDS: readonly UnitKind[] = [
  "tool-result",
  "assistant-reasoning",
  "tool-call-arguments",
  "checkpoint-card",
];

/** One turn's label: its unit kind, or `all` for the single layout. */
export type PruneAskTurnKind = UnitKind | "all";

/** One turn of a bulk ask: the rows it carries and the exact message it sends. */
export interface PruneAskTurn {
  readonly kind: PruneAskTurnKind;
  /** The turn's rows, in the pass's own index order. */
  readonly rows: readonly PruneAskRow[];
  /** The shipped `jsonl-20-nokeepall` message over `rows` alone. */
  readonly text: string;
}

/** What a turn composition needs; production passes the whole set. */
export interface PruneAskTurnOptions {
  /**
   * The pass's answer grammar. Both two-verdict spellings (`nokeepall`,
   * `jsonl-20-nokeepall`) select the shipped table message; `3option` has no
   * per-kind spelling and is refused by name.
   */
  readonly grammar?: PrunePlanGrammar;
  /**
   * Whether this composition's FIRST turn is the session's first table ask
   * (70 percent) or a later one (40 percent). Every later turn states 40.
   */
  readonly firstTrigger?: boolean;
  /** Absent is `single`, the product default (owner ruling 2026-11-30, ADR-0081). */
  readonly layout?: PruneAskTurns;
  /** The turn order. Absent is `PRUNE_ASK_TURN_KINDS`; a custom order is data. */
  readonly kinds?: readonly UnitKind[];
  /**
   * Whether this composition is the pass's final ask. `true` — the default —
   * keeps `ENTRY_ASK_END_ANCHOR` on the last turn; `false` drops it from every
   * turn, for a caller that will append more asks afterwards.
   */
  readonly final?: boolean;
}

/**
 * The turns of one bulk ask, in send order. Empty rows compose no turn: the
 * entry message refuses an empty table, and a pass with no row sends nothing.
 */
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

/**
 * The shipped message over one turn's rows, with the end anchor kept or
 * dropped. A non-final turn drops exactly the anchor line and the blank line
 * before it, so the turn ends on its share target; when the repeat no longer
 * ends with the anchor the composition refuses by name rather than shipping a
 * message whose batch end is ambiguous.
 */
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

/**
 * The bulk rows as the table message's row shape, so the one builder renders
 * them: the call and its target ride the row's bracket slot, a refused anchor
 * renders its own note, the pass's occurrence ordinal is carried across (a
 * carried re-ask is never renumbered), a scope row carries its `(turn T step
 * S)`, and the line count is the unit's own `L` (`0` for a zero-line unit,
 * which the shared label writes as `[0 lines]`, exactly as the prune renderer
 * does).
 */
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
      // The pass's own occurrence ordinal (same kind and target). Preserved so a
      // carried re-ask keeps the number the first table gave the row, instead of
      // renumbering it against the smaller carried table.
      callOrdinal: anchor.callOrdinal,
      // A scope row has no repeated call to number; its own turn and step are
      // the parenthetical (ADR-0079). A result row carries none, so its bytes
      // do not move.
      ...(anchor.rowDetail === undefined ? {} : { rowDetail: anchor.rowDetail }),
      lineCount: count ?? 0,
      // ADR-0123: a read whose file a later call wrote keeps its row and says so.
      ...(row.changedSinceRead === true ? { changedSinceRead: true } : {}),
    };
  });
}

/**
 * A row's own positive line count, or null for a zero-line unit. Shared with
 * the table reader (`src/judge-tables.ts`), so the message's `L` and the span
 * gate read the same arithmetic.
 */
export function rowLineCountOf(unit: ProcessingUnit | undefined): number | null {
  const range = unit?.span.lineRange;
  if (range === null || range === undefined) return null;
  const count = range.endLineInclusive - range.startLine + 1;
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}
