/**
 * The L2 batch ask of the big prune (ISSUE-022 chunk 3; ADR-0009).
 *
 * One ask addresses every unit still in memory, by an index we assign: the judge
 * never locates bytes, so the index is the address and the anchor only directs
 * attention (ISSUE-022 §Unit addressing).
 *
 * The ask itself is no longer composed here (ISSUE-027): a prune ask is a fork
 * of main's sent wire state (ADR-0010), so the contract (`PRUNE_ASK_SYSTEM_PROMPT`),
 * the index table and the final instruction line ride inside one APPENDED user
 * turn, and the fork's system slot is main's, never replaced. The history is the
 * fork's message prefix: nothing in it is tagged, reordered, re-rendered or
 * repeated. That prefix need not end with a tool result: this ask reviews every
 * unit, not "the last result" (the judge's own per-unit assembly is gone,
 * ADR-0028).
 *
 * Each row comes from `./anchor.ts`, never from here:
 *
 *     2. [Read] config.ts (call #2) — line 60 of 201 ends with "retries: 3" · line 140 of 201 ends with "exit 1"
 *
 * `buildPruneAskRows` numbers rows 1, 2, 3… in transcript order and computes the
 * occurrence ordinal over the whole list with `assignCallOrdinals`, so two
 * display asks of one pass never disagree about which identical call a row is.
 * A row whose anchor was refused is still asked, stating the refusal instead of
 * quoting bytes: its unit is still in memory.
 *
 * ADR-0079 widens the same builder to the two declared scope kinds. A scope
 * unit's node lives in `SessionSnapshot.scopeNodes`, rides the item and builds
 * through the same structural anchor path; the unit's kind alone decides the
 * row's shape. An arguments row is a one-line body and takes ADR-0080's two
 * byte-share quotes:
 *
 *     3. [write config.ts arguments] (call #1) — line 1 of 1 ends with "…" · line 1 of 1 ends with "…"
 *
 * A reasoning row states its own turn and step, never a call ordinal and never
 * a tool name:
 *
 *     4. [reasoning] (turn 4 step 13) — line 6 of 40 ends with "…" · line 28 of 40 ends with "…"
 *
 * A result row's bytes are unchanged, and a scope row whose body cannot show
 * two quotes is still returned but not tableable (`isPruneAskRowTableable`).
 *
 * The table is handed out whole. `nextTable` returns the one table of a pass —
 * the whole queue, carried re-asks at its front — and never cuts a row. On the
 * live path the dsh adapter's send loop still grows the fork one table per send
 * and re-asks carried rows at the front of the next one (ISSUE-027); a second
 * table now exists only when a reply leaves rows carried, never to bound size.
 * Reading the answer is `./ask-answer.ts`.
 *
 * The messages, the rows and the table builder are `./ask-message.ts`; every
 * name there is re-exported here, so `prune/ask.js` stays the one import site.
 *
 * Pure and deterministic: same input, same bytes, no I/O, nothing mutated. Only
 * invalid options throw, because those are caller bugs, not transcript data.
 */

import type { NodeId, UnitId } from "../types/identity.js";
import type {
  AssistantReasoningNode, CheckpointCardNode, ToolCallArgumentsNode, ToolResultNode,
} from "../types/transcript.js";
import type { ProcessingUnit } from "../units/types.js";
import { ENTRY_ASK_MIN_QUOTE_LINES, quoteCountOf } from "../rules/anchors.js";
import { assignCallOrdinals, buildPruneAnchor, isRefusedPruneAnchor } from "./anchor.js";
import type { PruneAnchorOptions, PruneCallFacts, PruneRowDetail } from "./anchor.js";
import type { PruneAskRow } from "./ask-message.js";

export {
  nextTable,
  PRUNE_ASK_FINAL_LINE, PRUNE_ASK_TABLE_HEADING, renderPruneAskRows, renderPruneAskTable,
} from "./ask-message.js";
export type {
  NextTableOptions, PruneAskRow, PruneAskTable,
} from "./ask-message.js";

/**
 * The node kinds that live in `SessionSnapshot.scopeNodes` (ADR-0079): one
 * call's argument payload, one assistant turn's resendable reasoning, and one
 * replacement checkpoint card on the surface.
 */
export type PruneScopeNode =
  | ToolCallArgumentsNode
  | AssistantReasoningNode
  | CheckpointCardNode;

/**
 * One unit offered to the ask, with the node that holds its bytes. The node is
 * a tool result on the shipped path and either scope kind when the mount asks
 * the expanded scope (ADR-0079); the row's shape follows `unit.kind`, never the
 * node's identity, so a caller cannot forge a scope row through a label.
 */
export interface PruneAskItem {
  readonly unit: ProcessingUnit;
  /**
   * The node holding the unit's bytes; absent means the anchor refuses. A
   * scope node is the unit's own bytes verbatim — the host argument string or
   * the joined reasoning text — never a decoded or re-rendered view
   * (ADR-0080 Decision 4).
   */
  readonly node?: ToolResultNode | PruneScopeNode;
  /**
   * What the mount knows about the whole call; see `./anchor.ts`. An arguments
   * row's `toolName` is the lane's whole label (e.g. `write config.ts
   * arguments`); a reasoning row's is replaced by `reasoning`, because a
   * reasoning turn has no tool name to claim.
   */
  readonly callFacts?: PruneCallFacts;
  /**
   * A later call wrote one of this read's paths (ADR-0123). The row carries the
   * change marker; the read is still asked about like any other result.
   */
  readonly changedSinceRead?: boolean;
}

