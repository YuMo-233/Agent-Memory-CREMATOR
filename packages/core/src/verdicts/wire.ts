import type { UnitId } from "../types/identity.js";
import { normalizeActionKey } from "./action-keys.js";
import { normalizeKeptSpans } from "./plan.js";
import type { KeptLineSpan, Verdict } from "./types.js";

const WIRE_ACTIONS: readonly string[] = ["keepall", "keeplines", "forgetall", "forgetlines"];

export interface WireStamp {
  readonly unitId: UnitId;
  readonly answeredInRound: number;
}

export interface WireAnswer {
  readonly verdict: Verdict;
  readonly keeplinesSummary?: string;
  readonly forgetlinesSummary?: string;
}

export type WireVerdictErrorCode =
  | "invalid-stamp"
  | "not-an-object"
  | "mixed-keys"
  | "both-forgotten-and-summary"
  | "unknown-action"
  | "invalid-keepall"
  | "invalid-keeplines"
  | "invalid-forgetlines"
  | "invalid-span"
  | "empty-ranges"
  | "summary-missing"
  | "summary-too-long"
  | "invalid-forgetall";

export class WireVerdictError extends Error {
  readonly code: WireVerdictErrorCode;

  constructor(code: WireVerdictErrorCode, message: string) {
    super(message);
    this.name = "WireVerdictError";
    this.code = code;
  }
}

const MESSAGES: Readonly<Record<WireVerdictErrorCode, string>> = {
  "invalid-stamp": "The stamp has a non-empty unit id and a safe integer round.",
  "not-an-object": "A decision in the answer is a JSON object.",
  "mixed-keys": "A decision in the answer has exactly one action key, and a partial one may add one forgotten value.",
  "both-forgotten-and-summary": "A decision in the answer has forgotten or its legacy alias summary, never both.",
  "unknown-action": `The decision's action is not one of ${WIRE_ACTIONS.join(", ")}.`,
  "invalid-keepall": "keepall has the boolean true and nothing else.",
  "invalid-keeplines": "keeplines has an array of [start,end] pairs and a trailing forgotten string.",
  "invalid-forgetlines": "forgetlines has an array of [start,end] pairs and a trailing forgotten string.",
  "invalid-span": "Every span is a [start,end] pair of integers with 1 <= start <= end.",
  "empty-ranges": "keeplines names at least one [start,end] pair.",
  "summary-missing": "A partial decision has one forgotten value: a trailing string or a sibling forgotten key (legacy summary accepted).",
  "summary-too-long": "No length is refused: a forgotten value may be any length.",
  "invalid-forgetall": "forgetall has its forgotten string as the value.",
};

function refuse(code: WireVerdictErrorCode): never {
  throw new WireVerdictError(code, MESSAGES[code]);
}

function bareWholeUnit(value: unknown): unknown {
  if (value === "keepall") return { keepall: true };
  if (value === "forgetall") return { forgetall: "" };
  return value;
}

