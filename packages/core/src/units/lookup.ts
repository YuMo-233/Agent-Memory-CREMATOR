import type { ForgetRequest } from "../engine/types.js";
import type { LineRange, SessionId } from "../types/identity.js";
import type { SessionSnapshot, ToolResultNode } from "../types/transcript.js";
import { UnitTracker } from "./tracker.js";
import type { ProcessingUnit } from "./types.js";

export type ForgetResolution =
  | {
      readonly status: "resolved";
      readonly unit: ProcessingUnit;
      readonly path: string;
      readonly receiptRanges: readonly LineRange[];
    }
  | {
      readonly status: "refused";
      readonly reason: "malformed-request" | "absent" | "ambiguous";
      readonly detail: string;
    };

export interface ForgetLookupInput {
  readonly snapshot: SessionSnapshot;
  readonly sessionId: SessionId;
  readonly request: ForgetRequest;
}

export function resolveForget(input: ForgetLookupInput): ForgetResolution {
  const shape = readRequest(input.request);
  if (shape === null) {
    return { status: "refused", reason: "malformed-request",
      detail: "A forget request needs a non-empty source path and ordered 1-based line ranges" };
  }
  const units: ProcessingUnit[] = [];
  const seen = new Set<string>();
  let matchedResults = 0;
  const tracker = new UnitTracker({ sessionId: input.sessionId, barBytes: 0 });
  for (const node of input.snapshot.nodes) {
    if (node.kind !== "tool-result" || !namesPath(node, shape.source)) continue;
    matchedResults += 1;
    for (const unit of tracker.unitsFor(node)) {
      if (seen.has(unit.id) || !holds(unit, shape.ranges)) continue;
      seen.add(unit.id);
      units.push(unit);
    }
  }
  const only = units[0];
  if (units.length === 1 && only !== undefined) {
    return { status: "resolved", unit: only, path: shape.source,
      receiptRanges: receiptRangesFor(only) };
  }
  if (units.length > 1) {
    return { status: "refused", reason: "ambiguous",
      detail: `${String(units.length)} held units of ${shape.source} contain the requested ranges; a forget names one` };
  }
  return { status: "refused", reason: "absent",
    detail: `No held unit of ${shape.source} contains the requested ranges (${String(matchedResults)} result(s) name the path)` };
}

export function receiptRangesFor(unit: ProcessingUnit): readonly LineRange[] {
  const whole = unit.span.byteRange.startByte === 0
    && unit.span.byteRange.endByteExclusive === unit.source.byteLength;
  if (whole || unit.span.lineRange === null) return [];
  return [{ ...unit.span.lineRange }];
}

function readRequest(value: unknown): { readonly source: string; readonly ranges: readonly LineRange[] } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const request = value as { readonly source?: unknown; readonly ranges?: unknown };
  const source = request.source;
  if (typeof source !== "string" || source.trim().length === 0) return null;
  if (!Array.isArray(request.ranges)) return null;
  const ranges: LineRange[] = [];
  for (const item of request.ranges) {
    if (typeof item !== "object" || item === null) return null;
    const range = item as { readonly startLine?: unknown; readonly endLineInclusive?: unknown };
    if (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLineInclusive)) return null;
    const startLine = range.startLine as number, endLineInclusive = range.endLineInclusive as number;
    if (startLine < 1 || endLineInclusive < startLine) return null;
    ranges.push({ startLine, endLineInclusive });
  }
  return { source, ranges };
}

function namesPath(node: ToolResultNode, source: string): boolean {
  if (node.evidence.kind !== "read") return false;
  return node.evidence.paths.some(path => path.outcome === "hit"
    && (path.pathKey === source || path.displayPath === source));
}

function holds(unit: ProcessingUnit, ranges: readonly LineRange[]): boolean {
  if (ranges.length === 0) return true;
  const lines = unit.span.lineRange;
  if (lines === null) return false;
  return ranges.every(range => range.startLine >= lines.startLine
    && range.endLineInclusive <= lines.endLineInclusive);
}
