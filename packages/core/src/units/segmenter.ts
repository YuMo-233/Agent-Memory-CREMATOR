import { splitLineOffsets } from "../util/lines.js";
import type { TranscriptNode } from "../types/transcript.js";
import type { UnitSegmenter, UnitSpan } from "./types.js";

export class WholeResultSegmenter implements UnitSegmenter {
  split(node: TranscriptNode, barBytes: number): readonly UnitSpan[] {
    if (!Number.isSafeInteger(barBytes) || barBytes < 0) return [];
    if (node.bytes.length === 0 || node.bytes.length < barBytes) return [];
    const lines = splitLineOffsets(node.bytes).length;
    return [{
      byteRange: { startByte: 0, endByteExclusive: node.bytes.length },
      lineRange: lines === 0 ? null : { startLine: 1, endLineInclusive: lines },
    }];
  }
}
