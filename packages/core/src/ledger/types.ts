import type {
  ByteRange, Bytes, EpisodeId, EventId, IntentId, RecallId, RemovalId, Revision,
  RuleId, SessionId, Sha256, SourceRef,
} from "../types/identity.js";
import type { Clock } from "../types/transcript.js";
import type { ValidationIssue } from "../guard/types.js";
import type { RevertCost } from "../revert/types.js";
import type { BlobStore } from "./blob-store.js";
import type { RecallRecord } from "./manifest.js";

export type {
  HashedRange, RecallManifest, RecallManifestPart, RecallPart, RecallRecord,
} from "./manifest.js";

export interface ArchiveRecord {
  readonly ruleId: RuleId;
  readonly removalId: RemovalId;
  readonly operationKind: "cap" | "seal" | "evict" | "span" | "verdict" | "proof" | "forget";
  readonly episodeId: EpisodeId | null;
  readonly title: string;
  readonly recall: RecallRecord;
}

export interface PreparableApplication {
  readonly sessionId: SessionId;
  readonly eventId: EventId;
  readonly baseRevision: Revision;
  readonly phase: "entry" | "at-rest";
  readonly applicationSha256: Sha256;
  readonly archives: readonly ArchiveRecord[];
  readonly appendRecords: readonly {
    readonly recordId: string;
    readonly bytes: Bytes;
    readonly sha256: Sha256;
  }[];
  readonly sealedEpisodeIds: readonly EpisodeId[];
  readonly mode?: "entry" | "append" | "rewrite" | "rehydrate" | "revert";
  readonly replacements?: readonly {
    readonly bytes: Bytes;
    readonly sha256: Sha256;
  }[];
  readonly revert?: {
    readonly cutIndex: number;
    readonly survivors: readonly string[];
    readonly cost: RevertCost;
  };
  readonly createdAtMs?: number;
}

export type PreparedApplication = PreparableApplication;

export interface PreparedIntent {
  readonly intentId: IntentId;
  readonly sessionId: SessionId;
  readonly eventId: EventId;
  readonly baseRevision: Revision;
  readonly applicationSha256: Sha256;
}

export interface ApplyReceipt {
  readonly intentId: IntentId;
  readonly sessionId: SessionId;
  readonly baseRevision: Revision;
  readonly resultRevision: Revision;
  readonly applicationSha256: Sha256;
  readonly appliedAtMs: number;
}

export type ReceiptField =
  | "intentId" | "sessionId" | "applicationSha256"
  | "baseRevision" | "resultRevision" | "appliedAtMs";

export interface LedgerEventBase {
  readonly sessionId: SessionId;
  readonly eventKey: string;
  readonly atMs: number;
}

export type LedgerEvent = LedgerEventBase & (
  | { readonly kind: "prepared"; readonly intentId: IntentId;
      readonly applicationSha256: Sha256 }
  | { readonly kind: "applied"; readonly receipt: ApplyReceipt }
  | { readonly kind: "abandoned"; readonly intentId: IntentId;
      readonly reason: string;
      readonly code?: string; readonly detail?: string }
  | { readonly kind: "validation"; readonly eventId: EventId;
      readonly ok: boolean; readonly issues: readonly ValidationIssue[] }
);

export interface LedgerEntry {
  readonly sequence: number;
  readonly event: LedgerEvent;
}

export interface Ledger {
  prepare(application: PreparableApplication): Promise<PreparedIntent>;
  append(event: LedgerEvent): Promise<LedgerEntry>;
  events(sessionId: SessionId): AsyncIterable<LedgerEntry>;
  recall(id: RecallId, options?: RecallOptions): Promise<RecallRecord>;
  close(): Promise<void>;
  export?(sessionId: SessionId): Promise<LedgerArchive>;
  hydrate?(archive: LedgerArchive): Promise<HydratedLedger>;
}

export interface LedgerArchive {
  readonly sessionId: SessionId;
  readonly archiveSha256: Sha256;
  readonly bytes: Bytes;
}

export interface HydratedLedger {
  readonly sessionId: SessionId;
  readonly events: number;
  readonly recalls: number;
}

export interface SourceFallbackRequest {
  readonly source: SourceRef;
  readonly path: string;
  readonly ranges: readonly ByteRange[];
}

export interface LedgerSourceReader {
  read(request: SourceFallbackRequest): Promise<Bytes>;
}

export interface RecallOptions {
  readonly reader?: LedgerSourceReader;
}

export interface SqliteLedgerOptions {
  readonly databasePath: string;
  readonly blobStore: BlobStore;
  readonly clock: Clock;
}

export type LedgerErrorCode =
  | "not-found"
  | "hash-mismatch"
  | "idempotency-conflict"
  | "storage"
  | "unsupported-schema";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LedgerError";
    this.code = code;
  }
}
