/**
 * Tiered compaction orchestration (ADR-0095): evaluates the tier-1 trigger at
 * `agent/pre-step` and hands a fire to the pass site; the queued tier-2 fold
 * or tier-3 fork summary runs at the host-compaction hijack point. It syncs
 * mount state and persists trigger counters.
 */
import type {
  ContentEstimate, RequestPrefix, SessionSnapshot, TierDecision, TieredCompactionConfig,
} from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';
import type {
  DshLlmService, DshMountSession, HostCompactionPoint, RacoonsSessionEntry,
} from './plugin.js';
import { addCrematedSums, withTriggerScale, writePruneRound } from './prune-round-store.js';
import type { T1KeptUnit } from './prune-round-store.js';
import type { ResolvedRacoonsStorage } from './storage.js';
import { foldTextOf } from './t2-fold.js';
import { buildT3ForkRequest, runT3Summary } from './t3-summary.js';
import type { T3SummarySession } from './t3-summary.js';
import { planTieredCut } from './tiered-cut.js';
import { quoteTieredSpan, spliceTieredSpan } from './tiered-splice.js';
import type { TieredSpliceByteFacts } from './tiered-splice.js';
import { countFoldedChat } from './tiered-splice.js';
import type { FoldedChatCount } from './tiered-splice.js';
import { t1TargetOf } from './host-point.js';
// Two counters share a name: the splice's (`./tiered-splice.js`, the fold card's
// whole-chat figure, ISSUE-1310) and this one (every kept row at its kind's
// density, the hijack's decision, ADR-0129 decision 5, ISSUE-1346). The second is
// imported under its own name.
import { countFoldedChat as countFoldedChatDensities, judgeFoldedChatCount } from './folded-chat-count.js';
import type {
  FoldedChatChars, FoldedChatCountRefusal, FoldedChatSession, FoldedChatVerdict,
} from './folded-chat-count.js';

export type TieredApplyResult =
  | {
      readonly applied: true;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
      /**
       * ADR-0129 decision 5: what the fold's row carries about the count of the
       * folded chat; null when the caller named no line to count against.
       */
      readonly foldCount: FoldCountRow | null;
      /**
       * ISSUE-1447: the depth of the whole chat the splice left, counted on the
       * counter that priced it - the replacement text plus every row the cut
       * kept after it. A tier-3 summary takes it on the surface the splice left,
       * so its card reports the fold card's population and meter. Null on a fold:
       * its depth is the quote's own chatCount, counted before the write.
       */
      readonly chatCount: FoldedChatCount | null;
    }
  | { readonly applied: false };

export interface ApplyT2FoldInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  readonly journal: MountJournal;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly signal?: AbortSignal;
  /**
   * ADR-0129 decision 5: the tier-3 line the count of the folded chat is read
   * against, whether that count may buy the summary in this hijack, and the
   * mount's host probe for the cross-check the fold's row carries. Without a
   * line the row carries no count.
   */
  readonly tierLine?: number | null;
  readonly countDecidesTier3?: boolean;
  readonly probeHostCount?: (fallbackReading: number) => Promise<HostCompactionPoint>;
}

export interface ApplyT3SummaryInput extends ApplyT2FoldInput {
  readonly llm: DshLlmService | undefined;
  /**
   * The T3 stream's deadline in ms (ISSUE-895), the asks' own setting; absent
   * takes `DEFAULT_ASK_TIMEOUT_MS` and `0` disables the timer.
   */
  readonly timeoutMs?: number;
}

export interface RunTieredBoundaryInput {
  readonly entry: RacoonsSessionEntry;
  readonly turn: number;
  readonly step: number;
  /**
   * The reading the ladder observes, or null when a resumed latch is waiting
   * for this process's first host usage row (ISSUE-894). Null journals the
   * local reading the ladder declined to take and evaluates nothing.
   */
  readonly reading: number | null;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly windowSource: 'config' | 'host-model-info' | null;
  /** ISSUE-894: the first host reading became the baseline on this boundary. */
  readonly firstHostReading?: boolean;
  /**
   * ADR-0104: the host compaction point on this boundary, recomputed from the
   * live window. Null when the window is unresolved; the target then stays the
   * stored bar and no host-point fire is owed.
   */
  readonly hostPointTokens?: number | null;
  /**
   * ADR-0108: the scale of the observation reading when the mount took it from
   * the host probe, or raised it with that probe's host-scale reading, instead
   * of reading the billed row alone. Absent keeps the pre-ADR-0108 derivation
   * from the billed row. A host-source probe reading is host scale even though
   * it is not a billed row; a fallback reading stays the mount's own (ISSUE-894).
   */
  readonly readingScale?: 'host' | 'local';
  /**
   * ADR-0108 / ISSUE-1181: which surface supplied the observation, named on the
   * audit row. A probe that raised the reading is named by its own source, not
   * by the billed row it displaced; absent keeps the pre-ADR-0108 derivation.
   */
  readonly readingSource?: 'local-estimate' | 'host-probe' | 'host-billed-prompt';
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
}

export interface TieredBoundaryOutcome {
  readonly decision: TierDecision;
  readonly pendingT1: boolean;
  /**
   * ADR-0104/0106: `min(baseline + threshold, hostPoint, stop)`; the cold
   * build's missing baseline leaves the bar alone as the first term.
   */
  readonly rearmAt: number | null;
  /** True when the host point or the stop line, not the stored bar, wins. */
  readonly rearmCapped: boolean;
}

/**
 * ADR-0099: the host's own compaction point as the prepended pre-step predicts
 * it, plus the 40% line and the queued tier-2 fold's dry depth. The source says
 * which reading the prediction used: the host's own meter, or the mount's own
 * reading when the host seams could not be reached.
 */
export interface HijackPoint {
  readonly reading: number;
  readonly thresholdTokens: number;
  readonly windowTokens: number;
  readonly source: 'host' | 'fallback';
  /** Why the host path was not used; only on a fallback point. */
  readonly reason?: string;
  /**
   * ISSUE-1189: the host's own answer the gate decided on, when the step's
   * tier-1 pass changed the surface before the gate looked. `reading` above is
   * then that pass's post-pass surface, and this field is the pre-pass number
   * the host's decision describes. Absent when both read the same surface.
   */
  readonly gateReading?: number;
}

export interface RunHijackPointInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  /** The hit depth the host predicted; its scale sets the next baseline. */
  readonly reading: number;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly llm: DshLlmService | undefined;
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
  readonly syncPass: (entry: RacoonsSessionEntry, session: DshMountSession) => void;
  readonly measureRequest: (
    entry: RacoonsSessionEntry,
    snapshot: SessionSnapshot,
    prefix: RequestPrefix | null,
  ) => ContentEstimate;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly signal?: AbortSignal;
  /** The T3 stream's deadline in ms (ISSUE-895); absent takes the asks' default. */
  readonly timeoutMs?: number;
  readonly hijack: HijackPoint;
  /**
   * ADR-0100: true when a finished tier-1 pass already ran at this boundary, so
   * the hijack's own reading is that pass's post-pass reading (decision 2, and
   * decision 6's comparison). The mount sets it from the pass's own result.
   */
  readonly t1PassFinished?: boolean;
  /**
   * ADR-0100: run the step's one tier-1 pass before the dry fold. The mount
   * supplies it only when no tier-1 pass already ran at this boundary; it
   * returns the pass's own outcome and the post-pass reading.
   */
  readonly runForcedT1?: () => Promise<ForcedT1Outcome>;
  /**
   * ADR-0122: a person pressed the popover's `T2 cremate now` item. It runs the
   * automatic tier 2 entire (ISSUE-1301, the owner's 2026-12-08 ruling): the
   * forced tier-1 pass with its ask, the fold priced on the post-pass reading,
   * the same write, the same baseline reset, and tier 3 when the fold misses.
   * Three things differ, and none is about the reset: no queued tier 2 is
   * required (the item folds whatever the tier state is), the item's own
   * `cremate-command` row stands where the host point's `tier-hijack`
   * prediction row would, and the tier-2 line does not decide the write
   * (ADR-0132: a press folds whatever the fold can fold). `label` is the item's
   * own words.
   */
  readonly manual?: { readonly label: string };
  /**
   * ADR-0129 decision 5: the mount's host compaction probe, asked once after
   * the fold for its own count of the folded chat. It is a cross-check on the
   * fold's row and decides nothing; absent, the row says it was not asked.
   */
  readonly probeHostCount?: (fallbackReading: number) => Promise<HostCompactionPoint>;
}

