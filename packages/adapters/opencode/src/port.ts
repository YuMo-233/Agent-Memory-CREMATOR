
import type {
  ApplicationPort, ApplyReceipt, ApplyRequest, ApplyResult, ArchiveRecord, CapabilityFlags, Clock,
  IndexedRecall, IntentId, Ledger, LedgerEvent, LedgerSourceReader, RecallId,
  ReceiptLookup, SessionSnapshot,
} from '@cremator/core';
import { CoverageMeter, FileSourceReader } from '@cremator/core';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { OpencodeAppliedPlan, OpencodeAppliedPlanIndex } from './apply.js';
import { opencodePartialKeeps, opencodeReceiptRecallIdOfRecord } from './apply.js';
import { createOpencodeCapabilities } from './capabilities.js';
import type { OpencodeToolClassifier } from './classifier.js';
import type { OpencodeMessage } from './host.js';
import { deriveOpencodeSnapshot } from './snapshot.js';
import type { OpencodeSnapshot } from './snapshot.js';

export interface OpencodePortSnapshotOptions {
  readonly classifier?: OpencodeToolClassifier;
  readonly completedThroughTurnOrdinal?: number;
}

export interface OpencodeStagedArray {
  readonly status: 'staged';
  readonly messages: readonly OpencodeMessage[];
  readonly receiptTexts?: ReadonlyMap<string, string>;
  readonly restores?: readonly string[];
}

export interface OpencodeStagingRefusal {
  readonly status: 'refused';
  readonly reason: 'stale-revision' | 'unsupported' | 'host-error';
  readonly detail: string;
  readonly code?: string;
  readonly cleanup?: readonly OpencodeMessage[];
}

export type OpencodeStaging = OpencodeStagedArray | OpencodeStagingRefusal;

export type OpencodeCommitKind = 'applied' | 'cleanup';

export interface OpencodeApplyRefusal {
  readonly reason: OpencodeStagingRefusal['reason'];
  readonly code: string;
  readonly detail: string;
}

export type OpencodeRevertDeriver = (
  request: ApplyRequest, messages: readonly OpencodeMessage[],
  index: OpencodeAppliedPlanIndex,
) => OpencodeStaging;

export interface OpencodePortOptions extends OpencodePortSnapshotOptions {
  readonly sessionId: string;
  readonly clock: Clock;
  readonly messages?: readonly OpencodeMessage[];
  readonly capabilities?: CapabilityFlags;
  readonly deriveRevert?: OpencodeRevertDeriver;
  readonly appliedPlans?: readonly OpencodeAppliedPlan[];
  readonly receipts?: readonly ApplyReceipt[];
  readonly persistReceipt?: (receipt: ApplyReceipt) => void;
  readonly workspaceRoot?: string;
}

interface StagedCommit {
  readonly intentId: IntentId;
  readonly messages: readonly OpencodeMessage[];
  readonly baseLength: number;
  readonly receipt: ApplyReceipt | null;
  readonly plan: OpencodeAppliedPlan | null;
}

