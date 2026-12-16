import type { Removal } from "../rules/types.js";
import type { SessionId, SourceRef, UnitId } from "../types/identity.js";
import type {
  AssistantReasoningNode, CheckpointCardNode, SessionSnapshot, ToolCallArgumentsNode,
  ToolResultNode, TranscriptNode,
} from "../types/transcript.js";
import { canonicalManifestBytes } from "../util/bytes.js";
import { sha256Sync } from "../util/hash.js";
import { WholeResultSegmenter } from "./segmenter.js";
import type { ProcessingUnit, UnitSegmenter, UnitSpan } from "./types.js";

/** The node kinds a unit may be cut from (ADR-0079, plus replacement checkpoint cards). */
export type CandidateNode =
  | ToolResultNode
  | ToolCallArgumentsNode
  | AssistantReasoningNode
  | CheckpointCardNode;

/**
 * ADR-0020 scope as selection, widened by ADR-0079: a candidate is a tool-result
 * node, a tool-call-arguments node, an assistant-reasoning node, a checkpoint-card
 * node, or a processing unit cut from one.
 *
 * A `message` node (system, developer, user or assistant — the human's input and
 * the agent's own output) and a `racoons-record` node are **not candidates**.
 * The replacement checkpoint card a compactor wrote is its own `checkpoint-card`
 * scope node, never the message node it replaced.
 * They are not a protected class; they are simply never units, so no unit id
 * exists for them and no rule, verdict, prune ask or manual forget can name
 * one. This predicate is the one selection rule: the tracker
 * below mints from it, and every other lane resolves through the tracker
 * (`engine/protocol.ts`'s askable set, `units/lookup.ts`'s forget resolution,
 * the guard's verdict, proof and invalidation checks).
 *
 * It is a type predicate because a unit addresses bytes through one of the
 * three kinds; the type and the runtime check say the same thing.
 */
export function isCandidateNode(node: TranscriptNode): node is CandidateNode {
  return node.kind === "tool-result" || node.kind === "tool-call-arguments"
    || node.kind === "assistant-reasoning" || node.kind === "checkpoint-card";
}

/**
 * Stable identity for one span of one node in one session. The hash covers the
 * session, the node, the node's exact bytes and the span, so the same content
 * keeps its id across snapshots and any content change yields a new one. The
 * node is read through `SourceRef` because all three candidate kinds carry the
 * same identity trio.
 */
export function unitIdFor(
  sessionId: SessionId,
  source: SourceRef,
  span: UnitSpan,
): UnitId {
  const material = canonicalManifestBytes([
    sessionId,
    source.nodeId,
    source.sha256,
    span.byteRange.startByte,
    span.byteRange.endByteExclusive,
  ]);
  return `unit:sha256:${sha256Sync(material)}`;
}

/**
 * Maps a unit to the `Removal` the guard already accepts: same identity, same
 * source, one range. The title is never empty (`guard/checks-shape.ts` requires
 * one); the path is the only descriptive field the unit carries.
 */
export function unitRemoval(unit: ProcessingUnit): Removal {
  return {
    id: unit.id,
    title: unit.path === null ? "not retained" : `not retained ${unit.path}`,
    sources: [{
      source: { ...unit.source },
      ranges: [{ ...unit.span.byteRange }],
    }],
  };
}

export interface UnitTrackerOptions {
  readonly sessionId: SessionId;
  readonly barBytes: number;
  /** Defaults to `WholeResultSegmenter`; the only segmenter this milestone ships. */
  readonly segmenter?: UnitSegmenter;
}

/**
 * Builds processing units. It does not judge, plan, render or persist: those
 * belong to the verdict tracker, the guard and the ledger.
 */
export class UnitTracker {
  readonly #sessionId: SessionId;
  readonly #barBytes: number;
  readonly #segmenter: UnitSegmenter;

  constructor(options: UnitTrackerOptions) {
    // A bad bar is caller error, not a session with nothing to forget: refuse
    // by name here, as `VerdictTracker` does for a bad round. The segmenter's
    // own guard stays for direct calls, but the product path never reaches it.
    if (!Number.isSafeInteger(options.barBytes) || options.barBytes < 0) {
      throw new Error("Unit bar must be a non-negative safe integer");
    }
    this.#sessionId = options.sessionId;
    this.#barBytes = options.barBytes;
    this.#segmenter = options.segmenter ?? new WholeResultSegmenter();
  }

  /**
   * Every unit of one node, in byte order. Below the bar: none.
   *
   * The scope rule lands here, at the one place units are minted (ADR-0020,
   * ADR-0079): a node that is not a candidate yields no unit whatever its size,
   * so a caller cannot hand a message or a RACOONS record to a rule, a verdict,
   * a prune ask or a manual forget. The check is runtime, not only typographic:
   * the parameter is the whole node union, and a host that mislabels a message
   * as a result still gets nothing.
   */
  unitsFor(node: TranscriptNode): readonly ProcessingUnit[] {
    if (!isCandidateNode(node)) return [];
    return this.#segmenter.split(node, this.#barBytes).map(span => this.#unit(node, span));
  }

  /**
   * Every unit of every candidate node in transcript order, deduplicated by id:
   * the surface-aligned `nodes` first, then the declared `scopeNodes`
   * (ADR-0079). This is the product's one candidate set (ADR-0020 decision 1): a
   * message — system, developer, user or assistant — and a RACOONS record are
   * never units, so nothing downstream can name them. A second snapshot of the
   * same content returns the same ids.
   */
  units(snapshot: SessionSnapshot): readonly ProcessingUnit[] {
    const seen = new Set<UnitId>();
    const result: ProcessingUnit[] = [];
    for (const node of [...snapshot.nodes, ...snapshot.scopeNodes ?? []]) {
      if (!isCandidateNode(node)) continue;
      for (const unit of this.unitsFor(node)) {
        if (seen.has(unit.id)) continue;
        seen.add(unit.id);
        result.push(unit);
      }
    }
    return result;
  }

  #unit(node: CandidateNode, span: UnitSpan): ProcessingUnit {
    const source: SourceRef = {
      nodeId: node.id, sha256: node.sha256, byteLength: node.bytes.length,
    };
    return {
      id: unitIdFor(this.#sessionId, source, span),
      nodeId: node.id,
      kind: node.kind,
      source,
      // Only a tool result carries path evidence. The scope kinds name a call,
      // a turn or a checkpoint card, never a file, and a made-up path would be
      // an inference.
      path: node.kind === "tool-result" ? firstHitPath(node) : null,
      span,
      byteLength: span.byteRange.endByteExclusive - span.byteRange.startByte,
      // Scope-kind verdicts start withheld; a `forgetall` is applied (rebuilt,
      // receipted, recallable) under `expanded` (ADR-0085, ADR-0088), while
      // any other answer stays withheld (ADR-0079).
      ...(node.kind === "tool-result" ? {} : { apply: "withheld" as const }),
    };
  }
}

/** First hit whose display path is non-empty, null when no hit names one. */
function firstHitPath(node: ToolResultNode): string | null {
  const hit = node.evidence.paths.find(
    entry => entry.outcome === "hit" && entry.displayPath.length > 0,
  );
  return hit === undefined ? null : hit.displayPath;
}
