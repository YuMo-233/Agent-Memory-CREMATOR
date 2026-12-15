import type { ValidationIssue } from "../guard/types.js";
import type { ReceiptField } from "../ledger/types.js";
import type { PruneRecordedFields } from "../prune/record.js";
import type {
  EpisodeId,
  EventId,
  IntentId,
  NodeId,
  RecallId,
  Revision,
  RuleId,
  SessionId,
} from "./identity.js";

export interface ApiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number | null;
}

export interface UsageObservation {
  readonly kind: "usage";
  readonly requestId: string;
  readonly revision: Revision;
  readonly estimatedInputTokens: number;
  readonly usage: ApiUsage;
}

export interface MeterReading {
  readonly requestId: string;
  readonly revision: Revision;
  readonly estimatedInputTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number | null;
  readonly estimateErrorTokens: number;
  readonly cachedInputShare: number | null;
}

export interface ForcedLossObservation {
  readonly kind: "forced-loss";
  readonly nativeEventId: string;
  readonly turnOrdinal: number;
  readonly inputTokensBefore: number | null;
  readonly inputTokensAfter: number | null;
}

export type HarnessObservation =
  | UsageObservation
  | ForcedLossObservation;

export interface TelemetryBase {
  readonly sessionId: SessionId;
  readonly atMs: number;
}

export type TelemetryEvent = TelemetryBase & (
  | {
      readonly kind: "usage-reconciled";
      readonly reading: MeterReading;
    }
  | {
      readonly kind: "validation";
      readonly eventId: EventId;
      readonly ok: boolean;
      readonly issues: readonly ValidationIssue[];
    }
  | {
      readonly kind: "application";
      readonly intentId: IntentId;
      readonly outcome: "applied" | "not-applied" | "unknown";
      readonly removedBytes: number;
      readonly generatedBytes: number;
      readonly recallIds: readonly RecallId[];
      readonly sealedEpisodeIds: readonly EpisodeId[];
    }
  | {
      readonly kind: "receipt-conflict";
      readonly intentId: IntentId;
      readonly host: "applied" | "not-applied";
      readonly field?: ReceiptField;
    }
  | {
      readonly kind: "recall";
      readonly recallId: RecallId;
      readonly restoredBytes: number;
    }
  | {
      readonly kind: "forced-loss";
      readonly observation: ForcedLossObservation;
    }
  | {
      readonly kind: "skip";
      readonly eventId: EventId;
      readonly ruleId: RuleId | null;
      readonly reason:
        | "no-plan"
        | "configuration-required"
        | "unsupported-capability"
        | "seal-latency"
        | "recovery-pending";
    }
  | {
      readonly kind: "revert-applied";
      readonly cutIndex: number;
      readonly freedBytes: number;
      readonly keptBytes: number;
      readonly receiptBytes: number;
      readonly netFreedBytes: number;
      readonly salvageShare: number | null;
      readonly survivorCount: number;
      readonly survivors: readonly NodeId[];
    }
  | ({
      readonly kind: "prune-recorded";
    } & PruneRecordedFields)
  | {
      readonly kind: "error";
      readonly eventId: EventId | null;
      readonly stage: "rule" | "ledger" | "apply" | "recovery";
      readonly message: string;
    }
);

export type TelemetrySink = (event: TelemetryEvent) => void;