export function parseWireVerdict(value: unknown, stamp: WireStamp): WireAnswer {
  if (typeof stamp !== "object" || stamp === null
    || typeof stamp.unitId !== "string" || stamp.unitId.length === 0
    || !Number.isSafeInteger(stamp.answeredInRound)) refuse("invalid-stamp");
  const answer = bareWholeUnit(value);
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
    refuse("not-an-object");
  }
  const record = answer as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > 3) refuse("mixed-keys");
  const actionKeys = keys.filter(key => normalizeActionKey(key) !== null);
  if (actionKeys.length > 1) refuse("mixed-keys");
  if (actionKeys.length === 0 && keys.length !== 1) refuse("mixed-keys");
  const rawAction = actionKeys[0] ?? keys[0];
  if (rawAction === undefined) refuse("mixed-keys");
  const action = normalizeActionKey(rawAction);
  if (action === null || !WIRE_ACTIONS.includes(action)) refuse("unknown-action");
  const extras = keys.filter(key => key !== rawAction);
  if (extras.some(key => key !== "forgotten" && key !== "summary")) refuse("mixed-keys");
  if (extras.length > 1) refuse("both-forgotten-and-summary");
  const partial = action === "keeplines" || action === "forgetlines";
  if (extras.length > 0 && !partial) refuse("mixed-keys");
  const flat = readFlatDescriptor(record);
  const payload = record[rawAction];
  const base = { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound };
  switch (action) {
    case "keepall":
      if (payload !== true) refuse("invalid-keepall");
      return { verdict: { ...base, action: "keepall" } };
    case "keeplines": {
      const { ranges, summary } = readKeptLines(payload, flat);
      return { verdict: { ...base, action: "keeplines", ranges }, keeplinesSummary: summary };
    }
    case "forgetlines": {
      const { ranges, summary } = readForgottenLines(payload, flat);
      return { verdict: { ...base, action: "forgetlines", ranges }, forgetlinesSummary: summary };
    }
    case "forgetall":
      return {
        verdict: { ...base, action: "forgetall", summary: readSummary(payload, "invalid-forgetall") },
      };
    default:
      return refuse("unknown-action");
  }
}

function readKeptLines(
  payload: unknown,
  flat: FlatDescriptor,
): { readonly ranges: readonly KeptLineSpan[]; readonly summary: string } {
  if (!Array.isArray(payload) || payload.length === 0) refuse("invalid-keeplines");
  const last = payload[payload.length - 1];
  const trailer = typeof last === "string";
  if (trailer && flat.present) refuse("mixed-keys");
  if (!trailer && !flat.present) refuse("summary-missing");
  const pairs = trailer ? payload.slice(0, -1) : payload;
  if (pairs.length === 0) refuse("empty-ranges");
  const spans: KeptLineSpan[] = [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) refuse("invalid-span");
    const [from, to] = pair as readonly unknown[];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) refuse("invalid-span");
    const span = { from: from as number, to: to as number };
    if (span.from < 1 || span.to < span.from) refuse("invalid-span");
    spans.push(span);
  }
  const normalized = normalizeKeptSpans(spans);
  if (normalized === null || normalized.length === 0) refuse("invalid-span");
  const summary = readSummary(trailer ? last : flat.value, "summary-missing");
  return { ranges: normalized, summary };
}

function readForgottenLines(
  payload: unknown,
  flat: FlatDescriptor,
): { readonly ranges: readonly KeptLineSpan[]; readonly summary: string } {
  if (!Array.isArray(payload) || payload.length === 0) refuse("invalid-forgetlines");
  const last = payload[payload.length - 1];
  const trailer = typeof last === "string";
  if (trailer && flat.present) refuse("mixed-keys");
  if (!trailer && !flat.present) refuse("summary-missing");
  const pairs = trailer ? payload.slice(0, -1) : payload;
  if (pairs.length === 0) refuse("empty-ranges");
  const spans: KeptLineSpan[] = [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) refuse("invalid-span");
    const [from, to] = pair as readonly unknown[];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) refuse("invalid-span");
    const span = { from: from as number, to: to as number };
    if (span.from < 1 || span.to < span.from) refuse("invalid-span");
    spans.push(span);
  }
  const normalized = normalizeKeptSpans(spans);
  if (normalized === null || normalized.length === 0) refuse("invalid-span");
  const summary = readSummary(trailer ? last : flat.value, "summary-missing");
  return { ranges: normalized, summary };
}

interface FlatDescriptor {
  readonly present: boolean;
  readonly value: unknown;
}

function readFlatDescriptor(record: Record<string, unknown>): FlatDescriptor {
  const canonical = Object.hasOwn(record, "forgotten");
  const legacy = Object.hasOwn(record, "summary");
  return {
    present: canonical || legacy,
    value: canonical ? record.forgotten : record.summary,
  };
}

function readSummary(value: unknown, wrongType: WireVerdictErrorCode): string {
  if (typeof value !== "string") refuse(wrongType);
  return value;
}
