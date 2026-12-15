import { fromBytes } from "../util/bytes.js";
import { splitLineOffsets } from "../util/lines.js";
import type { ByteRange } from "../types/identity.js";
import { anchorsAt, oneLineAnchors } from "../rules/anchors.js";


export const PRUNE_ANCHOR_POSITION_A = 0.3;

export const PRUNE_ANCHOR_POSITION_B = 0.7;

export type PruneAnchorSet =
  | { readonly anchors: readonly string[] }
  | { readonly refusal: "undecodable-unit" };

export interface PruneAnchorShareOptions {
  readonly positionA?: number;
  readonly positionB?: number;
  readonly oneLineBody?: boolean;
}

export function pruneAnchorPositions(
  content: Uint8Array,
  options: PruneAnchorShareOptions = {},
): number[] {
  const positionA = fraction(options.positionA, PRUNE_ANCHOR_POSITION_A, "positionA");
  const positionB = fraction(options.positionB, PRUNE_ANCHOR_POSITION_B, "positionB");
  const offsets = splitLineOffsets(content);
  if (offsets.length === 0) return [];
  const lastByte = content.byteLength - 1;
  const lineAt = (share: number): number =>
    lineHoldingByte(offsets, Math.min(Math.floor(share * content.byteLength), lastByte));
  return [...new Set([lineAt(positionA), lineAt(positionB)])];
}

export function buildPruneAnchors(
  content: Uint8Array,
  options: PruneAnchorShareOptions = {},
): PruneAnchorSet {
  const positions = pruneAnchorPositions(content, options);
  if (positions.length === 0) return { anchors: [] };
  let text: string;
  try {
    text = fromBytes(content);
  } catch {
    return { refusal: "undecodable-unit" };
  }
  const lines = linesOf(text);
  const only = lines.length === 1 ? lines[0] : undefined;
  if (options.oneLineBody === true && only !== undefined) {
    return {
      anchors: oneLineAnchors(only, [
        fraction(options.positionA, PRUNE_ANCHOR_POSITION_A, "positionA"),
        fraction(options.positionB, PRUNE_ANCHOR_POSITION_B, "positionB"),
      ]),
    };
  }
  return { anchors: anchorsAt(lines, positions) };
}

function lineHoldingByte(offsets: readonly ByteRange[], offset: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const line = offsets[middle];
    if (line !== undefined && line.startByte <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

function linesOf(text: string): string[] {
  if (text === "") return [];
  return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
}

function fraction(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a finite number in [0, 1].`);
  }
  return value;
}