/**
 * ADR-0122: what one press of the popover's `T2 cremate now` item leaves
 * behind. The item's answer is built from it, and the `cremate-command`
 * journal row carries the same numbers.
 */
export interface ManualT2Report {
  /** Whether a queued tier 2 stood when the item was pressed, and was spent. */
  readonly queued: boolean;
  /**
   * The dry depth the fold leaves; null when no fold could be priced. A priced
   * projection, not a measurement (ADR-0129 decision 5), floored at zero when
   * the reading is under the fold's own price — so the item's card never
   * prints it as the depth of the whole chat (ISSUE-1310).
   */
  readonly postFoldTokens: number | null;
  /**
   * ISSUE-1310: the fold's own price — the early history it replaced, less the
   * fold text, both on the meter that priced the quote. It is read off the
   * quote alone: the reading less `postFoldTokens` mixes meters after a
   * restart and counts the tier-1 pass's removal as the fold's. Zero when no
  * fold could be priced; nothing was saved then.
  */
  readonly savedTokens: number;
  /**
   * ISSUE-1310 (owner ruling, 2026-12-09): the depth of the whole chat after
   * the fold, counted when the fold is priced and never waited for — the fold
   * text plus every row the cut keeps after it, on the meter that priced the
   * fold. The item's card prints it at once. Zero when no fold could be
   * priced; there is no fold to count behind.
   */
  readonly wholeChatTokens: number;
  /** The counter that gave `wholeChatTokens` (`countFoldedChat`). */
  readonly wholeChatTokensSource: FoldedChatCount['source'];
  /** The tier-2 share the fold must reach; null when the window is unknown. */
  readonly softLine: number | null;
  /** The tier-3 share the fold must stay under; null when there is none. */
  readonly t3SoftLine: number | null;
  /** True when the fold was written. */
  readonly written: boolean;
  /** The word for why nothing was written; empty when the fold was written. */
  readonly reason: string;
  /**
   * ADR-0122 / ISSUE-1301: what tier 3 did after a fold that missed, exactly as
   * the automatic ladder's miss runs it. `null` means no tier-3 attempt: the
   * fold was written, or the chat had no line to price one against.
   */
  readonly tier3: 'written' | 'refused' | null;
}

export interface HijackOutcome {
  readonly tier: 't2' | 't3' | null;
  readonly spliced: boolean;
  readonly estimate: ContentEstimate;
  /** Set only on a manual press: the numbers the item's answer names. */
  readonly manual?: ManualT2Report;
}

/**
 * ADR-0100: the forced tier-1 pass's outcome at the hijack point. `ok` is the
 * ordinary pass's own success bit (a finished pass); `reading` is the fresh
 * host reading a finished pass leaves for the dry fold, or null when no
 * post-pass reading could be taken (the pre-pass reading then stands).
 */
export interface ForcedT1Outcome {
  readonly ok: boolean;
  readonly reading: number | null;
  /**
   * ISSUE-1073: the source of the probe that answered `reading` — `'host'`
   * when the host's own meter answered, `'fallback'` when the mount's local
   * estimate stood in, null when no post-pass reading was taken.
   */
  readonly source: 'host' | 'fallback' | null;
}

/** A dry T2 fold: every price the write path runs, with nothing appended. */
export type T2FoldQuote =
  | {
      readonly ok: true;
      readonly text: string;
      readonly counts: { readonly reasoning: number; readonly user: number;
        readonly skill: number; readonly action: number };
      readonly startSeq: number;
      readonly endSeq: number;
      readonly shadowedNodes: number;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      /** ISSUE-1310: the whole chat behind the fold (`countFoldedChat`). */
      readonly chatCount: FoldedChatCount;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
    };

/**
 * Price a T2 fold without writing (ADR-0099). One path plans the cut, renders
 * the fold text and quotes the splice, so the hijack's dry depth and the row a
 * write would append are the same numbers.
 */
