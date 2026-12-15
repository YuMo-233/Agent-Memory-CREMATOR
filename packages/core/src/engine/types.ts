import type { RacoonsConfig } from '../config.js';
import type { Guard } from '../guard/guard.js';
import type { ValidationResult, ValidatedApplication } from '../guard/types.js';
import type { ApplyReceipt, Ledger, PreparedIntent, ReceiptField } from '../ledger/types.js';
import type { Meter } from '../meter/meter.js';
import type { PrunePassApplication } from '../prune/pass-merge.js';
import type { RevertPlan } from '../revert/types.js';
import type { Rule } from '../rules/types.js';
import type { EventId, IntentId, LineRange, SessionId, UnitId } from '../types/identity.js';
import type { CapabilityFlags, Clock, SessionSnapshot, ToolResultNode } from '../types/transcript.js';
import type { TelemetrySink } from '../types/telemetry.js';

export type {
  ForcedLossObservation, HarnessObservation, TelemetryBase, TelemetryEvent, TelemetrySink,
} from '../types/telemetry.js';

export type EngineInput =
  | {
      readonly kind: 'at-rest';
      readonly eventId: EventId;
      readonly reason: 'step' | 'turn-end' | 'resume' | 'idle-past-ttl' | 'model-switch' | 'revisit';
    }
  | {
      readonly kind: 'prune';
      readonly eventId: EventId;
      readonly round: number;
      readonly verdicts: PrunePassApplication;
      readonly window: number | null;
    }
  | {
      readonly kind: 'forget';
      readonly eventId: EventId;
      readonly request: ForgetRequest;
    };

export interface ForgetRequest {
  readonly source: string;
  readonly ranges: readonly LineRange[];
  readonly label: string | null;
}

export interface Disposable {
  dispose(): void;
}

export interface ToolSpec {
  readonly name: 'forget' | 'necromancy';
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface HarnessAdapter {
  readonly capabilities: CapabilityFlags;
  onResult?(cb: (r: ToolResultNode) => Promise<ToolResultNode | void>): Disposable;
  applyRevert?(plan: RevertPlan): Promise<ApplyResult>;
  onAtRest(cb: (s: SessionSnapshot) => Promise<void>): Disposable;
  registerTools?(tools: readonly ToolSpec[]): Disposable;
  estimateTokens(text: string): number;
}

export interface ApplyRequest {
  readonly intent: PreparedIntent;
  readonly application: ValidatedApplication;
}

export type ApplyResult =
  | { readonly status: 'applied'; readonly receipt: ApplyReceipt }
  | {
      readonly status: 'not-applied';
      readonly reason: 'stale-revision' | 'unsupported' | 'host-error';
    }
  | { readonly status: 'unknown' };

export type ReceiptLookup =
  | { readonly status: 'applied'; readonly receipt: ApplyReceipt }
  | { readonly status: 'not-applied' }
  | { readonly status: 'unknown' };

export interface ReceiptConflict {
  readonly intentId: IntentId;
  readonly host: 'applied' | 'not-applied';
  readonly field?: ReceiptField;
}

export interface ApplicationPort {
  snapshot(): Promise<SessionSnapshot>;
  apply(request: ApplyRequest): Promise<ApplyResult>;
  commit?(): boolean;
  lookupReceipt(intentId: IntentId): Promise<ReceiptLookup>;
  refusal?(): { readonly code: string; readonly detail: string } | null;
}

export interface ReceiptReadFailure {
  readonly intentId: IntentId;
  readonly message: string;
}

export interface CommittedState {
  readonly sealedEpisodeIds: readonly string[];
  readonly events: Map<string, ApplyReceipt | null>;
  readonly blocked: boolean;
  readonly conflicts: readonly ReceiptConflict[];
  readonly unread: readonly ReceiptReadFailure[];
}

export interface PassInvalidation {
  readonly unitIds: readonly UnitId[];
  readonly stalePathKeys: readonly string[];
}

export interface EngineResult {
  readonly status: 'unchanged' | 'applied' | 'rejected' | 'recovery-pending';
  readonly intentId: IntentId | null;
  readonly receipt: ApplyReceipt | null;
  readonly committed?: boolean;
  readonly removedBytes?: number;
  readonly reason?: Extract<ApplyResult, { status: 'not-applied' }>['reason'];
  readonly validation: ValidationResult | null;
  readonly invalidation?: PassInvalidation | null;
}

export interface EngineOptions {
  readonly sessionId: SessionId;
  readonly capabilities: CapabilityFlags;
  readonly config: RacoonsConfig;
  readonly clock: Clock;
  readonly meter: Meter;
  readonly ledger: Ledger;
  readonly guard?: Guard;
  readonly rules: readonly Rule[];
  readonly port: ApplicationPort;
  readonly onTelemetry?: TelemetrySink;
}