function sameMessages(
  left: readonly OpencodeMessage[], right: readonly OpencodeMessage[],
): boolean {
  return left.length === right.length && left.every((message, index) => message === right[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sourcePathInside(root: string, path: string): string | null {
  const absolute = resolve(root, path);
  const inside = relative(root, absolute);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return null;
  }
  return absolute;
}

interface BankedSource {
  readonly nodeId: string;
  readonly recallId: string;
}

export interface OpencodeSeededAppliedPlan extends OpencodeAppliedPlan {
  readonly applicationSha256: string;
}

function seededApplicationShaOf(plan: OpencodeAppliedPlan): string | null {
  const value = (plan as { readonly applicationSha256?: unknown }).applicationSha256;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function bankedSourcesOf(event: LedgerEvent): readonly BankedSource[] | null {
  if (event.kind !== 'prepared') return null;
  const engine = (event as { readonly engine?: unknown }).engine;
  if (!isRecord(engine)) return null;
  const sources = engine['sources'];
  if (!Array.isArray(sources)) return null;
  const pairs: BankedSource[] = [];
  for (const item of sources) {
    if (!isRecord(item)) continue;
    const recallId = item['recallId'];
    const source = item['source'];
    if (typeof recallId !== 'string' || recallId.length === 0 || !isRecord(source)) continue;
    const nodeId = source['nodeId'];
    if (typeof nodeId !== 'string' || nodeId.length === 0) continue;
    pairs.push({ nodeId, recallId });
  }
  return pairs;
}

export async function opencodeAppliedPlansFromLedger(
  ledger: Ledger, sessionId: string,
): Promise<readonly OpencodeSeededAppliedPlan[]> {
  const prepared = new Map<string, readonly BankedSource[]>();
  const plans: OpencodeSeededAppliedPlan[] = [];
  const partialOfRecall = new Map<string, boolean>();
  const isPartial = async (nodeId: string, recallId: string): Promise<boolean> => {
    const cached = partialOfRecall.get(recallId);
    if (cached !== undefined) return cached;
    let partial = true;
    try {
      const record = await ledger.recall(recallId as Parameters<Ledger['recall']>[0]);
      const part = record.manifest.parts.find(candidate => candidate.source.nodeId === nodeId);
      if (part !== undefined) {
        const removed = part.removedRanges
          .reduce((sum, range) => sum + (range.range.endByteExclusive - range.range.startByte), 0);
        partial = removed < part.source.byteLength;
      }
    } catch {  }
    partialOfRecall.set(recallId, partial);
    return partial;
  };
  for await (const { event } of ledger.events(sessionId)) {
    if (event.kind === 'prepared') {
      const sources = bankedSourcesOf(event);
      if (sources !== null) prepared.set(event.intentId, sources);
      continue;
    }
    if (event.kind !== 'applied') continue;
    const sources = prepared.get(event.receipt.intentId);
    if (sources === undefined || sources.length === 0) continue;
    const forgotten: string[] = [];
    const recalls: string[] = [];
    const partial: string[] = [];
    const seen = new Set<string>();
    for (const pair of sources) {
      const firstForNode = !seen.has(pair.nodeId);
      if (firstForNode) {
        seen.add(pair.nodeId);
        forgotten.push(pair.nodeId);
        recalls.push(pair.recallId);
      }
      if (await isPartial(pair.nodeId, pair.recallId) && !partial.includes(pair.nodeId)) {
        partial.push(pair.nodeId);
      }
    }
    if (forgotten.length === 0) continue;
    plans.push(Object.freeze({
      intentId: event.receipt.intentId,
      planSha256: '',
      applicationSha256: event.receipt.applicationSha256,
      cutIndex: 0,
      survivors: Object.freeze([]),
      receipts: Object.freeze([]),
      recalls: Object.freeze(recalls),
      forgotten: Object.freeze(forgotten),
      ...(partial.length === 0 ? {} : { partial: Object.freeze(partial) }),
    }));
  }
  return plans;
}

export class OpencodeApplicationPort implements ApplicationPort {
  private readonly sessionId: string;
  private readonly clock: Clock;
  private readonly capabilities: CapabilityFlags;
  private readonly deriveRevert: OpencodeRevertDeriver | undefined;
  private snapshotOptions: OpencodePortSnapshotOptions;
  private messages: OpencodeMessage[];
  private readonly receipts = new Map<IntentId, ApplyReceipt>();
  private readonly durableReceipts = new Map<IntentId, ApplyReceipt>();
  private readonly persistReceipt: OpencodePortOptions['persistReceipt'];
  private readonly coverage = new CoverageMeter();
  private workspaceRoot: string | undefined;
  private readonly sources = new Map<RecallId, IndexedRecall>();
  private readonly committedIntents = new Set<IntentId>();
  private readonly applied = new Map<IntentId, OpencodeAppliedPlan>();
  private readonly seededApplications = new Map<IntentId, string>();
  private staged: StagedCommit | null = null;
  private lastRefusal: OpencodeApplyRefusal | null = null;
  private lastCommit: OpencodeCommitKind | null = null;

  constructor(options: OpencodePortOptions) {
    if (typeof options.sessionId !== 'string' || options.sessionId.trim().length === 0) {
      throw new TypeError('cremator: the OpenCode port requires a non-empty session id');
    }
    const capabilities = options.capabilities ?? createOpencodeCapabilities();
    if (options.deriveRevert !== undefined && capabilities.revertHistory !== true) {
      throw new TypeError('cremator: a revert derivation needs `revertHistory: true`; '
        + 'without the flag it would apply behind a declared refusal');
    }
    if (options.deriveRevert === undefined && capabilities.revertHistory === true) {
      throw new TypeError('cremator: `revertHistory: true` needs the derivation that honours it; '
        + 'declare the flag only where `src/apply.ts` is wired');
    }
    this.sessionId = options.sessionId;
    this.clock = options.clock;
    this.capabilities = Object.freeze({ ...capabilities });
    this.deriveRevert = options.deriveRevert;
    this.snapshotOptions = {
      ...(options.classifier === undefined ? {} : { classifier: options.classifier }),
      ...(options.completedThroughTurnOrdinal === undefined
        ? {} : { completedThroughTurnOrdinal: options.completedThroughTurnOrdinal }),
    };
    this.messages = (options.messages ?? []) as OpencodeMessage[];
    this.workspaceRoot = options.workspaceRoot !== undefined && isAbsolute(options.workspaceRoot)
      ? options.workspaceRoot : undefined;
    for (const plan of options.appliedPlans ?? []) {
      this.applied.set(plan.intentId, plan);
      const applicationSha256 = seededApplicationShaOf(plan);
      if (applicationSha256 !== null) this.seededApplications.set(plan.intentId, applicationSha256);
    }
    for (const receipt of options.receipts ?? []) {
      this.durableReceipts.set(receipt.intentId, receipt);
    }
    this.persistReceipt = options.persistReceipt;
    this.derive(this.messages);
  }

  private derive(messages: readonly OpencodeMessage[]): OpencodeSnapshot {
    const derived = deriveOpencodeSnapshot(
      messages, { sessionId: this.sessionId, ...this.snapshotOptions });
    for (const node of derived.snapshot.nodes) {
      if (node.kind === 'tool-result') this.coverage.record(node);
    }
    return { ...derived,
      snapshot: { ...derived.snapshot, pathCoverage: this.coverage.bytesByPath() } };
  }

  recallReader(): LedgerSourceReader | null {
    if (this.workspaceRoot === undefined || this.sources.size === 0) return null;
    return new FileSourceReader([...this.sources.values()]);
  }

  private indexSources(archives: readonly ArchiveRecord[]): void {
    const root = this.workspaceRoot;
    if (root === undefined) return;
    const paths = new Map<string, string | null>();
    for (const node of this.derive(this.messages).snapshot.nodes) {
      if (node.kind !== 'tool-result') continue;
      const named = node.evidence.paths;
      const key = named.length === 1 ? named[0]?.pathKey ?? null : null;
      paths.set(node.id, key === null ? null : sourcePathInside(root, key));
    }
    for (const archive of archives) {
      const located: string[] = [];
      for (const part of archive.recall.manifest.parts) {
        const path = paths.get(part.source.nodeId) ?? null;
        if (path === null) { located.length = 0; break; }
        located.push(path);
      }
      if (located.length === 0) continue;
      this.sources.set(archive.recall.id, { recallId: archive.recall.id,
        manifest: archive.recall.manifest, paths: located });
    }
  }

  observe(
    messages: readonly OpencodeMessage[], options: OpencodePortSnapshotOptions = {},
  ): SessionSnapshot {
    if (!Array.isArray(messages)) {
      throw new TypeError('cremator: the context hook hands the port the host message array');
    }
    if (options.classifier !== undefined || options.completedThroughTurnOrdinal !== undefined) {
      this.snapshotOptions = { ...this.snapshotOptions, ...options };
    }
    const replaced = this.messages !== messages;
    this.messages = messages as OpencodeMessage[];
    this.lastRefusal = null;
    if (replaced && this.staged !== null) {
      if (this.staged.receipt !== null) {
        this.lastRefusal = Object.freeze({
          reason: 'host-error', code: 'stage-dropped',
          detail: `intent ${this.staged.intentId} was staged, then its array was replaced `
            + 'before a commit',
        });
      }
      this.staged = null;
    }
    return this.live();
  }

  clearCompletedTurnFact(): void {
    this.snapshotOptions = {
      ...(this.snapshotOptions.classifier === undefined
        ? {} : { classifier: this.snapshotOptions.classifier }),
    };
  }

  private live(): SessionSnapshot {
    return structuredClone(this.derive(this.messages).snapshot);
  }

  async snapshot(): Promise<SessionSnapshot> {
    return this.live();
  }

  async apply(request: ApplyRequest): Promise<ApplyResult> {
    const { application, intent } = request;
    this.lastRefusal = null;
    const prior = this.receipts.get(intent.intentId);
    if (prior !== undefined) {
      const sameIntent = prior.applicationSha256 === application.applicationSha256
        && prior.applicationSha256 === intent.applicationSha256
        && prior.sessionId === application.sessionId
        && prior.sessionId === intent.sessionId
        && prior.baseRevision === intent.baseRevision
        && prior.baseRevision === application.baseRevision
        && intent.eventId === application.eventId;
      if (!sameIntent) {
        return this.refuse('host-error', 'receipt-mismatch',
          `intent ${intent.intentId} already staged a different receipt`);
      }
      const stillStaged = this.staged !== null && this.staged.intentId === intent.intentId;
      return this.committedIntents.has(intent.intentId) || stillStaged
        ? { status: 'applied', receipt: prior }
        : this.refuse('host-error', 'stage-dropped',
          `intent ${intent.intentId} was staged, then its array was replaced before a commit`);
    }
    if (intent.sessionId !== this.sessionId || application.sessionId !== this.sessionId
      || intent.eventId !== application.eventId
      || intent.applicationSha256 !== application.applicationSha256
      || intent.baseRevision !== application.baseRevision) {
      return this.refuse('host-error', 'intent-mismatch',
        'the request intent and its application name different work');
    }
    const live = this.derive(this.messages).snapshot.revision;
    if (application.baseRevision !== live || intent.baseRevision !== live) {
      return this.refuse('stale-revision', 'stale-revision',
        'the host array is not the one the plan was approved against');
    }
    if (this.staged !== null && this.staged.intentId !== intent.intentId) {
      return this.refuse('host-error', 'second-staged-plan',
        'another intent is already staged for this array');
    }
    if (application.mode !== 'revert') {
      return this.refuse('unsupported', 'unsupported-mode',
        `the ${application.mode} mode is not a seam this port carries`);
    }
    if (this.capabilities.revertHistory !== true || this.deriveRevert === undefined) {
      return this.refuse('unsupported', 'unsupported-capability',
        'the revert pair (`revertHistory: true` + derivation) is not declared');
    }
    const seededApplication = this.seededApplications.get(intent.intentId);
    if (seededApplication !== undefined) {
      if (seededApplication !== application.applicationSha256) {
        return this.refuse('host-error', 'intent-conflict',
          `intent ${intent.intentId} already applied a different plan`);
      }
      const prior = this.applied.get(intent.intentId);
      const planSha256 = request.application.revert?.planSha256 ?? '';
      if (prior !== undefined && prior.planSha256 !== planSha256) {
        this.applied.set(intent.intentId, Object.freeze({ ...prior, planSha256 }));
      }
      this.seededApplications.delete(intent.intentId);
    }
    let staging: OpencodeStaging;
    let resultRevision: string;
    try {
      staging = this.deriveRevert(request, this.messages, this.applied);
      if (staging.status === 'refused') {
        if (staging.cleanup !== undefined) {
          this.staged = {
            intentId: intent.intentId, messages: staging.cleanup,
            baseLength: this.messages.length, receipt: null, plan: null,
          };
        }
        return this.refuse(staging.reason, staging.code ?? staging.reason, staging.detail);
      }
      resultRevision = this.derive(staging.messages).snapshot.revision;
    } catch (error) {
      return this.refuse('host-error', 'derivation-error',
        'the derivation threw before it could stage anything: '
        + (error instanceof Error ? error.message : String(error)));
    }
    const receipt: ApplyReceipt = Object.freeze({
      intentId: intent.intentId,
      sessionId: this.sessionId,
      baseRevision: intent.baseRevision,
      resultRevision,
      applicationSha256: intent.applicationSha256,
      appliedAtMs: this.clock.nowMs(),
    });
    this.receipts.set(intent.intentId, receipt);
    const plan = this.appliedPlanOf(
      intent.intentId, request, staging.receiptTexts, staging.restores);
    this.indexSources(request.application.archives);
    this.staged = {
      intentId: intent.intentId, messages: staging.messages,
      baseLength: this.messages.length, receipt, plan,
    };
    return { status: 'applied', receipt };
  }

  private refuse(
    reason: OpencodeStagingRefusal['reason'], code: string, detail: string,
  ): ApplyResult {
    this.lastRefusal = Object.freeze({ reason, code, detail });
    return { status: 'not-applied', reason };
  }

  refusal(): OpencodeApplyRefusal | null {
    return this.lastRefusal;
  }

  private appliedPlanOf(
    intentId: string, request: ApplyRequest, rendered?: ReadonlyMap<string, string>,
    restores?: readonly string[],
  ): OpencodeAppliedPlan {
    const revert = request.application.revert;
    const records = new Map(
      request.application.appendRecords.map(record => [record.recordId, record] as const));
    const recalls: string[] = [];
    for (const append of revert?.appends ?? []) {
      const record = records.get(append.noteId);
      const recallId = record === undefined ? null : opencodeReceiptRecallIdOfRecord(record);
      if (recallId !== null) recalls.push(recallId);
    }
    const keeps = opencodePartialKeeps(request.application.archives);
    const partial = keeps.status === 'derived' ? [...keeps.keeps.keys()] : [];
    return Object.freeze({
      intentId,
      planSha256: revert?.planSha256 ?? '',
      cutIndex: revert?.cutIndex ?? 0,
      survivors: [...(revert?.survivors ?? [])],
      receipts: [...(revert?.appends.map(append => append.noteId) ?? [])],
      recalls: Object.freeze(recalls),
      forgotten: [...(revert?.perNode.map(entry => entry.nodeId) ?? [])],
      ...(partial.length === 0 ? {} : { partial: Object.freeze(partial) }),
      ...(restores === undefined ? {} : { restores: [...restores] }),
      ...(rendered === undefined ? {} : { receiptTexts: new Map(rendered) }),
    });
  }

  commit(): boolean {
    const staged = this.staged;
    this.lastCommit = null;
    if (staged === null) return false;
    if (sameMessages(this.messages, staged.messages)) {
      this.staged = null;
      return false;
    }
    try {
      this.messages.splice(0, staged.baseLength, ...staged.messages);
    } catch (error) {
      this.lastRefusal = Object.freeze({
        reason: 'host-error', code: 'commit-failed',
        detail: `the commit splice threw before intent ${staged.intentId} reached the host `
          + `array: ${error instanceof Error ? error.message : String(error)}`,
      });
      throw error;
    }
    this.staged = null;
    this.lastCommit = staged.receipt === null ? 'cleanup' : 'applied';
    if (staged.receipt !== null) {
      this.committedIntents.add(staged.intentId);
      if (staged.plan !== null) this.applied.set(staged.intentId, staged.plan);
      try { this.persistReceipt?.(staged.receipt); } catch {  }
    }
    return true;
  }

  lastCommitKind(): OpencodeCommitKind | null {
    return this.lastCommit;
  }

  appliedPlanIndex(): OpencodeAppliedPlanIndex {
    return this.applied;
  }

  async lookupReceipt(intentId: IntentId): Promise<ReceiptLookup> {
    const receipt = this.receipts.get(intentId);
    if (receipt !== undefined && this.committedIntents.has(intentId)) {
      return { status: 'applied', receipt };
    }
    const durable = this.durableReceipts.get(intentId);
    if (durable !== undefined) return { status: 'applied', receipt: durable };
    return { status: 'unknown' };
  }
}

export function createOpencodePort(options: OpencodePortOptions): OpencodeApplicationPort {
  return new OpencodeApplicationPort(options);
}
