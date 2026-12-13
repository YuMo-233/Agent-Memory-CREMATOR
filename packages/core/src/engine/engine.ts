import { Guard, type ValidationFence } from '../guard/guard.js';
import type { ValidationIssue, ValidationResult } from '../guard/types.js';
import type { Ledger, RecallOptions } from '../ledger/types.js';
import type { EpisodeId, RecallId } from '../types/identity.js';
import type { HarnessObservation, TelemetryEvent } from '../types/telemetry.js';
import type { SessionSnapshot } from '../types/transcript.js';
import type { RulePlan } from '../rules/types.js';
import { computeInvalidation, withoutStaleCoverage } from '../units/invalidation.js';
import type { Invalidation } from '../units/invalidation.js';
import { UnitTracker } from '../units/tracker.js';
import { applyApplication } from './application.js';
import { committedState } from './committed.js';
import { readEntries } from './journal.js';
import { detectEpisodes, planApplication } from './planning.js';
import { recoverPending } from './recovery.js';
import { salvageShare, TranscriptTelemetry } from './telemetry.js';
import type {
  ApplicationPort, EngineInput, EngineOptions, EngineResult, PassInvalidation, ReceiptConflict,
} from './types.js';

type EventPayload<T = TelemetryEvent> = T extends TelemetryEvent
  ? Omit<T, 'sessionId' | 'atMs'> : never;
const result = (status: EngineResult['status'], validation: ValidationResult | null = null,
  invalidation: PassInvalidation | null = null): EngineResult =>
  ({ status, validation, intentId: null, receipt: null, invalidation });

/**
 * ISSUE-605: the stability check reads the selected removal span's node
 * identities, not the session's revision. A transcript is append-only, so a
 * node appended after the span cannot falsify a removal already selected: every
 * removed source must still sit at its own index with its own id. Only when all
 * of them do is the plan prepared again against the live nodes; a span node
 * that moved, changed or vanished is not recoverable that way, and the port's
 * whole-session `stale-revision` refusal stays the answer. A plan with no
 * removal has no span to check, so it keeps the revision refusal it had.
 */
function removalSpanIntact(
  plans: readonly RulePlan[], prepared: SessionSnapshot, live: SessionSnapshot,
): boolean {
  const removed = plans.flatMap(plan => plan.removals.flatMap(removal =>
    removal.sources.map(source => source.source.nodeId)));
  if (removed.length === 0) return false;
  return removed.every(id => {
    const index = prepared.nodes.findIndex(node => node.id === id);
    return index >= 0 && live.nodes[index]?.id === id;
  });
}

/**
 * Optional cancellation for one `process` call. A signal or deadline releases
 * the queue even while a host call is still hung; the pass then answers
 * `recovery-pending`, because nothing it attempted can be proved safe.
 */
export interface ProcessControl {
  /** Aborts this pass as soon as the signal fires. */
  readonly signal?: AbortSignal;
  /** Aborts this pass after this many milliseconds. */
  readonly timeoutMs?: number;
}

/** What `process` accepts second: an options object, a signal, or a deadline. */
export type ProcessControlInput = ProcessControl | AbortSignal | number;

/**
 * A controlled pass's cancellation token, carried on its own fenced options
 * object (ISSUE-310) so the one seam that must refuse before it writes
 * anything can read it without threading the token through every planner. A
 * symbol, so no host-visible option key can collide with it (ISSUE-489).
 */
const PASS_FENCE = Symbol('cremator.passFence');
interface FencedOptions extends EngineOptions {
  readonly [PASS_FENCE]?: ValidationFence;
}

/**
 * The largest delay `setTimeout` takes. The platform stores the delay in a
 * signed 32-bit int and clamps a larger value to 1 ms, so an oversized deadline
 * would cancel the pass at once — the same platform fact the ask seam refuses
 * (ISSUE-425).
 */
const MAX_PASS_DEADLINE_MS = 2_147_483_647;

/**
 * Why one caller-supplied deadline is not a deadline, or null when it is one
 * (ISSUE-910). `0` is the product's off switch and is valid; a non-finite, a
 * negative and an out-of-range value are refused by name. Such a value would
 * become an immediate cancel (`setTimeout(NaN)` on the platform is a 1 ms
 * delay), and silently running without a deadline would hide the caller's
 * misconfiguration, so the pass does not run at all.
 */
