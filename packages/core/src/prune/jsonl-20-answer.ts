
import { normalizeTwoVerdictAnswer } from "./two-verdict.js";
import { normalizeActionKey } from "../verdicts/action-keys.js";
import type { EntryAnswer } from "../verdicts/entry-wire.js";

export const JSONL_20_CLOSING_PREFIX = "[[entry-ask-end:";

const JSONL_20_ACTIONS: readonly string[] = Object.freeze(["keepall", "forgetall", "keeplines"]);

export const JSONL_20_REFUSAL_CODES = Object.freeze([
  "answer-unreadable", "unknown-index", "duplicate-index", "missing-index",
  "action-not-in-grammar", "malformed-row", "mixed-keys",
  "both-forgotten-and-summary", "summary-missing",
  "summary-too-long", "bad-range", "ranges-unordered", "spans-outside-result",
] as const);

export type Jsonl20RefusalCode = (typeof JSONL_20_REFUSAL_CODES)[number];

export type Jsonl20RowRefusalCode = Exclude<Jsonl20RefusalCode, "unknown-index">;

export type Jsonl20RowResult =
  | {
    readonly index: number;
    readonly status: "answered";
    readonly answer: EntryAnswer;
    readonly keptWhole?: true;
  }
  | {
    readonly index: number;
    readonly status: "refused";
    readonly code: Jsonl20RowRefusalCode;
    readonly message: string;
  };

export interface Jsonl20Rejection {
  readonly key: string;
  readonly index: number | null;
  readonly code: "unknown-index";
  readonly message: string;
}

export interface Jsonl20Reading {
  readonly rows: readonly Jsonl20RowResult[];
  readonly rejected: readonly Jsonl20Rejection[];
}

function readJsonl20Answer(
  text: string,
  indices: readonly number[],
  lineCounts: ReadonlyMap<number, number> = new Map(),
): Jsonl20Reading {
  const assigned = new Set(indices);
  const answered = new Map<number, EntryAnswer>();
  const keptWhole = new Set<number>();
  const refusals = new Map<number, Jsonl20RowRefusalCode>();
  const rejected: Jsonl20Rejection[] = [];
  const unreadable = (): Jsonl20Reading => ({
    rows: indices.map(index => refused(index, "answer-unreadable")),
    rejected,
  });
  if (typeof text !== "string") return unreadable();
  const lines = jsonl20AnswerLinesOf(text);
  if (lines.length === 0) return unreadable();

  const claim = (index: number, code: Jsonl20RowRefusalCode): void => {
    answered.delete(index);
    keptWhole.delete(index);
    refusals.set(index, code);
  };
  const claimed = (index: number): boolean => answered.has(index) || refusals.has(index);
  const refuseRow = (index: number, code: Jsonl20RowRefusalCode): void => {
    claim(index, claimed(index) ? "duplicate-index" : code);
  };
  let readAnything = false;

  for (const line of lines) {
    let parsed: unknown;
    let readable = true;
    try {
      parsed = JSON.parse(line);
    } catch {
      const repaired = reparsedAfterClosingBraces(line);
      if (repaired === null) readable = false;
      else parsed = repaired;
    }
    if (!readable) {
      const key = leadingKeyOf(line);
      const index = key === null ? null : decimalIndexOf(key);
      if (index !== null && assigned.has(index)) {
        readAnything = true;
        refuseRow(index, "answer-unreadable");
      }
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) continue;
    readAnything = true;
    const repeated = repeatedAssignedIndexes(line, assigned);
    if (repeated.length > 0) {
      for (const index of repeated) refuseRow(index, "duplicate-index");
      if (keys.length === 1) continue;
    }
    if (keys.length > 1) {
      if (repeated.length === 0 && isWrappedRowObject(record, keys, assigned)) {
        readAnything = true;
        for (const key of keys) {
          const index = decimalIndexOf(key);
          if (index === null) continue;
          if (claimed(index)) {
            refuseRow(index, "duplicate-index");
            continue;
          }
          const reading = readingOfValue(record[key], lineCounts, index);
          if ("answer" in reading) {
            answered.set(index, reading.answer);
            if (reading.keptWhole === true) keptWhole.add(index);
          } else refusals.set(index, reading.code);
        }
        continue;
      }
      for (const key of keys) {
        const index = decimalIndexOf(key);
        if (index === null || !assigned.has(index)) continue;
        refuseRow(index, "mixed-keys");
      }
      continue;
    }
    const key = keys[0];
    if (key === undefined) continue;
    const index = decimalIndexOf(key);
    if (index === null || !assigned.has(index)) {
      rejected.push({
        key, index, code: "unknown-index",
        message: `Index ${JSON.stringify(key)} was not assigned by this ask;`
          + " no row is affected.",
      });
      continue;
    }
    if (claimed(index)) {
      refuseRow(index, "duplicate-index");
      continue;
    }
    const reading = readingOfValue(record[key], lineCounts, index);
    if ("answer" in reading) {
      answered.set(index, reading.answer);
      if (reading.keptWhole === true) keptWhole.add(index);
    } else refusals.set(index, reading.code);
  }
  if (!readAnything) return unreadable();
  const rows = indices.map((index): Jsonl20RowResult => {
    const answer = answered.get(index);
    if (answer !== undefined) {
      return {
        index, status: "answered", answer,
        ...(keptWhole.has(index) ? { keptWhole: true as const } : {}),
      };
    }
    return refused(index, refusals.get(index) ?? "missing-index");
  });
  return { rows, rejected };
}