export function quoteT2Fold(input: {
  readonly session: DshMountSession;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  /**
   * The node ids a T1 pass kept whole (ADR-0101). Carried content enters
   * `replacementText`, so this dry quote prices it exactly as the write will.
   */
  readonly keptNodeIds?: ReadonlySet<string>;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly signal?: AbortSignal;
}): T2FoldQuote {
  const { session, tiered, turn, step, copyOriginBySeq, keptNodeIds, estimateMessage, signal }
    = input;
  const capturedSurface = [...(session.surface?.nodes ?? [])];
  const cut = planTieredCut(session, tiered.keepReasoningTurns, copyOriginBySeq);
  if (!cut.ok) return { ok: false, reason: cut.reason };

  const { text, counts } = foldTextOf(session, cut.shadowedSeqs, copyOriginBySeq, keptNodeIds,
    tiered.carryCheckpoints);
  const quote = quoteTieredSpan({
    session,
    turn,
    step,
    tier: 't2',
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedSeqs: cut.shadowedSeqs,
    capturedSurface,
    replacementText: text,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!quote.ok) return quote;
  // ISSUE-1310 (owner ruling, 2026-12-09): the depth of the whole chat after
  // the fold is counted here, while the fold is priced, and never waited for:
  // the fold text plus every row the cut keeps after it, counted by the one
  // function that priced the fold's own span.
  const chatCount = countFoldedChat({ session, estimateMessage,
    foldTokens: quote.replacementTokenCount, keptSeqs: cut.tailSeqs });
  return {
    ok: true,
    text,
    counts,
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: quote.shadowedTokenCount,
    replacementTokenCount: quote.replacementTokenCount,
    chatCount,
  };
}

/**
 * ISSUE-894: the latch snapshot a round write publishes, tagged with the scale
 * its baseline was set from (set just above, from this boundary's reading). A
 * state with no baseline states no scale unless it carries a deferred baseline
 * (ADR-0104): then the tag says which scale the first reading must have.
 */
function storedTriggerOf(entry: RacoonsSessionEntry): ReturnType<typeof withTriggerScale> {
  const state = entry.pruneTrigger.snapshot();
  const scale = state.lastFireUsage === null && !state.baselinePending
    ? null : entry.latchBaselineScale;
  return withTriggerScale(state, scale,
    { windowTokens: entry.windowTokens, model: entry.windowModel });
}

/**
 * The node ids a T1 keep names (ADR-0101), the fold builder's lookup. It is
 * rebuilt from the entry's live map on every fold, so a keep a pass added or a
 * removal deleted is reflected without another store read.
 */
function keptNodeIdsOf(kept: ReadonlyMap<string, T1KeptUnit>): ReadonlySet<string> {
  return new Set([...kept.values()].map(unit => unit.nodeId));
}

/**
 * What the fold's row carries about the count of the folded chat (ADR-0129
 * decision 5): the count, what it priced, the line and the band it was read
 * against, what it says about tier 3, and the host probe's cross-check.
 */
export interface FoldCountRow {
  /** The count of the folded chat in tokens; null when none could be taken. */
  readonly foldCount: number | null;
  /** `kept-rows` is a direct count of the rows the fold kept; `none` when no count could be taken. */
  readonly foldCountSource: 'kept-rows' | 'none';
  readonly foldCountChars?: FoldedChatChars;
  /** Why no count could be taken; present on `none` only. */
  readonly foldCountReason?: FoldedChatCountRefusal;
  readonly foldCountDetail?: string;
  /** The tier-3 line the count was read against; null without a window. */
  readonly foldCountLine: number | null;
  /** The band around that line; null without a line or a count. */
  readonly foldCountBand: number | null;
  readonly foldCountVerdict: FoldedChatVerdict | 'unavailable' | 'no-line';
  /**
   * `runs-in-hijack` when this count bought the summary here. Everything else
   * leaves the decision to the next boundary's billed reading.
   */
  readonly tier3Decision: 'runs-in-hijack' | 'next-billed-reading';
  /** The host probe's own count after the fold: a cross-check that decides nothing. */
  readonly hostCount: number | null;
  readonly hostCountSource: 'host' | 'fallback' | 'not-found' | 'threw' | 'not-asked';
  readonly hostCountReason?: string;
}

/**
 * Count the folded chat once the splice has landed and read it against the
 * tier-3 line (ADR-0129 decision 5). The host probe is asked for its own
 * count for the row only: after a fold that count is the retired projection's
 * arithmetic and decides nothing.
 */
async function foldCountRowOf(
  session: FoldedChatSession,
  tierLine: number | null,
  countDecidesTier3: boolean,
  probeHostCount: ((fallbackReading: number) => Promise<HostCompactionPoint>) | undefined,
): Promise<FoldCountRow> {
  const count = countFoldedChatDensities(session);
  const foldCount = count.ok ? count.tokens : null;
  let hostCount: number | null = null;
  let hostCountSource: FoldCountRow['hostCountSource'] = 'not-asked';
  let hostCountReason: string | undefined;
  if (probeHostCount !== undefined) {
    try {
      const point = await probeHostCount(foldCount ?? 0);
      if (point.found && point.source === 'host') {
        hostCount = point.reading;
        hostCountSource = 'host';
      } else {
        hostCountSource = point.found ? 'fallback' : 'not-found';
        hostCountReason = point.reason;
      }
    } catch (error) {
      hostCountSource = 'threw';
      hostCountReason = error instanceof Error ? error.message : String(error);
    }
  }
  const judged = count.ok && tierLine !== null ? judgeFoldedChatCount(count.tokens, tierLine) : null;
  const foldCountVerdict: FoldCountRow['foldCountVerdict'] = !count.ok ? 'unavailable'
    : judged === null ? 'no-line' : judged.verdict;
  return {
    foldCount,
    foldCountSource: count.ok ? 'kept-rows' : 'none',
    ...(count.ok ? { foldCountChars: count.chars } : { foldCountReason: count.reason }),
    ...(!count.ok && count.detail !== undefined ? { foldCountDetail: count.detail } : {}),
    foldCountLine: tierLine,
    foldCountBand: judged?.band ?? null,
    foldCountVerdict,
    tier3Decision: countDecidesTier3 && foldCountVerdict === 'over'
      ? 'runs-in-hijack' : 'next-billed-reading',
    hostCount,
    hostCountSource,
    ...(hostCountReason === undefined ? {} : { hostCountReason }),
  };
}

/**
 * Plan, fold, and atomically splice early session history for Tier-2 (T2).
 * Fails closed on insufficient turns or splice refusal.
 */
export async function applyT2Fold(input: ApplyT2FoldInput): Promise<TieredApplyResult> {
  const {
    session, entry, tiered, turn, step, journal, estimateMessage, flush, signal,
    tierLine, countDecidesTier3, probeHostCount,
  } = input;
  const sessionId = entry.sessionId;
  const capturedSurface = [...(session.surface?.nodes ?? [])];

  const cut = planTieredCut(session, tiered.keepReasoningTurns, entry.copyOriginBySeq);
  if (!cut.ok) {
    journal('t2-fold-skipped', { sessionId, turn, step, tier: 't2', reason: cut.reason });
    return { applied: false };
  }

  const { text, counts } = foldTextOf(session, cut.shadowedSeqs, entry.copyOriginBySeq,
    keptNodeIdsOf(entry.keptUnits), tiered.carryCheckpoints);

  const splice = await spliceTieredSpan({
    session,
    turn,
    step,
    tier: 't2',
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedSeqs: cut.shadowedSeqs,
    capturedSurface,
    replacementText: text,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(flush === undefined ? {} : { flush: async () => { await flush(session); } }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!splice.ok) {
    journal('t2-fold-skipped', {
      sessionId,
      turn,
      step,
      tier: 't2',
      reason: splice.reason,
      ...(splice.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: splice.shadowedTokenCount }),
      ...(splice.replacementTokenCount === undefined ? {} : { replacementTokenCount: splice.replacementTokenCount }),
      // ISSUE-997: a price row that landed before the refusal is named here.
      ...(splice.priceSeq === undefined ? {} : { priceSeq: splice.priceSeq }),
      ...(splice.startSeq === undefined ? {} : { startSeq: splice.startSeq }),
      ...(splice.summarySeq === undefined ? {} : { summarySeq: splice.summarySeq }),
      ...(splice.detail === undefined ? {} : { detail: splice.detail }),
    });
    return { applied: false };
  }

  // ADR-0129 decision 5: the fold's row carries the count of the folded chat,
  // taken on the surface the splice left before anything else touches it.
  const foldCount = tierLine === undefined ? null
    : await foldCountRowOf(session, tierLine, countDecidesTier3 === true, probeHostCount);

  journal('t2-folded', {
    sessionId,
    turn,
    step,
    tier: 't2',
    ...(foldCount === null ? {} : foldCount),
    priceSeq: splice.priceSeq,
    ...(splice.compactionId === undefined ? {} : { compactionId: splice.compactionId }),
    ...(splice.startSeq === undefined ? {} : { startSeq: splice.startSeq }),
    ...(splice.summarySeq === undefined ? {} : { summarySeq: splice.summarySeq }),
    ...(splice.endSeq === undefined ? {} : { endSeq: splice.endSeq }),
    ...(splice.closeError === undefined ? {} : { closeError: splice.closeError }),
    replacementSeq: splice.replacementSeq,
    lastSeqBeforeBlock: splice.lastSeqBeforeBlock,
    shadowedRange: { start: cut.startSeq, end: cut.endSeq },
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    startIdx: cut.startIdx,
    cutIdx: cut.cutIdx,
    cutBasis: cut.cutBasis,
    keptTurns: cut.keptTurns,
    reasoningItems: counts.reasoning,
    userItems: counts.user,
    skillItems: counts.skill,
    actionItems: counts.action,
    removedWithoutRecall: cut.shadowedSeqs.length,
    ...entry.pruneTrigger.tierState,
  });

  return {
    applied: true,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    racoonsBytes: splice.racoonsBytes,
    foldCount,
    chatCount: null,
  };
}

/**
 * Plan, fork-summarize, and atomically splice early session history for Tier-3 (T3).
 * Always journals `t3-compact-ask` whenever an LLM stream was attempted so spend
 * tracking accounts for every call, and fails closed without mutating the surface.
 */
export async function applyT3Summary(input: ApplyT3SummaryInput): Promise<TieredApplyResult> {
  const { session, entry, tiered, turn, step, llm, journal, estimateMessage, flush, signal } = input;
  const sessionId = entry.sessionId;
  const capturedSurface = [...(session.surface?.nodes ?? [])];
  const capturedCompactionGen = entry.compactionGeneration;

  const cut = planTieredCut(session, tiered.keepReasoningTurns, entry.copyOriginBySeq);
  if (!cut.ok) {
    journal('t3-summary-skipped', { sessionId, turn, step, tier: 't3', reason: cut.reason });
    return { applied: false };
  }

  const part = cut.priorSummaryCount + 1;
  if (llm === undefined) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: 'no-llm-service',
    });
    return { applied: false };
  }

  const built = buildT3ForkRequest(session as T3SummarySession, cut.prefixSeqs, part, signal);
  if (!built.ok) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: built.reason === 'no-header' ? 'no-fork-request' : built.reason,
      ...(built.reason === 'incomplete-projection'
        ? { missingSeqs: built.missingSeqs }
        : {}),
    });
    return { applied: false };
  }

  const result = await runT3Summary(llm, built.request, part, input.timeoutMs);
  journal('t3-compact-ask', {
    sessionId,
    turn,
    step,
    part,
    t3Seq: cut.endSeq,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  });

  if (!result.ok) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: result.reason,
      message: result.message,
      // ISSUE-891: the provider's own code, when the finish chunk named one.
      ...(result.code === undefined ? {} : { code: result.code }),
    });
    return { applied: false };
  }

  if (entry.compactionGeneration !== capturedCompactionGen) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: 'compaction-changed',
    });
    return { applied: false };
  }

  const splice = await spliceTieredSpan({
    session,
    turn,
    step,
    tier: 't3',
    part,
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedSeqs: cut.shadowedSeqs,
    capturedSurface,
    replacementText: result.text,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(flush === undefined ? {} : { flush: async () => { await flush(session); } }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!splice.ok) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: splice.reason,
      ...(splice.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: splice.shadowedTokenCount }),
      ...(splice.replacementTokenCount === undefined ? {} : { replacementTokenCount: splice.replacementTokenCount }),
      // ISSUE-997: a price row that landed before the refusal is named here.
      ...(splice.priceSeq === undefined ? {} : { priceSeq: splice.priceSeq }),
      ...(splice.detail === undefined ? {} : { detail: splice.detail }),
    });
    return { applied: false };
  }

  // ISSUE-1447: the summary card reports the depth of the whole chat the splice
  // left, on the fold card's population and meter: the summary text the splice
  // priced, plus every row the cut kept after it, counted on the surface the
  // splice left. The leading system row and prior summaries stay outside it.
  const chatCount = countFoldedChat({
    session,
    estimateMessage,
    foldTokens: splice.replacementTokenCount,
    keptSeqs: cut.tailSeqs,
  });

  journal('t3-summarized', {
    sessionId,
    turn,
    step,
    tier: 't3',
    part,
    wholeChatTokens: chatCount.tokens,
    wholeChatTokensSource: chatCount.source,
    priceSeq: splice.priceSeq,
    replacementSeq: splice.replacementSeq,
    lastSeqBeforeBlock: splice.lastSeqBeforeBlock,
    shadowedRange: { start: cut.startSeq, end: cut.endSeq },
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    startIdx: cut.startIdx,
    cutIdx: cut.cutIdx,
    keptTurns: cut.keptTurns,
    removedWithoutRecall: cut.shadowedSeqs.length,
    ...entry.pruneTrigger.tierState,
  });

  return {
    applied: true,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    racoonsBytes: splice.racoonsBytes,
    // A tier-3 summary is never the fold whose chat was counted.
    foldCount: null,
    chatCount,
  };
}