/**
 * The swept anchor numbers, passed through to `buildPruneAnchor`. A row's
 * parenthetical is per-item (`(call #n)` or `(turn T step S)`), so it is not a
 * build-wide option.
 */
export type PruneAskAnchorOptions = Omit<
  PruneAnchorOptions, "callFacts" | "callOrdinal" | "rowDetail"
>;

/**
 * The row shape one unit's kind dictates (ADR-0079, ADR-0080):
 *
 * - a tool-result unit keeps the caller's options unchanged, byte for byte;
 * - an arguments unit is a one-line body by construction, so it selects
 *   ADR-0080's two byte-share quotes; its label is the mount's lane label and
 *   never carries a second target slot;
 * - a reasoning unit carries the node's own `(turn T step S)` instead of a
 *   call ordinal and is labeled `reasoning` — never a tool name and never a
 *   path. It selects the one-line path too, so a reasoning body that decodes to
 *   exactly one line gets the same two byte-share quotes; a multi-line body is
 *   unchanged because the path never triggers on it;
 * - a checkpoint-card unit carries the card's own `(turn T step S)` and the
 *   caller's label (`checkpoint <source kind>`, else `checkpoint`), with the
 *   ordinary line anchors over its text.
 *
 * The kind, not a caller flag, decides: a mixed row list cannot put the
 * one-line arithmetic on a multi-line body or a call ordinal on a turn.
 */
function kindOptionsOf(
  item: PruneAskItem,
): Pick<PruneAnchorOptions, "callFacts" | "oneLineBody" | "rowDetail"> {
  switch (item.unit.kind) {
    case "tool-result":
      return {};
    case "tool-call-arguments":
      return {
        oneLineBody: true,
        callFacts: { toolName: item.callFacts?.toolName ?? "arguments" },
      };
    case "assistant-reasoning":
      return {
        oneLineBody: true,
        callFacts: { toolName: "reasoning" },
        ...(item.node === undefined ? {} : {
          rowDetail: {
            turnOrdinal: item.node.turnOrdinal,
            stepOrdinal: item.node.stepOrdinal,
          } satisfies PruneRowDetail,
        }),
      };
    case "checkpoint-card":
      return {
        callFacts: { toolName: item.callFacts?.toolName ?? "checkpoint" },
        ...(item.node === undefined ? {} : {
          rowDetail: {
            turnOrdinal: item.node.turnOrdinal,
            stepOrdinal: item.node.stepOrdinal,
          } satisfies PruneRowDetail,
        }),
      };
  }
}

/**
 * Assigns the pass's indices and builds every row's anchor. Ordinals are
 * computed over the whole list, so a later display split keeps them. A repeated
 * unit id throws: two rows for one unit would give it two addresses, and an
 * answer could then move the wrong bytes.
 *
 * A scope unit whose node lives in `snapshot.scopeNodes` builds through the
 * same path: its node rides the item, `kindOptionsOf` selects the kind's own
 * row shape, and `buildPruneAnchor` reads it structurally. A ToolResultNode is
 * accepted unchanged, and no result row's bytes move.
 */
export function buildPruneAskRows(
  items: readonly PruneAskItem[],
  options: PruneAskAnchorOptions = {},
): readonly PruneAskRow[] {
  const shapes = items.map(item => kindOptionsOf(item));
  const facts = new Map<NodeId, PruneCallFacts>();
  const nodes: ToolResultNode[] = [];
  for (const [at, item] of items.entries()) {
    const shaped = shapes[at];
    const callFacts = shaped?.callFacts ?? item.callFacts;
    if (callFacts !== undefined && !facts.has(item.unit.nodeId)) {
      facts.set(item.unit.nodeId, callFacts);
    }
    // Only a tool result takes part in the repeated-call numbering: a scope row
    // is told apart by its turn and step, never by an occurrence ordinal.
    if (item.node !== undefined && item.node.kind === "tool-result") nodes.push(item.node);
  }
  const ordinals = assignCallOrdinals(items.map(item => item.unit), nodes, { callFacts: facts });

  const seen = new Set<UnitId>();
  const rows: PruneAskRow[] = [];
  for (const [position, item] of items.entries()) {
    if (seen.has(item.unit.id)) {
      throw new RangeError(`A cremation ask names unit ${item.unit.id} twice.`);
    }
    seen.add(item.unit.id);
    const shaped = shapes[position] ?? {};
    const callFacts = shaped.callFacts ?? item.callFacts;
    const anchor = buildPruneAnchor(item.unit, item.node, {
      ...options,
      ...shaped,
      callOrdinal: ordinals.get(item.unit.id) ?? 1,
      ...(callFacts === undefined ? {} : { callFacts }),
    });
    rows.push({
      index: position + 1, unit: item.unit, anchor,
      ...(item.changedSinceRead === true ? { changedSinceRead: true } : {}),
    });
  }
  return rows;
}

/**
 * Whether one row shows the two quotes a tabled row carries (ADR-0042 Decision
 * 2, ADR-0080 Decision 6): a refused anchor shows none, and a body with fewer
 * than two quotable lines shows fewer.
 *
 * Pure row admission: the builder returns every row, and what a caller does
 * with a refused row is the caller's decision. The shipped adapters table every
 * row (ADR-0042 Decision 8; ADR-0080), while the dev/sim expanded-scope lane
 * uses this predicate for its own table preflight.
 */
export function isPruneAskRowTableable(row: PruneAskRow): boolean {
  return !isRefusedPruneAnchor(row.anchor)
    && quoteCountOf(row.anchor.anchors) >= ENTRY_ASK_MIN_QUOTE_LINES;
}
