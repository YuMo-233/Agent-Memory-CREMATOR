import type { RecallId } from "../types/identity.js";
import { LedgerError } from "./types.js";

const STATED = /^(?:recall:sha256:|sha256:)?([0-9a-f]{64})$/u;

export function normalizeRecallId(input: string): RecallId {
  const hex = STATED.exec(input)?.[1];
  if (hex === undefined) throw new LedgerError("not-found", `Invalid recall id ${input}`);
  return `recall:sha256:${hex}`;
}
