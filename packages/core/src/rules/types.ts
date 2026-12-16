import type { RacoonsConfig } from "../config.js";
import type { EngineInput } from "../engine/types.js";
import type { Episode } from "../episodes/types.js";
import type { MeterReading } from "../meter/token-meter.js";
import type {
  ByteRange,
  EpisodeId,
  LineRange,
  NodeId,
  NoteId,
  RemovalId,
  Revision,
  RuleId,
  SourceRef,
  UnitId,
} from "../types/identity.js";
import type {
  CapabilityFlags,
  FreshZone,
  SessionSnapshot,
} from "../types/transcript.js";

export interface RemovedSource {
  readonly source: SourceRef;
  readonly ranges: readonly ByteRange[];
}

export interface Removal {
  readonly id: RemovalId;
  readonly title: string;
  readonly sources: readonly RemovedSource[];
}

export type ProofKind =
  | "stale-read"
  | "superseded-read"
  | "superseded-by-reread"
  | "call-echo";

export const PROOF_RULE_IDS = [
  "stale-read", "superseded-read", "superseded-by-reread", "call-echo",
] as const;
export type ProofRuleId = (typeof PROOF_RULE_IDS)[number];

export function isProofRuleId(ruleId: string): ruleId is ProofRuleId {
  return (PROOF_RULE_IDS as readonly string[]).includes(ruleId);
}

export type Note =
  | {
      readonly id: NoteId;
      readonly kind: "cap-marker";
      readonly removalId: RemovalId;
    }
  | {
      readonly id: NoteId;
      readonly kind: "negative-fact";
      readonly episodeId: EpisodeId;
    }
  | {
      readonly id: NoteId;
      readonly kind: "receipt";
      readonly removalId: RemovalId;
      readonly unitId: UnitId;
      readonly path: string;
      readonly ranges: readonly LineRange[];
      readonly label: string | null;
    }
  | {
      readonly id: NoteId;
      readonly kind: "proof-receipt";
      readonly proofKind: ProofKind;
      readonly removalId: RemovalId;
      readonly unitId: UnitId;
      readonly path: string;
      readonly ranges: readonly LineRange[];
    };

export interface CapOp {
  readonly kind: "cap";
  readonly removalId: RemovalId;
  readonly keepHeadEndByte: number;
  readonly noteId: NoteId;
}

export interface SealOp {
  readonly kind: "seal";
  readonly mode: "append" | "replace";
  readonly episodeId: EpisodeId;
  readonly removalId: RemovalId | null;
  readonly noteId: NoteId;
}

export interface VerdictOp {
  readonly kind: "verdict";
  readonly removalId: RemovalId;
  readonly unitId: UnitId;
  readonly noteId: NoteId;
}

export interface ProofOp {
  readonly kind: "proof";
  readonly proofKind: ProofKind;
  readonly removalId: RemovalId;
  readonly unitId: UnitId;
  readonly noteId: NoteId;
}

export type Operation = CapOp | SealOp | VerdictOp | ProofOp;

export interface RulePlan {
  readonly ruleId: RuleId;
  readonly baseRevision: Revision;
  readonly removals: readonly Removal[];
  readonly notes: readonly Note[];
  readonly operations: readonly Operation[];
}

export interface RuleContext {
  readonly input: EngineInput;
  readonly snapshot: SessionSnapshot;
  readonly capabilities: CapabilityFlags;
  readonly config: RacoonsConfig;
  readonly freshZone: FreshZone;
  readonly episodes: readonly Episode[];
  readonly sealedEpisodeIds: readonly EpisodeId[];
  readonly reservedNodeIds: readonly NodeId[];
  readonly estimatedContentTokens: number;
  readonly latestUsage: MeterReading | null;
  readonly nowMs: number;
}

export interface Rule {
  readonly id: RuleId;
  plan(context: RuleContext): RulePlan | null;
}
