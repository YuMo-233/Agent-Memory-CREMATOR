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

export interface ProcessControl {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type ProcessControlInput = ProcessControl | AbortSignal | number;

const PASS_FENCE = Symbol('cremator.passFence');
interface FencedOptions extends EngineOptions {
  readonly [PASS_FENCE]?: ValidationFence;
}

const MAX_PASS_DEADLINE_MS = 2_147_483_647;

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
  readonly control: ProcessControl | undefined;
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
  if (shaped.timeoutMs !== 0) return { control: shaped, refusal: null };
  return {
    control: shaped.signal === undefined ? {} : { signal: shaped.signal },
    refusal: null,
  };
};

const invalidEventIssue = (kind: unknown): ValidationIssue => ({
  code: 'invalid-event' as unknown as ValidationIssue['code'],
  ruleId: null, operationIndex: null, nodeId: null,
  detail: `the event kind ${String(kind)} is not one of at-rest, prune, forget`,
});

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
  private readonly reportedConflicts = new Set<string>();
  private guard: Guard | null = null;

  private constructor(options: EngineOptions) {
    this.options = options;
    this.telemetry = new TranscriptTelemetry(options.onTelemetry);
  }

  static async open(options: EngineOptions): Promise<RacoonsEngine> {
    return new RacoonsEngine({ ...options, capabilities: structuredClone(options.capabilities),
      config: structuredClone(options.config), rules: [...options.rules] });
  }

  updateConfig(config: EngineOptions['config']): void {
    this.options = { ...this.options, config: structuredClone(config) };
  }

  process(input: EngineInput, control?: ProcessControlInput): Promise<EngineResult> {
    let owned: EngineInput;
    try {
      owned = structuredClone(input);
    } catch (error: unknown) {
      this.emit({ kind: 'error', eventId: null, stage: 'recovery',
        message: error instanceof Error ? error.message : 'Malformed engine event' });
      return Promise.resolve(result('rejected'));
    }
    const normalized = normalizeControl(control);
    if (normalized.refusal !== null) {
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
      this.emit({ kind: 'error', eventId: null, stage: 'apply',
        message: error instanceof Error ? error.message : 'Observation could not be reconciled' });
    }
  }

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
    } catch {  }
  }

  private reportConflicts(conflicts: readonly ReceiptConflict[]): void {
    for (const conflict of conflicts) {
      const key = `${conflict.intentId}\u0000${conflict.host}\u0000${conflict.field ?? ''}`;
      if (this.reportedConflicts.has(key)) continue;
      this.reportedConflicts.add(key);
      this.emit({ kind: 'receipt-conflict', intentId: conflict.intentId, host: conflict.host,
        ...(conflict.field === undefined ? {} : { field: conflict.field }) });
    }
  }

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

  private async withControl(
    input: EngineInput, control?: ProcessControl,
  ): Promise<EngineResult> {
    const signal = control?.signal;
    const timeoutMs = control?.timeoutMs;
    const deadlineMs = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : undefined;
    if (signal === undefined && deadlineMs === undefined) return this.run(input, this.options);
    if (signal?.aborted === true) return this.cancelled(input, 'the pass was aborted before it started');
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
    const episodes = detectEpisodes(o, snapshot);
    const committed = await committedState(entries, o.port);
    this.reportConflicts(committed.conflicts);
    if (committed.blocked) {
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
      return priorValidation.ok ? result('unchanged') : result('rejected', {
        ok: false, issues: priorValidation.issues,
      });
    }
    if (input.kind !== 'at-rest' && input.kind !== 'prune' && input.kind !== 'forget') {
      const issue = invalidEventIssue((input as { readonly kind?: unknown }).kind);
      await this.journalValidation(input, o, snapshot, false, [issue]);
      return result('rejected', { ok: false, issues: [issue] });
    }
    if (input.kind === 'at-rest' && !o.capabilities.atRest) return result('unchanged');
    const nowMs = o.clock.nowMs();
    const invalidation = this.invalidationFor(snapshot);
    const planning = withoutStaleCoverage(snapshot, invalidation);
    const fact = passInvalidation(invalidation);
    if (input.kind === 'prune') {
      return { ...await this.settlePrune(input, o, planning,
        committed.sealedEpisodeIds, nowMs), invalidation: fact };
    }
    if (input.kind === 'forget') {
      return { ...await this.settleForget(input, o, planning,
        committed.sealedEpisodeIds, nowMs), invalidation: fact };
    }
    let plans: RulePlan[];
    try {
      plans = planApplication(o, input, planning, episodes, committed.sealedEpisodeIds, nowMs);
    } catch (error: unknown) {
      return this.refuseMalformed(input, o, snapshot, error, fact);
    }
    if (plans.length === 0) {
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'no-plan' });
      this.unchangedEvents.add(input.eventId);
      return { ...result('unchanged'), invalidation: fact };
    }
    const outcome = await this.guardAndApply(input, o, planning, plans,
      committed.sealedEpisodeIds, nowMs);
    return { ...outcome, invalidation: fact };
  }

  private invalidationFor(snapshot: SessionSnapshot): Invalidation {
    const units = new UnitTracker({ sessionId: this.options.sessionId,
      barBytes: this.options.config.protocol.barBytes }).units(snapshot);
    return computeInvalidation({ snapshot, units });
  }

  private async settlePrune(
    input: Extract<EngineInput, { kind: 'prune' }>, o: EngineOptions,
    snapshot: SessionSnapshot,
    sealedEpisodeIds: readonly EpisodeId[], nowMs: number,
  ): Promise<EngineResult> {
    if (o.config.protocol.enforcement === 'record-only') {
      this.unchangedEvents.add(input.eventId);
      return result('unchanged');
    }
    if (o.capabilities.revertHistory !== true) {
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
      this.emit({ kind: 'skip', eventId: input.eventId, ruleId: null, reason: 'no-plan' });
      this.unchangedEvents.add(input.eventId);
      return result('unchanged');
    }
    return this.guardAndApply(input, o, snapshot, plans, sealedEpisodeIds, nowMs);
  }

  private async settleForget(
    input: Extract<EngineInput, { kind: 'forget' }>, o: EngineOptions,
    snapshot: SessionSnapshot,
    sealedEpisodeIds: readonly EpisodeId[], nowMs: number,
  ): Promise<EngineResult> {
    if (o.config.protocol.enforcement === 'record-only') {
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

  private guardFor(): Guard {
    const injected = this.options.guard;
    if (injected !== undefined) return injected;
    this.guard ??= new Guard({ ledger: this.options.ledger });
    return this.guard;
  }

  private async guardAndApply(
    input: EngineInput, o: EngineOptions, snapshot: SessionSnapshot,
    plans: readonly RulePlan[],
    sealedEpisodeIds: readonly EpisodeId[], nowMs: number,
  ): Promise<EngineResult> {
    const guard = this.guardFor();
    if ((o as FencedOptions)[PASS_FENCE]?.cancelled === true) {
      return this.cancelled(input, 'the pass was cancelled before validation');
    }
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
