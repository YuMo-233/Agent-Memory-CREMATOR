import type { Note, Removal, RulePlan, VerdictOp } from "../rules/types.js";
import type { ByteRange, LineRange, Revision } from "../types/identity.js";
import type { TranscriptNode } from "../types/transcript.js";
import { splitLineOffsets } from "../util/lines.js";
import { unitRemoval } from "../units/tracker.js";
import type { ProcessingUnit } from "../units/types.js";
import { normalizeLabel } from "./labels.js";
import type { KeptLineSpan, Verdict, VerdictState } from "./types.js";

export const VERDICT_RULE_ID = "verdict";

export interface VerdictPlanInput {
  readonly state: VerdictState;
  readonly baseRevision: Revision;
  readonly nodes: readonly TranscriptNode[];
}

export interface VerdictRemoval {
  readonly byteRanges: readonly ByteRange[];
  readonly receiptRanges: readonly LineRange[];
}

export function planVerdictApplication(input: VerdictPlanInput): RulePlan | null {
  const { state } = input;
  const byUnit = new Map<string, Verdict>();
  for (const verdict of state.verdicts) {
    if (!byUnit.has(verdict.unitId)) byUnit.set(verdict.unitId, verdict);
  }
  const bytesByNode = new Map<string, Uint8Array>();
  for (const node of input.nodes) {
    if (node.kind === "tool-result") bytesByNode.set(node.id, node.bytes);
  }

  const removals: Removal[] = [];
  const notes: Note[] = [];
  const operations: VerdictOp[] = [];
  for (const unit of state.units) {
    const verdict = byUnit.get(unit.id);
    if (verdict === undefined || verdict.action === "keepall") continue;
    const derived = deriveVerdictRemoval(unit, verdict, bytesByNode.get(unit.nodeId) ?? null);
    if (derived === null) continue;
    const base = unitRemoval(unit);
    const removal: Removal = {
      id: base.id,
      title: base.title,
      sources: [{ source: { ...unit.source }, ranges: derived.byteRanges.map(range => ({ ...range })) }],
    };
    const noteId = `receipt:${unit.id}`;
    removals.push(removal);
    notes.push({
      id: noteId,
      kind: "receipt",
      removalId: removal.id,
      unitId: unit.id,
      path: unit.path ?? unit.nodeId,
      ranges: derived.receiptRanges.map(range => ({ ...range })),
      label: receiptLabelFor(verdict),
    });
    operations.push({ kind: "verdict", removalId: removal.id, unitId: unit.id, noteId });
  }

  if (operations.length === 0) return null;
  return {
    ruleId: VERDICT_RULE_ID,
    baseRevision: input.baseRevision,
    removals,
    notes,
    operations,
  };
}

export function deriveVerdictRemoval(
  unit: ProcessingUnit,
  verdict: Verdict,
  nodeBytes: Uint8Array | null,
): VerdictRemoval | null {
  if (verdict.action === "keepall") return null;
  if (verdict.action === "forgetall") {
    return {
      byteRanges: [{ ...unit.span.byteRange }],
      receiptRanges: wholeUnitRange(unit),
    };
  }
  const lines = unit.span.lineRange;
  if (lines === null || nodeBytes === null) return null;
  const count = lines.endLineInclusive - lines.startLine + 1;
  if (count < 1) return null;
  const named = normalizeKeptSpans(verdict.ranges);
  if (named === null || named.length === 0) return null;
  const first = named[0], last = named[named.length - 1];
  if (first === undefined || last === undefined || first.from < 1 || last.to > count) return null;
  if (named.length === 1 && first.from === 1 && first.to === count) return null;
  const kept = verdict.action === "keeplines"
    ? named : complementLineSpans(named, count);
  const removed = verdict.action === "keeplines"
    ? complementLineSpans(named, count) : named;
  if (kept.length === 0 || removed.length === 0) return null;
  const offsets = splitLineOffsets(nodeBytes);
  const keptBytes: ByteRange[] = [];
  for (const span of kept) {
    const head = offsets[lines.startLine + span.from - 2];
    const tail = offsets[lines.startLine + span.to - 2];
    if (head === undefined || tail === undefined) return null;
    const startByte = Math.max(head.startByte, unit.span.byteRange.startByte);
    const endByteExclusive = Math.min(tail.endByteExclusive, unit.span.byteRange.endByteExclusive);
    if (endByteExclusive > startByte) keptBytes.push({ startByte, endByteExclusive });
  }
  const byteRanges = complementWithin(unit.span.byteRange, keptBytes);
  if (byteRanges.length === 0) return null;
  return {
    byteRanges,
    receiptRanges: removed.map(span => ({
      startLine: lines.startLine + span.from - 1,
      endLineInclusive: lines.startLine + span.to - 1,
    })),
  };
}