export function jsonl20AnswerLinesOf(text: string): readonly string[] {
  if (typeof text !== "string") return [];
  const lines = text.split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines.length > 0 && lines[lines.length - 1]?.startsWith(JSONL_20_CLOSING_PREFIX)) lines.pop();
  return lines.flatMap(line => joinedTopLevelObjectsOf(line));
}

function joinedTopLevelObjectsOf(line: string): readonly string[] {
  const pieces: string[] = [];
  let at = skipSpace(line, 0);
  let start = at;
  let depth = 0;
  let inString = false;
  let escaped = false;
  while (at < line.length) {
    const char = line[at];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      at += 1;
      continue;
    }
    if (char === '"') {
      if (depth === 0) return [line];
      inString = true;
      escaped = false;
      at += 1;
      continue;
    }
    if (depth === 0) {
      if (char !== "{") return [line];
      depth += 1;
      at += 1;
      continue;
    }
    if (char === "{") {
      depth += 1;
      at += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      at += 1;
      if (depth === 0) {
        pieces.push(line.slice(start, at));
        const next = skipSpace(line, at);
        if (next >= line.length) return pieces;
        if (line[next] !== "{") return [line];
        start = next;
        at = next;
        continue;
      }
      continue;
    }
    at += 1;
  }
  if (pieces.length > 0) pieces.push(line.slice(start));
  return pieces.length > 0 ? pieces : [line];
}

function isWrappedRowObject(
  record: Record<string, unknown>,
  keys: readonly string[],
  assigned: ReadonlySet<number>,
): boolean {
  return keys.every(key => {
    const value = record[key];
    const index = decimalIndexOf(key);
    return index !== null && assigned.has(index)
      && value !== null && typeof value === "object" && !Array.isArray(value);
  });
}

export function readJsonl20NoKeepallAnswer(
  text: string,
  indices: readonly number[],
  lineCounts: ReadonlyMap<number, number> = new Map(),
): Jsonl20Reading {
  const reading = readJsonl20Answer(text, indices, lineCounts);
  return {
    rejected: reading.rejected,
    rows: reading.rows.map(row => noKeepallRow(row, lineCounts)),
  };
}

function noKeepallRow(
  row: Jsonl20RowResult,
  lineCounts: ReadonlyMap<number, number>,
): Jsonl20RowResult {
  if (row.status !== "answered") return row;
  if (row.answer.action === "keepall") {
    if (row.keptWhole === true) return row;
    return refused(row.index, "action-not-in-grammar");
  }
  if (row.answer.action !== "keeplines") return row;
  const total = lineCounts.get(row.index);
  if (total === undefined) {
    throw new RangeError(`the jsonl-20 reader needs index ${String(row.index)}'s line count`);
  }
  const normalized = normalizeTwoVerdictAnswer(row.answer, total);
  return normalized.status === "answered"
    ? {
      index: row.index, status: "answered", answer: normalized.answer,
      ...(normalized.keptWhole === true ? { keptWhole: true as const } : {}),
    }
    : refused(row.index, normalized.code);
}

