import type { Removal } from "../rules/types.js";
import type { SessionId, SourceRef, UnitId } from "../types/identity.js";
import type {
  AssistantReasoningNode, SessionSnapshot, ToolCallArgumentsNode, ToolResultNode,
  TranscriptNode,
} from "../types/transcript.js";
import { canonicalManifestBytes, fromBytes } from "../util/bytes.js";
import { sha256Sync } from "../util/hash.js";
import { WholeResultSegmenter } from "./segmenter.js";
import type { ProcessingUnit, UnitSegmenter, UnitSpan } from "./types.js";

export type CandidateNode = ToolResultNode | ToolCallArgumentsNode | AssistantReasoningNode;

export function isCandidateNode(node: TranscriptNode): node is CandidateNode {
  return node.kind === "tool-result" || node.kind === "tool-call-arguments"
    || node.kind === "assistant-reasoning";
}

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
  readonly segmenter?: UnitSegmenter;
}

export class UnitTracker {
  readonly #sessionId: SessionId;
  readonly #barBytes: number;
  readonly #segmenter: UnitSegmenter;

  constructor(options: UnitTrackerOptions) {
    if (!Number.isSafeInteger(options.barBytes) || options.barBytes < 0) {
      throw new Error("Unit bar must be a non-negative safe integer");
    }
    this.#sessionId = options.sessionId;
    this.#barBytes = options.barBytes;
    this.#segmenter = options.segmenter ?? new WholeResultSegmenter();
  }

  unitsFor(node: TranscriptNode): readonly ProcessingUnit[] {
    if (!isCandidateNode(node)) return [];
    if (node.kind === "tool-call-arguments" && isArgumentsReceipt(node)) return [];
    return this.#segmenter.split(node, this.#barBytes).map(span => this.#unit(node, span));
  }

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
      path: node.kind === "tool-result" ? firstHitPath(node) : null,
      span,
      byteLength: span.byteRange.endByteExclusive - span.byteRange.startByte,
      ...(node.kind === "tool-result" ? {} : { apply: "withheld" as const }),
    };
  }
}

function isArgumentsReceipt(node: ToolCallArgumentsNode): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBytes(node.bytes).trim());
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  return record["cremator"] === "removed"
    || "__cremator_removed" in record
    || "racoonsReceipt" in record;
}

function firstHitPath(node: ToolResultNode): string | null {
  const hit = node.evidence.paths.find(
    entry => entry.outcome === "hit" && entry.displayPath.length > 0,
  );
  return hit === undefined ? null : hit.displayPath;
}