export function normalizeKeptSpans(spans: readonly unknown[]): readonly KeptLineSpan[] | null {
  const ordered: KeptLineSpan[] = [];
  for (const value of spans) {
    if (typeof value !== "object" || value === null) return null;
    const from: unknown = (value as { readonly from?: unknown }).from;
    const to: unknown = (value as { readonly to?: unknown }).to;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
    if ((from as number) < 1 || (to as number) < (from as number)) return null;
    ordered.push({ from: from as number, to: to as number });
  }
  ordered.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: KeptLineSpan[] = [];
  for (const span of ordered) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && span.from <= previous.to + 1) {
      merged[merged.length - 1] = { from: previous.from, to: Math.max(previous.to, span.to) };
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

export function complementLineSpans(
  kept: readonly KeptLineSpan[],
  count: number,
): readonly KeptLineSpan[] {
  const removed: KeptLineSpan[] = [];
  let cursor = 1;
  for (const span of kept) {
    if (span.from > cursor) removed.push({ from: cursor, to: span.from - 1 });
    cursor = Math.max(cursor, span.to + 1);
  }
  if (cursor <= count) removed.push({ from: cursor, to: count });
  return removed;
}

export function keepsEveryLine(verdict: Verdict, unit: ProcessingUnit): boolean {
  if (verdict.action !== "keeplines") return false;
  const lines = unit.span.lineRange;
  if (lines === null) return false;
  const count = lines.endLineInclusive - lines.startLine + 1;
  const named = normalizeKeptSpans(verdict.ranges);
  if (named === null || named.length === 0) return false;
  return complementLineSpans(named, count).length === 0;
}

export function receiptLabelFor(verdict: Verdict): string | null {
  if (verdict.action !== "forgetall") return null;
  return receiptLabel(verdict.summary ?? "");
}

function receiptLabel(label: string): string | null {
  const normalized = normalizeLabel(label);
  return normalized.length === 0 ? null : normalized;
}

function wholeUnitRange(unit: ProcessingUnit): readonly LineRange[] {
  const { byteRange } = unit.span;
  const wholeNode = byteRange.startByte === 0 && byteRange.endByteExclusive === unit.source.byteLength;
  if (wholeNode || unit.span.lineRange === null) return [];
  return [{ ...unit.span.lineRange }];
}

function complementWithin(span: ByteRange, kept: readonly ByteRange[]): ByteRange[] {
  const ordered = [...kept].sort((a, b) => a.startByte - b.startByte);
  const result: ByteRange[] = [];
  let cursor = span.startByte;
  for (const range of ordered) {
    if (range.endByteExclusive <= cursor) continue;
    if (range.startByte > cursor) {
      result.push({ startByte: cursor, endByteExclusive: range.startByte });
    }
    cursor = Math.max(cursor, range.endByteExclusive);
  }
  if (cursor < span.endByteExclusive) result.push({ startByte: cursor, endByteExclusive: span.endByteExclusive });
  return result;
}