function refused(index: number, code: Jsonl20RowRefusalCode): Jsonl20RowResult {
  return { index, status: "refused", code, message: jsonl20MessageOf(code) };
}

function jsonl20MessageOf(code: Jsonl20RefusalCode): string {
  if (code === "answer-unreadable") {
    return "A line is not one JSON object; the row is kept.";
  }
  if (code === "unknown-index") return "That index was not assigned by this ask; no row is affected.";
  if (code === "duplicate-index") return "That index appears more than once; the row is kept.";
  if (code === "missing-index") return "No decision was given for that index; the row is kept.";
  if (code === "malformed-row") {
    return "The forgetall flag is not exactly true; the row is kept.";
  }
  if (code === "mixed-keys") {
    return "The decision had more than one action key or an extra key; the row is kept.";
  }
  if (code === "both-forgotten-and-summary") {
    return "The decision had both forgotten and summary; the row is kept.";
  }
  if (code === "summary-missing") {
    return "The decision had no forgotten value (legacy summary is accepted); the row is kept.";
  }
  if (code === "summary-too-long") {
    return "The forgotten value was measured against a length rule this build no longer applies; the row is kept.";
  }
  if (code === "bad-range") {
    return "keeplines is not an array of positive [start,end] integer pairs; the row is kept.";
  }
  if (code === "ranges-unordered") {
    return "keeplines ranges are not strictly ascending and non-overlapping; the row is kept.";
  }
  if (code === "spans-outside-result") {
    return "keeplines names a line past that row's own line count; the row is kept.";
  }
  return "The decision used an action this grammar does not offer; the row is kept.";
}

function decimalIndexOf(key: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(key)) return null;
  const index = Number(key);
  return Number.isSafeInteger(index) ? index : null;
}

function reparsedAfterClosingBraces(line: string): Record<string, unknown> | null {
  const open = openObjectDepthOf(line);
  if (open <= 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line + "}".repeat(open));
  } catch {
    return null;
  }
  return parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
    ? null
    : parsed as Record<string, unknown>;
}

function openObjectDepthOf(line: string): number {
  let depth = 0;
  let inString = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (inString) {
      if (char === "\\") at += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
  }
  return depth;
}

function leadingKeyOf(line: string): string | null {
  const match = /^\{\s*"([^"\\]*)"/u.exec(line);
  return match?.[1] ?? null;
}

function repeatedAssignedIndexes(line: string, assigned: ReadonlySet<number>): readonly number[] {
  const keys = topLevelKeysOf(line);
  if (keys === null) return [];
  const seen = new Set<string>();
  const repeated = new Set<number>();
  for (const key of keys) {
    if (seen.has(key)) {
      const index = decimalIndexOf(key);
      if (index !== null && assigned.has(index)) repeated.add(index);
    } else {
      seen.add(key);
    }
  }
  return [...repeated];
}

function topLevelKeysOf(line: string): readonly string[] | null {
  let at = skipSpace(line, 0);
  if (line[at] !== "{") return null;
  at = skipSpace(line, at + 1);
  const keys: string[] = [];
  if (line[at] === "}") return skipSpace(line, at + 1) === line.length ? keys : null;
  while (at < line.length) {
    if (line[at] !== '"') return null;
    const end = stringEnd(line, at);
    if (end < 0) return null;
    let key: unknown;
    try {
      key = JSON.parse(line.slice(at, end));
    } catch {
      return null;
    }
    if (typeof key !== "string") return null;
    keys.push(key);
    at = skipSpace(line, end);
    if (line[at] !== ":") return null;
    at = skipValue(line, skipSpace(line, at + 1));
    if (at < 0) return null;
    at = skipSpace(line, at);
    if (line[at] === ",") {
      at = skipSpace(line, at + 1);
      continue;
    }
    if (line[at] !== "}") return null;
    return skipSpace(line, at + 1) === line.length ? keys : null;
  }
  return null;
}

function skipSpace(text: string, at: number): number {
  let cursor = at;
  while (cursor < text.length && /\s/u.test(text[cursor] as string)) cursor += 1;
  return cursor;
}