function deadlineIssueOf(timeoutMs: number | undefined): string | null {
  if (timeoutMs === undefined || timeoutMs === 0) return null;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return 'the pass control deadline must be a positive finite number, or 0 to disable '
      + `the deadline; got ${String(timeoutMs)}`;
  }
  if (timeoutMs > MAX_PASS_DEADLINE_MS) {
    return 'the pass control deadline must not exceed the platform timer range '
      + `(${String(MAX_PASS_DEADLINE_MS)} ms); got ${String(timeoutMs)}`;
  }
  return null;
}

interface NormalizedControl {
  /** The caller's control with a 0 deadline removed; undefined when none was given. */
  readonly control: ProcessControl | undefined;
  /** The named refusal of an invalid deadline; the pass does not run. */
  readonly refusal: string | null;
}

const normalizeControl = (
  control: ProcessControlInput | undefined,
): NormalizedControl => {
  if (control === undefined) return { control: undefined, refusal: null };
  const shaped: ProcessControl = typeof control === 'number' ? { timeoutMs: control }
    : control instanceof AbortSignal ? { signal: control } : control;
  const refusal = deadlineIssueOf(shaped.timeoutMs);
  if (refusal !== null) return { control: undefined, refusal };
  // 0 means no deadline (ISSUE-910), so the timer is never built for it.
  if (shaped.timeoutMs !== 0) return { control: shaped, refusal: null };
  return {
    control: shaped.signal === undefined ? {} : { signal: shaped.signal },
    refusal: null,
  };
};

/** The row a caller reads when the event's own kind is outside the engine's vocabulary. */
const invalidEventIssue = (kind: unknown): ValidationIssue => ({
  code: 'invalid-event' as unknown as ValidationIssue['code'],
  ruleId: null, operationIndex: null, nodeId: null,
  detail: `the event kind ${String(kind)} is not one of at-rest, prune, forget`,
});

/** The pass-wide invalidation fact a result reports, or `null` when nothing was written. */
const passInvalidation = (invalidation: Invalidation): PassInvalidation | null =>
  invalidation.units.length === 0 && invalidation.staleMaps.length === 0 ? null : {
    unitIds: invalidation.units.map(row => row.unit.id),
    stalePathKeys: invalidation.staleMaps.map(row => row.pathKey),
  };

export class RacoonsEngine {
  private readonly telemetry: TranscriptTelemetry;
  private options: EngineOptions;
  private queue: Promise<void> = Promise.resolve();
  private readonly unchangedEvents = new Set<string>();
  /** One `receipt-conflict` per intent and host; `committedState` runs every pass (R4). */
  private readonly reportedConflicts = new Set<string>();
  /** The session's guard, created on first use; see `guardFor`. */
  private guard: Guard | null = null;

  private constructor(options: EngineOptions) {
    this.options = options;
    this.telemetry = new TranscriptTelemetry(options.onTelemetry);
  }

  static async open(options: EngineOptions): Promise<RacoonsEngine> {
    return new RacoonsEngine({ ...options, capabilities: structuredClone(options.capabilities),
      config: structuredClone(options.config), rules: [...options.rules] });
  }

  /**
   * Re-derive the per-session config after the mount's route changed mid-session
   * (ISSUE-469). The guard reads this config on every pass, so the mount's
   * refreshed values are the enforced ones. No cap, retry count or timeout is
   * introduced (ADR-0060; standing rule 7).
   */
  updateConfig(config: EngineOptions['config']): void {
    this.options = { ...this.options, config: structuredClone(config) };
  }