/**
 * Evaluate the tiered trigger once at a step boundary, journal `prune-threshold`,
 * and hand a tier-1 fire down to the mount's prune pass site. ADR-0099 decision
 * 6 leaves the boundary no other fire: tiers 2 and 3 run only at the host
 * compaction hijack point (`runHijackPoint`).
 */
export async function runTieredBoundary(input: RunTieredBoundaryInput): Promise<TieredBoundaryOutcome> {
  const {
    entry, turn, step, reading, estimate, prefix, windowSource, target, journal,
  } = input;

  const latch = entry.pruneTrigger.snapshot();
  // ISSUE-894: null is a resumed latch waiting for this process's first host
  // reading. The ladder records the local number it declined to observe and
  // leaves every counter and baseline untouched; the first host reading later
  // becomes the baseline (`takeFirstHostBaseline` in the mount).
  // ADR-0108: the scale this boundary's reading carries. The mount passes it
  // when the host probe supplied the observation or raised it at host scale;
  // otherwise the billed row (or the local estimate when no row stands) is the
  // source, exactly as before.
  const readingScale: 'host' | 'local' = input.readingScale
    ?? (entry.billedPromptTokens === null ? 'local' : 'host');
  // ADR-0121: a reading under the baseline lowers it, but only a host-billed
  // reading may: a local estimate is not the host's low point (ISSUE-1285).
  const decision: TierDecision = reading === null
    ? { fired: false, tier: null, reason: 'stood-down' }
    : entry.pruneTrigger.observeTier(reading, { billed: readingScale === 'host' });
  const tierState = entry.pruneTrigger.tierState;
  // ISSUE-894: a fire and the baseline step a pass leaves both set the baseline
  // at the reading's own scale. A below-bar or no-growth observation leaves the
  // baseline (and its scale) untouched. Recorded before this function's round
  // writes, so the persisted marker describes the state it rides with.
  //
  // ADR-0129 decision 3 retired ADR-0105 decision 1's at-line arm, so only a
  // fire and the baseline step set the baseline's scale. The tag matters because
  // the baseline a local estimate made would otherwise be compared to the first
  // host-billed reading (test/tiered-compaction.test.ts:448 observed exactly
  // that), which ISSUE-894 forbids: the first host reading re-bases the
  // consumed local baseline (`forceBaselineForFirstHostReading`) instead of
  // being judged by it.
  // ADR-0108: a probe-supplied reading keeps its own scale here.
  if (reading !== null) {
    if (readingScale === 'host') entry.hostReadingSeen = true;
    if (decision.fired || decision.reason === 'baseline') entry.latchBaselineScale = readingScale;
  }

  // ADR-0104 decision 3: the effective target is the rebuild baseline plus the
  // stored bar, bounded by the unchanged 70% stop line. ADR-0126 takes the host
  // point out of it: the point triggers the ladder, it decides no fire, so the
  // row below reports it beside the target and the target does not read it.
  const hostPointTokens = input.hostPointTokens ?? null;
  const effectiveTarget = t1TargetOf(latch.lastFireUsage, entry.pruneTrigger.threshold,
    entry.windowTokens, entry.pruneTrigger.tierLineTokens);
  journal('prune-threshold', {
    sessionId: entry.sessionId,
    estimatedTokens: reading ?? estimate.totalTokens,
    billedPromptTokens: entry.billedPromptTokens,
    contentTokens: estimate.contentTokens,
    prefixTokens: estimate.prefixTokens,
    estimate: prefix === null ? 'content' : 'content+prefix',
    // ADR-0108: the row names which surface the reading came from. A probe that
    // supplied the observation is named by its own source, not by the row it
    // raised or displaced (ISSUE-1181 minor4).
    barReading: input.readingSource ?? (readingScale === 'local' ? 'local-estimate'
      : entry.billedPromptTokens === null ? 'host-probe' : 'host-billed-prompt'),
    threshold: entry.pruneTrigger.threshold,
    window: entry.windowTokens,
    windowSource,
    skipAt: entry.pruneTrigger.skipThreshold,
    // The tiered stand-down stops at the adjustable post-pass line
    // (`t2PostPassRatio`, default 40%), so the audit field names that line, not
    // the single-tier 55% line the plugin's single-tier rows keep.
    postPassStopAt: entry.pruneTrigger.postPassStopLine,
    latch,
    crossed: decision.fired,
    tier: decision.tier,
    tierReason: decision.reason,
    // ADR-0104 decision 5: the effective target rides the row that carries the
    // baseline it derives from; the stored `threshold` above stays the bar.
    rearmAt: effectiveTarget === null ? null : effectiveTarget.rearmAt,
    hostPoint: hostPointTokens,
    ...(effectiveTarget === null || !effectiveTarget.capped ? {} : { rearmCapped: true }),
    t1Count: tierState.t1Count,
    t2Count: tierState.t2Count,
    t1Failed45: tierState.t1Failed45,
    t2Queued: tierState.t2Queued,
    ...(reading === null ? { deferred: 'awaiting-host-reading' } : {}),
    ...(input.firstHostReading === true ? { firstHostReading: true } : {}),
  });

  if (reading === null) {
    return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  if (!decision.fired) {
    // ISSUE-1136: an observation that sets the excursion mark is durable on
    // the same boundary, as the baseline step and a fire already are. Without
    // the write a restart restores the pre-excursion snapshot and the next
    // above-bar reading is judged as no-growth instead of a crossing.
    const setsExcursion = decision.reason === 'below-bar' && !latch.belowSinceFire;
    // ADR-0105 decision 3's persist-before-the-hijack rule stands: the baseline
    // and the excursion mark are durable before the hijack gate in the same
    // step, so a crash between this write and `consumeT2Queue` restores the
    // queue; the stored trigger carries the consumed `lastFireUsage`,
    // `belowSinceFire`, the queue flag and the baseline's scale.
    if ((decision.reason === 'baseline' || setsExcursion) && target !== undefined) {
      writePruneRound(
        target,
        entry.pruneRounds,
        journal,
        entry.sessionId,
        storedTriggerOf(entry),
      );
    }
    return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  if (decision.tier === 't1') {
    // ISSUE-898: the fire is on disk before the paid pass starts. Without this
    // write a stop between the decision and the pass's `finally` leaves the
    // pre-fire snapshot on disk, and the restart's first reading fires the same
    // T1 pass again. The interrupted pass is NOT replayed: one crossing may bill
    // one ask, and a replay would be the duplicate the issue removes. The next
    // crossing (a re-arm bar of growth, or a below-bar excursion) fires the next
    // T1, and the ladder's counters already count this one.
    if (target !== undefined) {
      writePruneRound(
        target,
        entry.pruneRounds,
        journal,
        entry.sessionId,
        storedTriggerOf(entry),
      );
    }
    return { decision, pendingT1: true, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  // ADR-0099 decision 6: `observeTier` answers only `'t1'` on a fire, so this
  // boundary runs no tier-2 or tier-3 splice. Both apply functions stay for the
  // hijack point, where the queued tier 2 and its tier-3 fallback run.
  return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
    rearmCapped: effectiveTarget?.capped ?? false };
}

/**
 * ADR-0129 decision 4: a written splice is finished from two callers — the host
 * compaction point's chain and the boundary that runs the summary a fold still
 * owes — so the fields they share are named once here.
 */
interface SpliceFinishInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
  readonly syncPass: RunHijackPointInput['syncPass'];
  readonly measureRequest: RunHijackPointInput['measureRequest'];
}

/**
 * Finish one written T2 or T3 splice: clear the stale host reading, count the
 * generation, refresh the local estimate, set the trigger's next baseline and
 * publish the trigger state. The same steps `runTieredBoundary` takes after a
 * splice.
 *
 * ADR-0129 decision 5 splits the two rungs here. A tier-2 fold sets NO baseline
 * of its own: the host bills the request this pre-step leaves behind, so the
 * fold's real result is the next boundary's reading and the latch defers its
 * baseline to it (`post-t2`). A tier-3 summary keeps the baseline it always had
 * (`reading` less the splice's priced saving, ADR-0099), and the over-share arm
 * of ADR-0126 decision 3 reads that same number — a rung this change does not
 * touch. ISSUE-1038: `readingScale` names the reading's source.
 */
async function finishHijackSplice(input: SpliceFinishInput,
  applied: Extract<TieredApplyResult, { readonly applied: true }>,
  tier: 't2' | 't3',
  reading: number, readingScale: 'host' | 'local'): Promise<ContentEstimate> {
  const { session, entry, prefix, target, journal, syncPass, measureRequest } = input;
  entry.billedPromptTokens = null;

  entry.lastAssistantOutputTokens = null;
  entry.compactionGeneration += 1;
  // ISSUE-1170: the landed replacement row is the only source of these sums. Its
  // own `racoonsBytes` facts are added raw to the session's carrier; a refused
  // splice never reaches this function, so it adds nothing. The carrier lives in
  // the same file as the trigger, which carries it forward below.
  if (target !== undefined) {
    addCrematedSums(target, entry.sessionId, tier, {
      shadowed: applied.racoonsBytes.shadowedByteCount,
      replacement: applied.racoonsBytes.replacementByteCount,
      superseded: applied.racoonsBytes.supersededReplacementBytes,
      removals: applied.racoonsBytes.removalCount,
    }, journal);
  }
  let postEstimate = input.estimate;
  try {
    syncPass(entry, session);
    postEstimate = measureRequest(entry, await entry.port.snapshot(), prefix);
  } catch {
    // The splice already landed its rows; the baseline is derived from the
    // reading the fold used, so a failed estimate refresh cannot lose the
    // completion.
  }
  if (readingScale === 'host') entry.hostReadingSeen = true;
  const saved = applied.shadowedTokenCount - applied.replacementTokenCount;
  const postTokens = Math.max(0, Math.round(reading - saved));
  if (tier === 't2') {
    // ADR-0129 decision 5: the fold's measured result is the next reading. The
    // queue and the miss are spent and the baseline is deferred; no priced
    // projection becomes a baseline.
    entry.pruneTrigger.noteT2FoldCompleted();
  } else {
    // ISSUE-1038: the post-splice baseline is the reading the summary used, so
    // its scale tag is that reading's own — never the scale the pre-splice
    // baseline was saved with (ISSUE-894's pattern).
    const stored = entry.pruneTrigger.noteTierSpliceCompleted(postTokens);
    if (stored) entry.latchBaselineScale = readingScale;
  }
  /*
   * ADR-0126 decision 3 (owner, 2026-12-08: "T3 over N% = native compaction next
   * trigger (and reset everything)"): a tier-3 result over N — the tier-3 share
   * that escalated step 2 to step 3, `t3SoftLine`, not the host point — makes the
   * host's own compaction the next trigger. The arm is ADR-0109's, unchanged: one
   * `compaction/start` row at most may carry `t3-retained-prefix-above-point`, and
   * `observe` consumes the arm on the first native row. The rest is this record's:
   * the ladder resets here (baseline, arm marks, tier-2 queue, ladder state) and
   * the hijack stands down while the arm stands, so no fold and no second summary
   * pay for the same cycle.
   */
  if (tier === 't3') {
    const t3SoftLine = entry.pruneTrigger.t3SoftLine;
    if (t3SoftLine !== null && postTokens >= t3SoftLine) {
      entry.t3RetainedPrefixAboveHostPoint = true;
      // ISSUE-1401: the arm is a verdict about a surface measured against the
      // tier-3 share of THIS window (t3SoftLine = floor(ratio x W) + 1). The
      // stamp is what lets a later boundary tell whether the share the arm read
      // is still the share a reading is judged by.
      entry.t3ArmWindowTokens = entry.windowTokens;
      entry.pruneTrigger.noteT3ResultOverShare(postTokens);
    }
  }
  if (target !== undefined) {
    writePruneRound(
      target,
      entry.pruneRounds,
      journal,
      entry.sessionId,
      storedTriggerOf(entry),
    );
  }
  return postEstimate;
}

/**
 * ISSUE-1401: whether the retained-prefix arm still describes the surface in
 * front of the ladder.
 *
 * ADR-0126 decision 3 makes the host's compaction the next trigger after a
 * tier-3 result over the share, and the arm stands until that compaction
 * labels its start row. That rule is about one window: the share it compares
 * against is a percentage of the window, and a window change re-derives the
 * share, the tier line and the baseline. An arm the old window armed then
 * names a condition nobody re-checks, and the hijack stays stood down for the
 * rest of the session: the owner's case (a 500,000 window set to 200,000)
 * leaves the arm standing against a share that no longer exists.
 *
 * So the arm applies only while the window it was measured under is still the
 * current one. The host's compaction stays the ordinary exit; a window change,
 * a model switch and a rebuild that removed bytes lower it outright.
 */
export function retainedPrefixArmApplies(
  entry: Pick<RacoonsSessionEntry,
    't3RetainedPrefixAboveHostPoint' | 't3ArmWindowTokens' | 'windowTokens'>,
): boolean {
  if (!entry.t3RetainedPrefixAboveHostPoint) return false;
  // A stamp taken while the window was unknown cannot be compared; the arm
  // keeps the pre-ISSUE-1401 behaviour (it stands until the host's compaction).
  if (entry.t3ArmWindowTokens === null || entry.windowTokens === null) return true;
  return entry.t3ArmWindowTokens === entry.windowTokens;
}

/**
 * ISSUE-1401: lower the arm where the surface it names is no longer the one
 * the ladder will judge: a window change, a model switch (a new scale for the
 * same window) and a rebuild that removed bytes (the surface shrank under the
 * share). The host's own compaction keeps its exit in the native handler.
 */
export function lowerRetainedPrefixArm(
  entry: Pick<RacoonsSessionEntry, 't3RetainedPrefixAboveHostPoint' | 't3ArmWindowTokens'>,
): void {
  entry.t3RetainedPrefixAboveHostPoint = false;
  entry.t3ArmWindowTokens = null;
}
/**
 * ADR-0099 decision 3: whether a dry fold reaches the 40% line. The latch's
 * soft line is the first reading strictly over 40% — `floor(0.4 × W) + 1` —
 * so the fold is written when its post-fold depth is at or below
 * `floor(0.4 × W)`, and a depth at the soft line itself is a dry miss.
 */
export function foldReachesLine(postFoldTokens: number, softLine: number): boolean {
  return postFoldTokens < softLine;
}

/**
 * ADR-0099: run the tier chain at the host-compaction hijack point. ADR-0129
 * decision 4 states the chain: one forced tier-1 pass, then the tier-2 fold,
 * which is written at the point, then tier 3 only when the reading measured
 * after the fold is still over the line. The chain runs at the point whether or
 * not a queued tier 2 stands: the point is a trigger and decides no tier.
 *
 * The dry write test of ADR-0099 decision 3 and decision 10's priced escalation
 * are retired for the automatic chain (ADR-0129 decision 5): a fold the priced
 * projection called a miss is written and measured instead, and the paid summary
 * is bought only by a measured miss. Nothing else stops the write but a quote
 * with no span to fold. The queue is spent either way and the fold records the
 * tier-2 pass.
 *
 * ADR-0129 decision 5: once the fold is written the folded chat is counted at
 * once (`countFoldedChat`, every kept row at its kind's density). Over the
 * tier-3 line by more than the band, tier 3 runs in this hijack. Under it by
 * more than the band, none runs. Inside the band, and when no count can be
 * taken, the next boundary's billed reading decides, as it confirms the count
 * in every case.
 *
 * A manual press keeps its own rules (ADR-0122, ADR-0130, ADR-0132): it folds
 * whatever the quote can fold, whatever the tier-2 line and the tier-3 share
 * say, prices its fold on the post-pass reading, and starts no tier 3 of its
 * own, whatever the count says; the reading billed after the fold decides
 * that next for it.
 *
 * ADR-0100: before the fold the hijack runs the step's one tier-1 pass (when the
 * mount reports none ran earlier) and uses the post-pass reading it leaves; a
 * finished pass at or below the 40% line ends the hijack with no fold and no
 * summary, at the host point too (ADR-0129 decision 6: that result released the
 * hold). A failed pass leaves the pre-pass reading in charge, so the fold runs
 * on the unpruned surface exactly as this record states.
 *
 * ADR-0132: that early end belongs to the automatic caller. A press folds
 * whatever the fold can fold, whatever the tier-2 line says, and says so in
 * plain words when there is nothing to fold.
 */
export async function runHijackPoint(input: RunHijackPointInput): Promise<HijackOutcome> {
  const {
    session, entry, tiered, turn, step, reading: prePassReading, estimate, prefix, llm, target,
    journal, syncPass, measureRequest, estimateMessage, flush, signal, timeoutMs,
    probeHostCount: probeHost,
  } = input;
  const { windowTokens, thresholdTokens, source, reason, gateReading } = input.hijack;
  const sessionId = entry.sessionId;
  const manual = input.manual;

  // ADR-0122: a manual press folds whatever the tier state is, so the queue is
  // spent when it stands and the press proceeds without one.
  //
  // ADR-0129 decision 4: the host point runs the chain whether or not a queued
  // tier 2 stands. ADR-0099's queue requirement stood the chain down for want of
  // an arm, and an arm that only a pass result may set would leave the point
  // with nothing to do in exactly the rounds this record is about. The point is
  // a trigger and decides no tier, so a round that armed nothing still reaches
  // the forced pass, the fold and the measured tier-3 test.
  const queued = entry.pruneTrigger.consumeT2Queue();
  // ADR-0099 R-A: spend the queue in the STORED trigger state before the
  // forced pass, the dry quote or any tier-3 ask. A restart after a crash in
  // any of those finds nothing queued and the host compacts at its next
  // predicted point (decision 4). A failed write journals itself; the
  // in-memory queue is spent and the hijack never blocks on its own durability.
  if (target !== undefined) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
  }

  const softLine = entry.pruneTrigger.t2SoftLine;
  if (softLine === null) {
    journal(manual === undefined ? 'tier-hijack' : 'cremate-command',
      { sessionId, turn, step, tier: 't2', source, reading: prePassReading,
      threshold: thresholdTokens, window: windowTokens,
      ...(gateReading === undefined ? {} : { gateReading }),
      decision: 'none',
      reason: 'no-soft-line',
      ...(manual === undefined ? {} : { item: manual.label, queued }) });
    if (manual !== undefined) {
      return { tier: 't2', spliced: false, estimate,
        manual: { queued, postFoldTokens: null, savedTokens: 0, wholeChatTokens: 0,
          wholeChatTokensSource: 'chars-over-four',
          softLine: null, t3SoftLine: null,
          written: false, reason: 'no-soft-line', tier3: null } };
    }
    return { tier: null, spliced: false, estimate };
  }
  /*
   * ADR-0099 decision 10: `HijackPoint.thresholdTokens` is the host's own
   * compaction threshold for this step — the point the prepended pre-step
   * predicted the host would compact at — and it says where this hijack runs,
   * not which rung runs. `t3SoftLine` is the latch's own derivation of the
   * tier-3 share, so no mount recomputes the share here.
   */
  const t3SoftLine = entry.pruneTrigger.t3SoftLine;

  // ISSUE-1038: whether a billed host row stands behind this hijack's fallback
  // reading. Captured before the tier-1 pass below ends, because a pass end
  // drops the pre-pass row (ISSUE-816) and the splice then cannot tell a
  // host-scale fallback reading from a local one.
  const billedRowBeforePass = entry.billedPromptTokens !== null;
  // ADR-0100: one tier-1 pass before any tier-2 or tier-3 work. The mount
  // supplies the callback only when no tier-1 pass already ran at this step;
  // a failed pass answers `ok: false` and the pre-pass reading stands below.
  const forced = input.runForcedT1 === undefined ? null : await input.runForcedT1();
  const postPassReading = forced !== null && forced.ok && forced.reading !== null
    ? forced.reading : null;
  const reading = postPassReading ?? prePassReading;
  // ISSUE-1038: the scale of the reading the splice's new baseline derives
  // from. A host-probe answer is host tokens. A fallback post-pass answer is
  // the forced pass's own local estimate input; a pre-pass fallback is the
  // billed host row when one stood before the pass cleared it, the local
  // estimate otherwise. ISSUE-1073: the post-pass branch takes the post-pass
  // probe's own source, never the hijack probe's.
  const readingScale: 'host' | 'local' = postPassReading !== null
    ? (forced?.source === 'host' ? 'host' : 'local')
    : (input.hijack.source === 'host' || billedRowBeforePass ? 'host' : 'local');

    // ADR-0100 decision 6: a finished tier-1 pass that reaches the 40% line ends
  // the hijack here. The queue is already spent; no fold or summary row is
  // written and no model call is made. A forced pass counts only when its
  // post-pass reading was actually taken; an ordinary pass at this step counts
  // through `t1PassFinished`, with its probe reading above.
  const t1Finished = forced !== null
    ? forced.ok && postPassReading !== null
    : input.t1PassFinished === true;
  // ADR-0099 decision 10: the share decides the rung, so a pass that brings the
  // depth under the tier-2 share ends the ladder at the host point too; the host
  // then compacts on the surface the pass left, or declines under its own point.
  const tierOneSufficed = t1Finished && reading < softLine;
  /*
   * ADR-0132: the line is the automatic caller's reason to stop. A press folds
   * whatever the fold can fold, whatever the line says, so it falls through to
   * the quote below and its own row names that the tier-1 pass alone sufficed.
   */
  if (tierOneSufficed && manual === undefined) {
    journal('tier-hijack', {
      sessionId, turn, step, source, reading, threshold: thresholdTokens, window: windowTokens,
      softLine, decision: 't1-sufficient', forcedT1: forced !== null,
      ...(gateReading === undefined ? {} : { gateReading }),
      ...(reason === undefined ? {} : { fallbackReason: reason }),
    });
    return { tier: null, spliced: false, estimate };
  }

  const quote = quoteT2Fold({
    session,
    tiered,
    turn,
    step,
    copyOriginBySeq: entry.copyOriginBySeq,
    keptNodeIds: keptNodeIdsOf(entry.keptUnits),
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(signal === undefined ? {} : { signal }),
  });
  const postFoldTokens = quote.ok
    ? Math.max(0, Math.round(reading - (quote.shadowedTokenCount - quote.replacementTokenCount)))
    : null;
  const foldReachesT2 = postFoldTokens !== null && foldReachesLine(postFoldTokens, softLine);
  /*
   * ADR-0099 decision 10's priced escalation, kept as a row fact. It decides no
   * write now: the automatic chain writes on the quote and reads its rung off
   * the measured reading after the fold (ADR-0129 decisions 4 and 5), and a
   * press writes on the quote whatever this says (ADR-0132). A press whose fold
   * still lands over the tier-3 share starts no tier 3; its row says the
   * measured reading decides that next.
   */
  const escalation: 't3-line' | null = postFoldTokens === null
    ? null
    : foldReachesLine(postFoldTokens, softLine)
      ? (t3SoftLine !== null && postFoldTokens >= t3SoftLine ? 't3-line' : null)
      : null;
  /*
   * ADR-0132: a press folds whatever the fold can fold, so the tier-2 line is
   * the automatic caller's reason to fold and no longer the press's. Both
   * callers write whenever the quote is good — the one write test they share.
   * The automatic ladder then reads its rung off the measured reading after the
   * fold (ADR-0129 decision 5); a press reads it there too.
   */
  const automatic = manual === undefined;
  const writeT2 = quote.ok;

  /**
   * ADR-0122: the item's own numbers, built once and carried out on every
   * exit a manual press can take. Null on the host point's own pass.
   */
  let report: ManualT2Report | null = manual === undefined ? null : {
    queued,
    postFoldTokens,
    savedTokens: quote.ok
      ? quote.shadowedTokenCount - quote.replacementTokenCount : 0,
    wholeChatTokens: quote.ok
      ? quote.chatCount.tokens : 0,
    wholeChatTokensSource: quote.ok ? quote.chatCount.source : 'chars-over-four',
    softLine,
    t3SoftLine,
    written: writeT2,
    reason: quote.ok ? '' : quote.reason,
    tier3: null,
  };
  journal(manual === undefined ? 'tier-hijack' : 'cremate-command', {
    sessionId, turn, step,
    source, reading, threshold: thresholdTokens, window: windowTokens,
    softLine,
    t3SoftLine,
    postFoldTokens,
    // ISSUE-1310: the whole chat behind the fold, counted when it was priced.
    ...(quote.ok ? { wholeChatTokens: quote.chatCount.tokens,
      wholeChatTokensSource: quote.chatCount.source } : {}),
    // ISSUE-1189: the host's own pre-pass answer the gate decided on, when the
    // step's tier-1 pass changed the surface the quote above prices.
    ...(gateReading === undefined ? {} : { gateReading }),
    ...(manual === undefined ? {} : { item: manual.label, queued }),
    // ISSUE-1301: the press journals the automatic decision word, because it
    // takes the automatic step: a fold that cannot be built or written is the
    // only miss that runs tier 3 here.
    decision: writeT2 ? 'write-t2' : 'run-t3',
    ...(escalation === null ? {} : { escalation }),
    // ADR-0132: a press's written fold that still lands over the tier-3 share
    // starts no tier 3; the reading measured after the fold decides it next.
    ...(!automatic && writeT2 && postFoldTokens !== null
      && t3SoftLine !== null && postFoldTokens >= t3SoftLine
      ? { nextDecision: 'measured-reading' } : {}),
    // ADR-0100: whether this hijack ran the forced tier-1 pass itself; the
    // `tier-hijack-t1` line beside it names the pass and its post reading.
    forcedT1: forced !== null,
    // ADR-0132: a press whose tier-1 pass alone sufficed folds anyway, and its
    // row names that the tier-2 line was crossed instead of hiding it.
    ...(tierOneSufficed ? { t1Sufficient: true } : {}),
    ...(quote.ok ? {} : { reason: quote.reason }),
    ...(reason === undefined ? {} : { fallbackReason: reason }),
  });
  /**
   * The chain's tier-3 step: one paid summary, finished like any splice. The
   * reading is the number the summary was bought on, with its scale, and the
   * two reports are the manual press's answers when it is the caller.
   */
  const runTierThree = async (
    t3Reading: number,
    t3Scale: 'host' | 'local',
    written: ManualT2Report | null,
    refused: ManualT2Report | null,
    refusedEstimate: ContentEstimate,
  ): Promise<HijackOutcome> => {
    entry.pruneTrigger.noteT3HijackAttempted();
    const applied = await applyT3Summary({
      session,
      entry,
      tiered,
      turn,
      step,
      llm,
      journal,
      ...(estimateMessage === undefined ? {} : { estimateMessage }),
      ...(flush === undefined ? {} : { flush }),
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    if (applied.applied) {
      const postEstimate = await finishHijackSplice(input, applied, 't3',
        t3Reading, t3Scale);
      // ISSUE-1447: one press reports one measurement. The card's depth is the
      // whole chat the summary left, counted on the fold card's population and
      // meter; its saving is the summary splice's own price. The report's
      // quote numbers describe a fold that was never written.
      const summary = written === null || applied.chatCount === null ? written
        : { ...written,
            wholeChatTokens: applied.chatCount.tokens,
            wholeChatTokensSource: applied.chatCount.source,
            savedTokens: applied.shadowedTokenCount - applied.replacementTokenCount };
      return { tier: 't3', spliced: true, estimate: postEstimate,
        ...(summary === null ? {} : { manual: summary }) };
    }
    if (target !== undefined) {
      writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
    }
    return { tier: 't3', spliced: false, estimate: refusedEstimate,
      ...(refused === null ? {} : { manual: refused }) };
  };

  if (!writeT2) {
    // The quote refused the fold. A manual press then runs tier 3 at once on
    // the pre-fold surface — the tier-1-pruned one when a pass ran, the
    // unpruned one when it failed (ADR-0122). The automatic chain has no such
    // rung: with no fold there is nothing to count that could buy the paid
    // summary, so the ladder leaves the host's own compaction to it (ADR-0129
    // decision 5).
    journal('t2-fold-skipped', {
      sessionId, turn, step, tier: 't2',
      reason: quote.reason,
      postFoldTokens, softLine,
      ...(t3SoftLine === null ? {} : { t3SoftLine }),
    });
    if (automatic) {
      if (target !== undefined) {
        writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
          storedTriggerOf(entry));
      }
      return { tier: 't2', spliced: false, estimate };
    }
  } else {
    const applied = await applyT2Fold({
      session,
      entry,
      tiered,
      turn,
      step,
      journal,
      ...(estimateMessage === undefined ? {} : { estimateMessage }),
      ...(flush === undefined ? {} : { flush }),
      ...(signal === undefined ? {} : { signal }),
      tierLine: t3SoftLine,
      countDecidesTier3: automatic,
      ...(probeHost === undefined ? {} : { probeHostCount: probeHost }),
    });
    if (applied.applied) {
      // `applyT2Fold` ran the same plan and quote this function just ran, so
      // the two prices are the same numbers.
      const postEstimate = await finishHijackSplice(input, applied, 't2',
        reading, readingScale);
      const foldCount = applied.foldCount;
      if (foldCount !== null && foldCount.tier3Decision === 'runs-in-hijack') {
        // ADR-0129 decision 5: the count bought the summary. Its reading is
        // the count itself, on the folded chat the summary now cuts.
        journal('tier-hijack', {
          sessionId, turn, step, tier: 't3', source: 'local',
          reading: foldCount.foldCount, softLine, t3SoftLine,
          foldCountBand: foldCount.foldCountBand,
          decision: 'run-t3',
          reason: 'fold-count-over-line',
        });
        return runTierThree(foldCount.foldCount ?? reading, 'local', null, null, postEstimate);
      }
      return { tier: 't2', spliced: true, estimate: postEstimate,
        ...(report === null ? {} : { manual: report }) };
    }
    // The write was refused or threw; the surface is untouched, so the fold is
    // abandoned exactly like a dry miss and tier 3 runs at once.
    if (report !== null) {
      report = { ...report, written: false, reason: 'write-refused' };
    }
  }

  // No fold stands under the summary: the quote refused it, the write was
  // refused, or the press runs it on the tier-1-pruned surface (ADR-0122).
  // The reading is the hijack's own, the number the summary is bought on.
  return runTierThree(reading, readingScale,
    report === null ? null : { ...report, tier3: 'written' as const },
    report === null ? null : { ...report, tier3: 'refused' as const },
    estimate);
}

/**
 * ADR-0129 decision 4: the tier-3 summary a written fold owes. The fold runs at
 * the host compaction point, and its count is taken there at once (decision 5):
 * over the line by more than the band buys the summary in that hijack; under it
 * by more than the band buys none; inside the band, and whenever no count could
 * be taken, the next boundary's bill decides. The bill confirms the count in
 * every case, so a count under the line that it contradicts leaves the summary
 * owed, and this function runs it at that boundary: one paid call, bought by a
 * reading the host billed, never by a priced projection.
 *
 * The owed fact is spent in the stored trigger state before the paid call
 * (ADR-0099 R-A), so a crash between this boundary and the summary's rows cannot
 * buy it twice. A summary that lands keeps the post-splice baseline ADR-0099
 * gives it; a refused one leaves the ladder consumed, with the host's own
 * compaction as the backstop.
 */
export interface RunTierThreeInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  /** The measured reading after the fold: the number that bought this call. */
  readonly reading: number;
  readonly readingScale: 'host' | 'local';
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly llm: DshLlmService | undefined;
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
  readonly syncPass: (entry: RacoonsSessionEntry, session: DshMountSession) => void;
  readonly measureRequest: (
    entry: RacoonsSessionEntry,
    snapshot: SessionSnapshot,
    prefix: RequestPrefix | null,
  ) => ContentEstimate;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Run the summary a fold still owes, if the latch names one. Answers the tier-3
 * outcome; a latch with nothing owed writes nothing and answers `tier: null`.
 */
export async function runQueuedTierThree(input: RunTierThreeInput): Promise<HijackOutcome> {
  const {
    session, entry, tiered, turn, step, reading, readingScale, estimate, prefix, llm, target,
    journal, syncPass, measureRequest, signal, timeoutMs,
  } = input;
  if (!entry.pruneTrigger.tierThreePending) {
    return { tier: null, spliced: false, estimate };
  }
  const sessionId = entry.sessionId;
  const softLine = entry.pruneTrigger.t2SoftLine;
  // ADR-0099 R-A: the owed summary is spent in the stored trigger state before
  // the paid call, so a restart after a crash here finds nothing owed and the
  // host compacts at its next predicted point.
  entry.pruneTrigger.noteT3HijackAttempted();
  if (target !== undefined) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
  }
  journal('tier-hijack', {
    sessionId, turn, step, tier: 't3', source: readingScale, reading,
    softLine,
    t3SoftLine: entry.pruneTrigger.t3SoftLine,
    decision: 'run-t3',
    reason: 'post-fold-line',
  });
  const applied = await applyT3Summary({
    session,
    entry,
    tiered,
    turn,
    step,
    llm,
    journal,
    ...(input.estimateMessage === undefined ? {} : { estimateMessage: input.estimateMessage }),
    ...(input.flush === undefined ? {} : { flush: input.flush }),
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (applied.applied) {
    const postEstimate = await finishHijackSplice(input, applied, 't3', reading, readingScale);
    return { tier: 't3', spliced: true, estimate: postEstimate };
  }
  if (target !== undefined) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
  }
  return { tier: 't3', spliced: false, estimate };
}
