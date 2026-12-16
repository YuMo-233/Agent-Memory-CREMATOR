
import { fromBytes, toBytes } from "../util/bytes.js";

export const ANCHOR_QUOTE_MAX_WORDS = 6;

export const ANCHOR_QUOTE_MAX_CODE_POINTS = 40;

export const ANCHOR_NO_SPACE_TAIL_CODE_POINTS = 30;

export const ANCHOR_QUOTE_MIN_CODE_POINTS = 3;

export const ENTRY_ASK_MIN_QUOTE_LINES = 2;

const SPACE = /\s/u;

function isAnchorWhitespace(codePoint: number): boolean {
  if (codePoint <= 0x1f) return true;
  if (codePoint >= 0x7f && codePoint <= 0x9f) return true;
  return SPACE.test(String.fromCodePoint(codePoint));
}

function isBlankLine(line: string): boolean {
  for (const point of line) {
    if (!isAnchorWhitespace(point.codePointAt(0) ?? 0)) return false;
  }
  return true;
}

function trimTail(line: string): string {
  let end = line.length;
  while (end > 0) {
    const unit = line.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdfff) break;
    if (!isAnchorWhitespace(unit)) break;
    end -= 1;
  }
  return end === line.length ? line : line.slice(0, end);
}

function splitWords(line: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const point of line) {
    if (isAnchorWhitespace(point.codePointAt(0) ?? 0)) {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
    } else {
      current += point;
    }
  }
  if (current.length > 0) words.push(current);
  return words;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function tailCodePoints(value: string, count: number): string {
  if (!Number.isSafeInteger(count) || count <= 0) return "";
  const points = Array.from(value);
  return points.length <= count ? value : points.slice(-count).join("");
}

function quotable(quote: string): string {
  return codePointLength(quote) < ANCHOR_QUOTE_MIN_CODE_POINTS ? "" : quote;
}

export function quoteLineTail(line: string): string {
  const trimmed = trimTail(line);
  if (trimmed.length === 0) return "";
  const words = splitWords(trimmed);
  const last = words[words.length - 1];
  if (last === undefined) return "";
  if (words.length === 1) {
    return quotable(tailCodePoints(last, ANCHOR_NO_SPACE_TAIL_CODE_POINTS));
  }

  let first = Math.max(0, words.length - ANCHOR_QUOTE_MAX_WORDS);
  let quote = words.slice(first).join(" ");
  while (first < words.length - 1 && codePointLength(quote) > ANCHOR_QUOTE_MAX_CODE_POINTS) {
    first += 1;
    quote = words.slice(first).join(" ");
  }
  if (first === words.length - 1 && codePointLength(quote) > ANCHOR_QUOTE_MAX_CODE_POINTS) {
    quote = tailCodePoints(quote, ANCHOR_NO_SPACE_TAIL_CODE_POINTS);
  }
  return quotable(quote);
}

function prefixEndingAtByte(line: string, byteOffset: number): string {
  if (!Number.isFinite(byteOffset) || byteOffset < 0) return "";
  const bytes = toBytes(line);
  if (bytes.byteLength === 0) return "";
  let end = Math.min(Math.trunc(byteOffset) + 1, bytes.byteLength);
  while (end > 0 && end < bytes.byteLength) {
    const next = bytes[end];
    if (next === undefined || next < 0x80 || next > 0xbf) break;
    end -= 1;
  }
  return end === bytes.byteLength ? line : fromBytes(bytes.subarray(0, end));
}

export function quoteLineEndingAt(line: string, byteOffset: number): string {
  return quoteLineTail(prefixEndingAtByte(line, byteOffset));
}

export function oneLineAnchors(
  line: string,
  byteShares: readonly [number, number],
): string[] {
  const byteLength = toBytes(line).byteLength;
  if (byteLength === 0) return [];
  const anchors: string[] = [];
  for (const share of byteShares) {
    const offset = Math.min(Math.floor(checkedByteShare(share) * byteLength), byteLength - 1);
    const quote = quoteLineEndingAt(line, offset);
    if (quote.length > 0) anchors.push(renderAnchor(1, 1, quote));
  }
  return anchors;
}

function checkedByteShare(share: number): number {
  if (!Number.isFinite(share) || share < 0 || share > 1) {
    throw new RangeError(
      `A one-line anchor share must be a finite number in [0, 1], got ${String(share)}.`,
    );
  }
  return share;
}

function isQuoteAnchor(anchor: string): boolean {
  return anchor.startsWith("line ") && anchor.includes(" ends with ");
}

export function quoteCountOf(anchors: readonly string[]): number {
  let count = 0;
  for (const anchor of anchors) if (isQuoteAnchor(anchor)) count += 1;
  return count;
}

export function blankBandNotice(firstLine: number, lastLine: number): string {
  return `lines ${String(firstLine)}–${String(lastLine)} are blank`;
}

function renderAnchor(lineNumber: number, lineCount: number, quote: string): string {
  return `line ${String(lineNumber)} of ${String(lineCount)} ends with "${quote}"`;
}

function createQuoteCache(lines: readonly string[]): (index: number) => string {
  const quotes: string[] = [];
  return (index: number): string => {
    const cached = quotes[index];
    if (cached !== undefined) return cached;
    const quote = quoteLineTail(lines[index] ?? "");
    quotes[index] = quote;
    return quote;
  };
}

function createQuotableLookup(total: number, quoteAt: (index: number) => string): (before: number) => number {
  const nearest: number[] = [];
  let lastQuotable = -1;
  let filled = 0;
  return (before: number): number => {
    const target = Math.min(before, total) - 1;
    if (target < 0) return -1;
    while (filled <= target) {
      if (quoteAt(filled).length > 0) lastQuotable = filled;
      nearest[filled] = lastQuotable;
      filled += 1;
    }
    return nearest[target] ?? -1;
  };
}

function blankRunAround(blank: readonly boolean[], index: number): { first: number; last: number } {
  let first = index;
  while (first > 0 && blank[first - 1] === true) first -= 1;
  let last = index;
  while (last < blank.length - 1 && blank[last + 1] === true) last += 1;
  return { first, last };
}

export function anchorsAt(
  lines: readonly string[],
  positions: readonly number[],
): string[] {
  const total = lines.length;
  const anchors: string[] = [];
  const noticedBands = new Set<string>();
  const blank = lines.map((line) => isBlankLine(line));
  const quoteAt = createQuoteCache(lines);
  const earlierQuotable = createQuotableLookup(total, quoteAt);

  const fallback = (position: number): string | null => {
    const index = earlierQuotable(position - 1);
    if (index < 0) return null;
    return renderAnchor(index + 1, total, quoteAt(index));
  };

  for (const position of positions) {
    if (!Number.isSafeInteger(position) || position < 1 || position > total) continue;
    const index = position - 1;
    if (blank[index] === true) {
      const band = blankRunAround(blank, index);
      if (band.last - band.first + 1 >= 2) {
        const key = `${String(band.first)}:${String(band.last)}`;
        if (noticedBands.has(key)) continue;
        noticedBands.add(key);
        anchors.push(blankBandNotice(band.first + 1, band.last + 1));
      } else {
        const anchor = fallback(position);
        if (anchor !== null) anchors.push(anchor);
      }
      continue;
    }
    const quote = quoteAt(index);
    if (quote.length > 0) {
      anchors.push(renderAnchor(position, total, quote));
      continue;
    }
    const anchor = fallback(position);
    if (anchor !== null) anchors.push(anchor);
  }
  return anchors;
}
