import type { ByteRange, Bytes } from "../types/identity.js";
import { complementByteRanges, splitLineOffsets } from "../util/lines.js";


export const lineOffsets = splitLineOffsets;

export type HeadCutReason = "keep-lines-below-one";

export class HeadCutError extends Error {
  readonly reason: HeadCutReason;

  constructor(reason: HeadCutReason, message: string) {
    super(message);
    this.name = "HeadCutError";
    this.reason = reason;
  }
}

export interface HeadCut {
  readonly kept: readonly ByteRange[];
  readonly dropped: readonly ByteRange[];
  readonly headEndByte: number;
  readonly totalLines: number;
  readonly keptLineCount: number;
  readonly whole: boolean;
}

export function headCut(body: Bytes, keepLines: number): HeadCut {
  if (!Number.isSafeInteger(keepLines) || keepLines < 1) {
    throw new HeadCutError("keep-lines-below-one", `head cut: line count must be a whole number of at least 1, got ${String(keepLines)}`);
  }
  const offsets = lineOffsets(body);
  const totalLines = offsets.length;
  const whole = keepLines >= totalLines;
  let headEndByte = body.byteLength;
  if (!whole) {
    const boundary = offsets[keepLines - 1]?.endByteExclusive;
    if (boundary === undefined) {
      throw new Error("head cut: line boundary missing below the line count");
    }
    headEndByte = boundary;
  }
  const kept = headEndByte === 0 ? [] : [{ startByte: 0, endByteExclusive: headEndByte }];
  return {
    kept,
    dropped: complementByteRanges(body.byteLength, kept),
    headEndByte,
    totalLines,
    keptLineCount: whole ? totalLines : keepLines,
    whole,
  };
}