function stringEnd(text: string, at: number): number {
  let cursor = at + 1;
  while (cursor < text.length) {
    const char = text[cursor];
    if (char === "\\") {
      cursor += 2;
      continue;
    }
    if (char === '"') return cursor + 1;
    cursor += 1;
  }
  return -1;
}

function skipValue(text: string, at: number): number {
  const head = text[at];
  if (head === '"') return stringEnd(text, at);
  if (head === "{" || head === "[") {
    let depth = 0;
    let cursor = at;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '"') {
        const end = stringEnd(text, cursor);
        if (end < 0) return -1;
        cursor = end;
        continue;
      }
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
      cursor += 1;
    }
    return -1;
  }
  let cursor = at;
  while (cursor < text.length && text[cursor] !== "," && text[cursor] !== "}"
    && text[cursor] !== "]") cursor += 1;
  return cursor;
}

function readingOfValue(
  value: unknown,
  lineCounts: ReadonlyMap<number, number>,
  index: number,
): { readonly answer: EntryAnswer; readonly keptWhole?: true }
  | { readonly code: Jsonl20RowRefusalCode } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { code: "action-not-in-grammar" };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const actionKeys = keys.filter(key => normalizeActionKey(key) !== null);
  if (actionKeys.length === 0) return { code: "action-not-in-grammar" };
  if (actionKeys.length > 1) return { code: "mixed-keys" };
  const rawAction = actionKeys[0];
  if (rawAction === undefined) return { code: "action-not-in-grammar" };
  const action = normalizeActionKey(rawAction);
  if (action === null || !JSONL_20_ACTIONS.includes(action)) {
    return { code: "action-not-in-grammar" };
  }
  if (keys.some(key => key !== rawAction && key !== "forgotten" && key !== "summary")) {
    return { code: "mixed-keys" };
  }
  const descriptors = keys.filter(key => key === "forgotten" || key === "summary");
  if (descriptors.length > 1) return { code: "both-forgotten-and-summary" };
  const payload = record[rawAction];
  if (action === "keepall") {
    if (keys.length !== 1) return { code: "mixed-keys" };
    return payload === true
      ? { answer: { action: "keepall" } }
      : { code: "action-not-in-grammar" };
  }
  if (action === "forgetall" && payload !== true) return { code: "malformed-row" };
  const summary = record["forgotten"] ?? record["summary"];
  if (typeof summary !== "string") return { code: "summary-missing" };
  if (action === "forgetall") return { answer: { action: "forgetall", summary } };
  return readingOfKeeps(payload, summary, lineCounts, index);
}

function readingOfKeeps(
  payload: unknown,
  summary: string,
  lineCounts: ReadonlyMap<number, number>,
  index: number,
): { readonly answer: EntryAnswer; readonly keptWhole?: true }
  | { readonly code: Jsonl20RowRefusalCode } {
  if (!Array.isArray(payload) || payload.length === 0) return { code: "bad-range" };
  const pairs: { readonly from: number; readonly to: number }[] = [];
  for (const pair of payload) {
    if (!Array.isArray(pair) || pair.length !== 2) return { code: "bad-range" };
    const from: unknown = pair[0];
    const to: unknown = pair[1];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return { code: "bad-range" };
    if ((from as number) < 1 || (to as number) < (from as number)) return { code: "bad-range" };
    pairs.push({ from: from as number, to: to as number });
  }
  const total = lineCountOf(lineCounts, index);
  if (!Number.isSafeInteger(total) || total < 1) return { code: "spans-outside-result" };
  if (pairs.some(pair => pair.to > total)) return { answer: { action: "keepall" }, keptWhole: true };
  for (let at = 1; at < pairs.length; at += 1) {
    const previous = pairs[at - 1];
    const current = pairs[at];
    if (previous !== undefined && current !== undefined && current.from <= previous.to) {
      return { code: "ranges-unordered" };
    }
  }
  return { answer: { action: "keeplines", ranges: pairs, summary } };
}

function lineCountOf(lineCounts: ReadonlyMap<number, number>, index: number): number {
  const total = lineCounts.get(index);
  if (total === undefined) {
    throw new RangeError(`the jsonl-20 reader needs index ${String(index)}'s line count`);
  }
  return total;
}
