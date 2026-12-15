import type { Bytes, Sha256 } from "../types/identity.js";
import { canonicalBytesWithByteArrays } from "../util/bytes.js";
import type { PreparableApplication } from "./types.js";
import { LedgerError } from "./types.js";

export interface ApplicationHashMaterial {
  readonly bytes: Bytes;
  readonly replacements: readonly { readonly bytes: Bytes; readonly sha256: Sha256 }[];
}

type Mode = "entry" | "append" | "rewrite" | "rehydrate" | "revert";

export function snapshotApplicationHash(application: PreparableApplication): ApplicationHashMaterial | null {
  const full = application as PreparableApplication & Record<string, unknown>;
  if (!("mode" in full) && !("replacements" in full) && !("createdAtMs" in full)) return null;
  if (!Array.isArray(full.replacements) || typeof full.createdAtMs !== "number" ||
      !Number.isSafeInteger(full.createdAtMs) ||
      (full.mode !== "entry" && full.mode !== "append" &&
       full.mode !== "rewrite" && full.mode !== "rehydrate" &&
       full.mode !== "revert")) {
    throw new LedgerError("hash-mismatch", "Incomplete full application hash material");
  }
  const replacements = full.replacements.map((value: unknown) => {
    if (typeof value !== "object" || value === null || !("bytes" in value) ||
        !(value.bytes instanceof Uint8Array) || !("sha256" in value) ||
        typeof value.sha256 !== "string") {
      throw new LedgerError("hash-mismatch", "Invalid replacement hash material");
    }
    return { bytes: new Uint8Array(value.bytes), sha256: value.sha256 };
  });
  const revert = full.revert;
  if (full.mode === "revert") {
    if (revert === undefined) {
      throw new LedgerError("hash-mismatch", "A revert application must have its revert payload");
    }
    checkRevertPayload(revert);
  } else if (revert !== undefined) {
    throw new LedgerError("hash-mismatch", "Only a revert application may have a revert payload");
  }
  const bytes = applicationHashBytes({
    domain: "racoons:application:v1",
    application: {
      sessionId: full.sessionId, eventId: full.eventId, baseRevision: full.baseRevision,
      phase: full.phase, mode: full.mode as Mode, replacements: full.replacements,
      appendRecords: full.appendRecords, archives: full.archives,
      sealedEpisodeIds: full.sealedEpisodeIds, createdAtMs: full.createdAtMs,
      ...(revert === undefined ? {} : { revert }),
    },
  });
  return { bytes, replacements };
}

function checkRevertPayload(value: unknown): void {
  const payload = record(value, "revert payload");
  const cutIndex = payload["cutIndex"], survivors = payload["survivors"], cost = payload["cost"];
  if (!isCount(cutIndex)) {
    throw new LedgerError("hash-mismatch", "Revert payload cut index must be a non-negative integer");
  }
  if (!Array.isArray(survivors) || survivors.some(id => typeof id !== "string" || id.length === 0)) {
    throw new LedgerError("hash-mismatch", "Revert payload survivors must be non-empty node ids");
  }
  if (new Set(survivors as string[]).size !== survivors.length) {
    throw new LedgerError("hash-mismatch", "Revert payload survivors repeat a node id");
  }
  const numbers = record(cost, "revert cost");
  const costCut = numbers["cutIndex"], freedBytes = numbers["freedBytes"];
  const keptBytes = numbers["keptBytes"], receiptBytes = numbers["receiptBytes"];
  const netFreedBytes = numbers["netFreedBytes"];
  if (!isCount(costCut)) {
    throw new LedgerError("hash-mismatch", "Revert cost cut index must be a non-negative integer");
  }
  if (!isCount(freedBytes) || !isCount(keptBytes) || !isCount(receiptBytes)) {
    throw new LedgerError("hash-mismatch", "Revert cost byte counts must be non-negative integers");
  }
  if (typeof netFreedBytes !== "number" || !Number.isSafeInteger(netFreedBytes)) {
    throw new LedgerError("hash-mismatch", "Revert cost net bytes must be an integer");
  }
  if (costCut !== cutIndex) {
    throw new LedgerError("hash-mismatch", "Revert cost cut index differs from the plan");
  }
  if (netFreedBytes !== freedBytes - keptBytes - receiptBytes) {
    throw new LedgerError("hash-mismatch", "Revert cost net bytes disagree with the salvage arithmetic");
  }
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LedgerError("hash-mismatch", `Revert ${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function applicationHashBytes(material: unknown): Bytes {
  try { return canonicalBytesWithByteArrays(material); }
  catch (error) {
    throw error instanceof LedgerError ? error
      : new LedgerError("hash-mismatch", "Invalid application hash material", { cause: error });
  }
}