  process(input: EngineInput, control?: ProcessControlInput): Promise<EngineResult> {
    let owned: EngineInput;
    try {
      owned = structuredClone(input);
    } catch (error: unknown) {
      // A non-cloneable event is malformed before any pass starts. It is refused
      // without reaching the queue or the permanent-fault latch (ISSUE-268).
      this.emit({ kind: 'error', eventId: null, stage: 'recovery',
        message: error instanceof Error ? error.message : 'Malformed engine event' });
      return Promise.resolve(result('rejected'));
    }
    const normalized = normalizeControl(control);
    if (normalized.refusal !== null) {
      // The caller's own deadline is malformed; the event is not the defect and
      // no pass runs. The refusal is named, never turned into a timer (ISSUE-910).
      this.emit({ kind: 'error', eventId: owned.eventId, stage: 'apply',
        message: normalized.refusal });
      return Promise.resolve(result('rejected'));
    }
    const pending = this.queue.then(() => this.runControlled(owned, normalized.control));
    this.queue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  observe(observation: HarnessObservation): void {
    try {
      if (observation.kind === 'usage') {
        const reading = this.options.meter.reconcile(structuredClone(observation));
        if (this.telemetry.usage(reading)) this.emit({ kind: 'usage-reconciled', reading });
      } else if (this.telemetry.forcedLoss(observation)) {
        this.emit({ kind: 'forced-loss', observation: structuredClone(observation) });
      }
    } catch (error: unknown) {
      // A malformed observation is a host reading, never a pass: it is recorded
      // and swallowed so it cannot throw into the host (ISSUE-268).
      this.emit({ kind: 'error', eventId: null, stage: 'apply',
        message: error instanceof Error ? error.message : 'Observation could not be reconciled' });
    }
  }

  /**
   * Exact bytes for one recall id, through the ledger. `options.reader` is the
   * source lane a mount may supply (PRD §6.7; ISSUE-053): absent, a ledger miss
   * stays `not-found` exactly as before. It is a parameter of the call, never
   * engine state, so one engine serves a mount with a reader and one without.
   */
  async recall(id: RecallId, options?: RecallOptions) {
    const record = await this.options.ledger.recall(id, options);
    this.emit({ kind: 'recall', recallId: id,
      restoredBytes: record.parts.reduce((sum, part) => sum + part.bytes.length, 0) });
    return record;
  }

  private emit(event: EventPayload): void {
    try {
      this.telemetry.emit({ ...event, sessionId: this.options.sessionId,
        atMs: this.options.clock.nowMs() } as TelemetryEvent);
    } catch { /* Telemetry failures cannot alter engine outcomes. */ }
  }

  /**
   * Emits one `receipt-conflict` per contradiction (ISSUE-030 R4). State is
   * rebuilt on every pass, so an unreconciled conflict would otherwise repeat;
   * the dedup key is the intent and the host answer (design §7 risk 4).
   */
  private reportConflicts(conflicts: readonly ReceiptConflict[]): void {
    for (const conflict of conflicts) {
      const key = `${conflict.intentId}\u0000${conflict.host}\u0000${conflict.field ?? ''}`;
      if (this.reportedConflicts.has(key)) continue;
      this.reportedConflicts.add(key);
      this.emit({ kind: 'receipt-conflict', intentId: conflict.intentId, host: conflict.host,
        ...(conflict.field === undefined ? {} : { field: conflict.field }) });
    }
  }

  /**
   * Runs one queued pass and contains every fault. A pass that throws before its
   * prepare cannot leave anything to recover, so it no longer latches the engine
   * into permanent `recovery-pending`; the next pass runs normally (ISSUE-268).
   * A genuine pending intent is still found by `recoverPending`.
   */
  private async runControlled(
    input: EngineInput, control?: ProcessControl,
  ): Promise<EngineResult> {
    try {
      return await this.withControl(input, control);
    } catch (error: unknown) {
      this.emit({ kind: 'error', eventId: input.eventId, stage: 'recovery',
        message: error instanceof Error ? error.message : 'Engine could not establish safe state' });
      return result('recovery-pending');
    }
  }

  /**
   * One pass under an optional abort signal or deadline. The race is what
   * releases the queue: a host call that never settles cannot hold later
   * passes, and the cancelled pass answers `recovery-pending` because it cannot
   * prove whether its apply landed (ISSUE-268).
   */
  private async withControl(
    input: EngineInput, control?: ProcessControl,
  ): Promise<EngineResult> {
    const signal = control?.signal;
    const timeoutMs = control?.timeoutMs;
    // 0 is the product's off switch (ISSUE-910): no deadline exists even if a
    // caller hands one straight to this seam, so no timer is built.
    const deadlineMs = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : undefined;
    if (signal === undefined && deadlineMs === undefined) return this.run(input, this.options);
    if (signal?.aborted === true) return this.cancelled(input, 'the pass was aborted before it started');
    // The fence travels with this pass: cancellation releases the queue, and the
    // orphaned run's late host mutations and ledger appends are refused even
    // while a later pass applies (ISSUE-310).
    const fence = { cancelled: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<EngineResult>(resolve => {
      const cancel = (message: string): void => {
        fence.cancelled = true;
        resolve(this.cancelled(input, message));
      };
      if (deadlineMs !== undefined) {
        timer = setTimeout(() => { cancel(`the pass exceeded its ${String(deadlineMs)}ms deadline`); },
          deadlineMs);
      }
      if (signal !== undefined) {
        onAbort = () => { cancel('the pass was aborted'); };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([this.run(input, this.fencedOptions(fence)), stopped]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * A per-pass view of the options whose write seams refuse once the pass is
   * cancelled (ISSUE-310). Reads pass through untouched; `ledger.append`,
   * `ledger.prepare`, `port.apply` and `port.commit` check the fence first, so
   * an orphaned run cannot mutate the host array or append a ledger row after
   * cancellation releases the queue. An in-flight host call the engine already
   * started is the host's own write; the fence refuses every write the engine
   * would still make, and recovery reconciles whatever the host landed.
   */
  private fencedOptions(fence: { readonly cancelled: boolean }): EngineOptions {
    const o = this.options;
    const refuse = (): never => { throw new Error('the pass was cancelled'); };
    const ledger: Ledger = {
      prepare: application => { if (fence.cancelled) refuse(); return o.ledger.prepare(application); },
      append: event => { if (fence.cancelled) refuse(); return o.ledger.append(event); },
      events: sessionId => o.ledger.events(sessionId),
      recall: (id, options) => o.ledger.recall(id, options),
      close: () => o.ledger.close(),
      ...(o.ledger.export === undefined ? {} : { export: sessionId => o.ledger.export!(sessionId) }),
      ...(o.ledger.hydrate === undefined ? {} : { hydrate: archive => o.ledger.hydrate!(archive) }),
    };
    const port: ApplicationPort = {
      snapshot: () => o.port.snapshot(),
      apply: request => { if (fence.cancelled) refuse(); return o.port.apply(request); },
      lookupReceipt: intentId => o.port.lookupReceipt(intentId),
      ...(o.port.refusal === undefined ? {} : { refusal: () => o.port.refusal!() }),
      ...(o.port.commit === undefined ? {}
        : { commit: () => { if (fence.cancelled) refuse(); return o.port.commit!(); } }),
    };
    const fenced: FencedOptions = { ...o, ledger, port, [PASS_FENCE]: fence };
    return fenced;
  }

  private cancelled(input: EngineInput, message: string): EngineResult {
    this.emit({ kind: 'error', eventId: input.eventId, stage: 'apply', message });
    return result('recovery-pending');
  }

  /**
   * Appends one validation row this engine authored itself (one journal record
   * names the code). The row is the replay record too: a later pass finds it by
   * event id and never replays the event.
   */
  private async journalValidation(
    input: EngineInput, o: EngineOptions, snapshot: SessionSnapshot,
    ok: boolean, issues: readonly ValidationIssue[],
  ): Promise<void> {
    const event = { kind: 'validation' as const, sessionId: o.sessionId,
      eventKey: `engine-validation:${JSON.stringify([o.sessionId, input.eventId])}`,
      atMs: o.clock.nowMs(), eventId: input.eventId, ok, issues: [...issues],
      engineTurnOrdinal: snapshot.currentTurnOrdinal };
    await o.ledger.append(event);
    this.emit({ kind: 'validation', eventId: input.eventId, ok, issues: event.issues });
  }

  /**
   * A plan-stage throw is the event's defect, not the engine's. It appends one
   * coded refusal and leaves the engine ready for the next pass (ISSUE-268).
   */
  private async refuseMalformed(
    input: EngineInput, o: EngineOptions, snapshot: SessionSnapshot,
    error: unknown, invalidation: PassInvalidation | null,
  ): Promise<EngineResult> {
    const detail = error instanceof Error ? error.message : 'the event could not be planned';
    const issue: ValidationIssue = { code: 'invalid-plan', ruleId: null,
      operationIndex: null, nodeId: null,
      detail: `the ${String(input.kind)} event could not be planned: ${detail}` };
    await this.journalValidation(input, o, snapshot, false, [issue]);
    return { ...result('rejected', { ok: false, issues: [issue] }), invalidation };
  }

  private async run(input: EngineInput, o: EngineOptions): Promise<EngineResult> {
    // 1. Copy the live snapshot and reconcile before any new planning.
    let snapshot = structuredClone(await o.port.snapshot());
    if (snapshot.sessionId !== o.sessionId) throw new Error('Snapshot belongs to another session');
    const recovery = await recoverPending(o.ledger, o.port, o.sessionId);
    this.reportConflicts(recovery.conflicts);
    if (recovery.status === 'blocked') {
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'recovery-pending' });
      return { ...result('recovery-pending'), intentId: recovery.intentIds[0] ?? null };
    }
    if (recovery.status === 'reconciled') snapshot = structuredClone(await o.port.snapshot());
    if (snapshot.sessionId !== o.sessionId) throw new Error('Snapshot belongs to another session');
    const entries = await readEntries(o.ledger, o.sessionId);
    // 2. Rebuild episodes, then confirm committed seal state against host receipts.
    const episodes = detectEpisodes(o, snapshot);
    const committed = await committedState(entries, o.port);
    this.reportConflicts(committed.conflicts);
    if (committed.blocked) {
      // A receipt read that threw is the host failing, not refusing: no conflict
      // carries it, so name the intent and the skip before blocking (ISSUE-556).
      for (const failure of committed.unread) {
        this.emit({ kind: 'error', eventId: input.eventId, stage: 'recovery',
          message: `the applied record read failed for ${failure.intentId}: ${failure.message}` });
      }
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'recovery-pending' });
      return result('recovery-pending');
    }
    const prior = committed.events.get(input.eventId);
    if (committed.events.has(input.eventId)) {
      return { ...result(prior === null || prior === undefined ? 'unchanged' : 'applied'),
        intentId: prior?.intentId ?? null, receipt: prior ?? null };
    }
    if (this.unchangedEvents.has(input.eventId)) return result('unchanged');
    const priorValidation = entries.find(({ event }) => event.kind === 'validation'
      && event.eventId === input.eventId && !('engineCandidate' in event))?.event;
    if (priorValidation?.kind === 'validation') {
      // Validation persisted but no applied intent: never replay this event automatically.
      return priorValidation.ok ? result('unchanged') : result('rejected', {
        ok: false, issues: priorValidation.issues,
      });
    }
    if (input.kind !== 'at-rest' && input.kind !== 'prune' && input.kind !== 'forget') {
      // An unknown kind is the event's defect, not a rule pass: it journals one
      // coded row instead of falling through to skip / no-plan (ISSUE-268).
      const issue = invalidEventIssue((input as { readonly kind?: unknown }).kind);
      await this.journalValidation(input, o, snapshot, false, [issue]);
      return result('rejected', { ok: false, issues: [issue] });
    }
    if (input.kind === 'at-rest' && !o.capabilities.atRest) return result('unchanged');
    const nowMs = o.clock.nowMs();
    // The write invalidation this pass plans against (PRD §6.7; ISSUE-045 chunk
    // C6). It is derived once per pass from the snapshot's own bytes, and the
    // snapshot the planners and the guard see drops the per-path coverage views
    // a write made stale. Transcript nodes are untouched: the invalidation is a
    // fact about them, not a change to them, so revisions and bases still hold.
    const invalidation = this.invalidationFor(snapshot);
    const planning = withoutStaleCoverage(snapshot, invalidation);
    const fact = passInvalidation(invalidation);
    // A prune event carries a pass already asked and merged; it never runs the
    // rules.
    if (input.kind === 'prune') {
      return { ...await this.settlePrune(input, o, planning,
        committed.sealedEpisodeIds, nowMs), invalidation: fact };
    }
    // A forget event is the human's own request; it never runs the rules either
    // (ISSUE-045 chunk C1). A refused request still reaches the guard, so the
    // refusal is recorded.
    if (input.kind === 'forget') {
      return { ...await this.settleForget(input, o, planning,
        committed.sealedEpisodeIds, nowMs), invalidation: fact };
    }
    // 3–4. Fresh zone and isolated rules share one base revision.
    let plans: RulePlan[];
    try {
      plans = planApplication(o, input, planning, episodes, committed.sealedEpisodeIds, nowMs);
    } catch (error: unknown) {
      // A malformed event is refused by code; the engine keeps running.
      return this.refuseMalformed(input, o, snapshot, error, fact);
    }
    if (plans.length === 0) {
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'no-plan' });
      this.unchangedEvents.add(input.eventId);
      return { ...result('unchanged'), invalidation: fact };
    }
    // 5–9. Guard, apply.
    const outcome = await this.guardAndApply(input, o, planning, plans,
      committed.sealedEpisodeIds, nowMs);
    return { ...outcome, invalidation: fact };
  }

  /**
   * Every unit and per-path view a write invalidated in this snapshot (PRD
   * §6.7; ISSUE-045 chunk C6). The tracker's own bar decides which units exist;
   * a below-bar result has no unit, so nothing about it can be refused.
   */
  private invalidationFor(snapshot: SessionSnapshot): Invalidation {
    const units = new UnitTracker({ sessionId: this.options.sessionId,
      barBytes: this.options.config.protocol.barBytes }).units(snapshot);
    return computeInvalidation({ snapshot, units });
  }

  /**
   * Applies one prune pass (ISSUE-022 chunk 4; ADR-0009). The pass has already
   * asked the model and merged its answers; this branch never asks. The whole
   * document becomes one verdict plan, so `guardAndApply` runs ONCE: one
   * `applyApplication`, one `port.apply`, one checkpoint-revert — exactly one
   * epoch break however many units the pass removes (the single approved revert
   * is the break; ADR-0009 defines it that way, so no second record exists).
   *
   * `input.round` is the pass's own ordinal, carried by the caller. The engine
   * keeps no pass state across events, so nothing here can be resumed from; a
   * host that persists pass rounds must write them to its entry store and
   * replay them. That entry store is where `round` must plug in — this branch
   * only consumes it.
   */
  private async settlePrune(
    input: Extract<EngineInput, { kind: 'prune' }>, o: EngineOptions,
    snapshot: SessionSnapshot,
    sealedEpisodeIds: readonly EpisodeId[], nowMs: number,
  ): Promise<EngineResult> {
    if (o.config.protocol.enforcement === 'record-only') {
      // Explicit opt-out: the pass's record belongs to the pass; nothing applies.
      this.unchangedEvents.add(input.eventId);
      return result('unchanged');
    }
    if (o.capabilities.revertHistory !== true) {
      // The seam a checkpoint-revert needs is not declared: report, never apply.
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'unsupported-capability' });
      this.unchangedEvents.add(input.eventId);
      return result('unchanged');
    }
    let plans: RulePlan[];
    try {
      plans = planApplication(o, input, snapshot, [], sealedEpisodeIds, nowMs);
    } catch (error: unknown) {
      return this.refuseMalformed(input, o, snapshot, error, null);
    }
    if (plans.length === 0) {
      // Nothing left to remove (a replayed document over changed bytes).
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'no-plan' });
      this.unchangedEvents.add(input.eventId);
      return result('unchanged');
    }
    return this.guardAndApply(input, o, snapshot, plans, sealedEpisodeIds, nowMs);
  }

  /**
   * Applies one manual forget request (PRD §6.2; ISSUE-045 chunk C1). The
   * human's request is planned by `engine/forget.ts` and applied through the
   * same `guardAndApply` every other removal uses, so a forget is one
   * checkpoint-revert with one receipt — and any refusal removes nothing.
   *
   * A request that resolves to no unit still reaches the guard: its
   * `checks-forget` re-derives the resolution independently and records
   * `unresolved-request`. Planning nothing and skipping the guard would let a
   * bad request pass silently.
   *
   * `record-only` is the session's explicit opt-out of enforcement, so it takes
   * a forget exactly as it takes a prune pass: recorded, applied nothing.
   */
  private async settleForget(
    input: Extract<EngineInput, { kind: 'forget' }>, o: EngineOptions,
    snapshot: SessionSnapshot,
    sealedEpisodeIds: readonly EpisodeId[], nowMs: number,
  ): Promise<EngineResult> {
    if (o.config.protocol.enforcement === 'record-only') {
      // The session's explicit opt-out of enforcement takes a forget exactly as
      // it takes a prune pass: nothing applies, and no replay applies it.
      this.unchangedEvents.add(input.eventId);
      return result('unchanged');
    }
    let plans: RulePlan[];
    try {
      plans = planApplication(o, input, snapshot, [], sealedEpisodeIds, nowMs);
    } catch (error: unknown) {
      return this.refuseMalformed(input, o, snapshot, error, null);
    }
    return this.guardAndApply(input, o, snapshot, plans, sealedEpisodeIds, nowMs);
  }

  /**
   * The session's one guard, built lazily; the injected guard wins when a host
   * supplies one.
   */
  private guardFor(): Guard {
    const injected = this.options.guard;
    if (injected !== undefined) return injected;
    this.guard ??= new Guard({ ledger: this.options.ledger });
    return this.guard;
  }

  /**
   * The guard and apply block shared by rule events and the prune/forget
   * applications. It persists the validation event before deciding, applies
   * nothing on a rejection, and reports the approved revert when the host
   * accepted it.
   */
  private async guardAndApply(
    input: EngineInput, o: EngineOptions, snapshot: SessionSnapshot,
    plans: readonly RulePlan[],
    sealedEpisodeIds: readonly EpisodeId[], nowMs: number,
  ): Promise<EngineResult> {
    const guard = this.guardFor();
    // A cancelled pass's late run must not plan or apply anything: the fenced
    // ledger and port refuse every write, so reaching here cancelled is exactly
    // that orphaned run (ISSUE-489). Reads pass the fence, so the check below
    // is the first write-free exit.
    if ((o as FencedOptions)[PASS_FENCE]?.cancelled === true) {
      return this.cancelled(input, 'the pass was cancelled before validation');
    }
    // ISSUE-605: one preflight against the live session. When it moved since
    // the snapshot these plans were made from and every removal source is still
    // at its own index (appends only), the same plans are prepared again
    // against the live nodes — which re-prices the revert — and applied with
    // the live base revision. There is no second look: a change after this
    // point is refused by the port's existing `stale-revision` reason.
    const live = await o.port.snapshot();
    const target = live.revision !== snapshot.revision && removalSpanIntact(plans, snapshot, live)
      ? live : snapshot;
    const validation = await guard.validate({ input, snapshot: target,
      capabilities: o.capabilities, config: o.config, plans,
      sealedEpisodeIds, nowMs });
    const validationEvent = { kind: 'validation' as const, sessionId: o.sessionId,
      eventKey: `engine-validation:${JSON.stringify([o.sessionId, input.eventId])}`,
      atMs: nowMs, eventId: input.eventId, ok: validation.ok,
      issues: validation.ok ? [] : validation.issues,
      engineTurnOrdinal: target.currentTurnOrdinal };
    this.emit({ kind: 'validation', eventId: input.eventId, ok: validation.ok,
      issues: validationEvent.issues });
    // A transient storage refusal is not the event's verdict (ISSUE-313 is the
    // only source of the `ledger-io` code). Journaling it as an ok:false row
    // would make the replay check below answer `rejected` for the event forever
    // once storage recovered; skipping the row leaves the event retryable, and
    // the pass answers the same retryable result the prepare-throw path does
    // (ISSUE-488; ISSUE-309).
    if (!validation.ok && validation.issues.length > 0
      && validation.issues.every(issue => issue.code === 'ledger-io')) {
      return result('recovery-pending', validation);
    }
    if (!validation.ok) {
      await o.ledger.append(validationEvent);
      return result('rejected', validation);
    }
    if (validation.application.replacements.length + validation.application.appendRecords.length === 0) {
      await o.ledger.append(validationEvent);
      return result('unchanged', validation);
    }
    try {
      const applied = await applyApplication(o, this.telemetry, validation.application);
      // The ok row is journaled only after the apply settles: a prepare throw
      // leaves the event retryable, not short-circuited to `unchanged` forever
      // (ISSUE-309). A throw below skips this append, so the retry re-applies.
      await o.ledger.append(validationEvent);
      const revert = validation.application.revert;
      if (applied.status === 'applied' && revert !== undefined) {
        this.emit({ kind: 'revert-applied', cutIndex: revert.cutIndex,
          freedBytes: revert.cost.freedBytes, keptBytes: revert.cost.keptBytes,
          receiptBytes: revert.cost.receiptBytes, netFreedBytes: revert.cost.netFreedBytes,
          salvageShare: salvageShare(revert.cost.keptBytes, revert.cost.freedBytes),
          survivorCount: revert.survivors.length, survivors: revert.survivors });
      }
      return { ...applied, validation };
    } catch (error: unknown) {
      this.emit({ kind: 'error', eventId: input.eventId, stage: 'ledger',
        message: error instanceof Error ? error.message : 'Backup preparation failed' });
      return result('recovery-pending', validation);
    }
  }

}
