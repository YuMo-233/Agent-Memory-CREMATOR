import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  ApplicationPort, ApplyReceipt, ApplyRequest, ApplyResult, ArchiveRecord, Clock,
  ColdBoundary, IndexedRecall, IntentId, LedgerSourceReader, RecallId,
  ReceiptLookup, SessionSnapshot,
} from '@cremator/core';
import {
  CoverageMeter, FileSourceReader,
} from '@cremator/core';
import { toCoreTranscript, isDshToolResultItem } from './envelope.js';
import type { DshScopeItem, DshTranscriptItem } from './envelope.js';
import { stageApplication, stageRevert, checkRevertPlan } from './port-application.js';
import { applyValidatedRevert, partialKeepsFromArchives, revertPlanSha256,
  NO_PARTIAL_KEEPS } from './revert.js';
import type { DshPartialKeepSet, DshRevertSession } from './revert.js';

export type DshSessionState = Pick<SessionSnapshot, 'currentTurnOrdinal'
  | 'completedThroughTurnOrdinal' | 'currentStepOrdinal' | 'cache' | 'retentionEvidence'>;

export interface DshPortOptions {
  readonly sessionId: string;
  readonly clock: Clock;
  readonly transcript?: readonly DshTranscriptItem[];
  readonly scopeTranscript?: readonly DshScopeItem[];
  readonly revision?: string;
  readonly state?: Partial<DshSessionState>;
  readonly failApply?: 'not-applied' | 'unknown';
  readonly revert?: DshRevertSession;
  readonly publish?: (request: ApplyRequest, candidate: readonly DshTranscriptItem[]) => void;
  readonly onArchived?: (count: number) => void;
  readonly workspaceRoot?: string;
  readonly receipts?: readonly ApplyReceipt[];
  readonly persistReceipt?: (receipt: ApplyReceipt) => void;
}

function sourcePathInside(root: string, path: string): string | null {
  const absolute = resolve(root, path);
  const inside = relative(root, absolute);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return null;
  }
  return absolute;
}

export class DshApplicationPort implements ApplicationPort {
  private items: DshTranscriptItem[];
  private scopeItems: DshScopeItem[];
  private state: DshSessionState;
  private generation = 0;
  private readonly receipts = new Map<IntentId, ApplyReceipt>();
  private readonly durableReceipts = new Map<IntentId, ApplyReceipt>();
  private readonly persistReceipt: DshPortOptions['persistReceipt'];
  private readonly sessionId: string;
  private readonly clock: Clock;
  private readonly revisionPrefix: string;
  private readonly failApply: DshPortOptions['failApply'];
  private readonly publish: DshPortOptions['publish'];
  private readonly onArchived: DshPortOptions['onArchived'];
  private revert: DshRevertSession | undefined;
  private workspaceRoot: string | undefined;
  private readonly coverage = new CoverageMeter();
  private readonly uncertain = new Set<IntentId>();
  private lastRefusal: { readonly code: string; readonly detail: string } | null = null;
  private readonly sources = new Map<RecallId, IndexedRecall>();

  constructor(options: DshPortOptions) {
    this.sessionId = options.sessionId;
    this.clock = options.clock;
    this.revisionPrefix = options.revision ?? '0';
    this.failApply = options.failApply;
    this.publish = options.publish;
    this.onArchived = options.onArchived;
    this.persistReceipt = options.persistReceipt;
    for (const receipt of options.receipts ?? []) this.durableReceipts.set(receipt.intentId, receipt);
    this.revert = options.revert;
    this.workspaceRoot = options.workspaceRoot === undefined ? undefined
      : isAbsolute(options.workspaceRoot) ? options.workspaceRoot : undefined;
    this.items = structuredClone([...(options.transcript ?? [])]);
    this.scopeItems = structuredClone([...(options.scopeTranscript ?? [])]);
    this.state = structuredClone({ currentTurnOrdinal: 0, completedThroughTurnOrdinal: -1,
      currentStepOrdinal: 0, cache: { kind: 'unknown' }, retentionEvidence: [],
      ...options.state } satisfies DshSessionState);
  }

  private revision(): string { return `${this.revisionPrefix}:${this.generation}`; }

  updateHostSeams(revert: DshRevertSession | null, workspaceRoot: string | undefined): void {
    if (this.revert !== undefined && revert !== null) this.revert = revert;
    if (workspaceRoot !== undefined) {
      this.workspaceRoot = isAbsolute(workspaceRoot) ? workspaceRoot : this.workspaceRoot;
    }
  }

  transcript(): readonly DshTranscriptItem[] { return structuredClone(this.items); }

  scopeTranscript(): readonly DshScopeItem[] { return structuredClone(this.scopeItems); }

  setTranscript(items: readonly DshTranscriptItem[],
    scopeItems: readonly DshScopeItem[] = []): void {
    this.items = structuredClone([...items]);
    this.scopeItems = structuredClone([...scopeItems]);
    this.generation += 1;
  }

  updateState(state: Partial<DshSessionState>): void {
    this.state = structuredClone({ ...this.state, ...state });
    this.generation += 1;
  }

  setColdBoundary(boundary: ColdBoundary): void {
    this.updateState({ cache: { kind: 'cold', boundary } });
  }

  async snapshot(): Promise<SessionSnapshot> {
    const nodes = toCoreTranscript(this.items).map(envelope => envelope.node);
    for (const node of nodes) if (node.kind === 'tool-result') this.coverage.record(node);
    const scopeNodes = this.scopeItems.length === 0
      ? [] : toCoreTranscript(this.scopeItems).map(envelope => envelope.node);
    return structuredClone({ ...this.state, sessionId: this.sessionId, revision: this.revision(),
      nodes, ...(scopeNodes.length === 0 ? {} : { scopeNodes }),
      pathCoverage: this.coverage.bytesByPath() });
  }

  recallReader(): LedgerSourceReader | null {
    if (this.workspaceRoot === undefined || this.sources.size === 0) return null;
    return new FileSourceReader([...this.sources.values()]);
  }

  private indexSources(archives: readonly ArchiveRecord[]): void {
    const root = this.workspaceRoot;
    if (root === undefined) return;
    for (const archive of archives) {
      const paths: string[] = [];
      for (const part of archive.recall.manifest.parts) {
        const item = this.items.find(value => value.id === part.source.nodeId);
        const named = item !== undefined && isDshToolResultItem(item)
          ? item.target?.key ?? null : null;
        const path = named === null ? null : sourcePathInside(root, named);
        if (path === null) { paths.length = 0; break; }
        paths.push(path);
      }
      if (paths.length === 0) continue;
      this.sources.set(archive.recall.id, { recallId: archive.recall.id,
        manifest: archive.recall.manifest, paths });
    }
  }

  async apply(request: ApplyRequest): Promise<ApplyResult> {
    this.lastRefusal = null;
    const prior = this.receipts.get(request.intent.intentId);
    if (prior !== undefined) {
      return prior.applicationSha256 === request.intent.applicationSha256
        && prior.applicationSha256 === request.application.applicationSha256
        && prior.sessionId === request.intent.sessionId
        && prior.sessionId === request.application.sessionId
        && prior.baseRevision === request.intent.baseRevision
        && prior.baseRevision === request.application.baseRevision
        && request.intent.eventId === request.application.eventId
        ? { status: 'applied', receipt: prior }
        : { status: 'not-applied', reason: 'host-error' };
    }
    if (this.uncertain.has(request.intent.intentId)) return { status: 'unknown' };
    const { application, intent } = request;
    if (application.baseRevision !== this.revision() || intent.baseRevision !== this.revision()) {
      return { status: 'not-applied', reason: 'stale-revision' };
    }
    if (intent.sessionId !== this.sessionId || application.sessionId !== this.sessionId
      || intent.eventId !== application.eventId
      || intent.applicationSha256 !== application.applicationSha256) {
      return { status: 'not-applied', reason: 'host-error' };
    }
    if (application.mode === 'revert') {
      if (this.failApply === 'not-applied') return { status: 'not-applied', reason: 'host-error' };
      if (this.failApply === 'unknown') return { status: 'unknown' };
      return this.applyRevert(request);
    }
    if (application.mode !== 'append') {
      return { status: 'not-applied', reason: 'unsupported' };
    }
    if (this.failApply === 'not-applied') return { status: 'not-applied', reason: 'host-error' };
    if (this.failApply === 'unknown') return { status: 'unknown' };
    try {
      const candidate = stageApplication(request, this.items,
        { ...this.state, sessionId: this.sessionId });
      const appliedAtMs = this.clock.nowMs();
      if (application.baseRevision !== this.revision()) {
        return { status: 'not-applied', reason: 'stale-revision' };
      }
      const receipt: ApplyReceipt = Object.freeze({ intentId: intent.intentId,
        sessionId: this.sessionId, baseRevision: intent.baseRevision,
        resultRevision: `${this.revisionPrefix}:${this.generation + 1}`,
        applicationSha256: intent.applicationSha256, appliedAtMs });
      if (this.publish !== undefined) {
        try { this.publish(request, structuredClone(candidate)); }
        catch {
          this.uncertain.add(intent.intentId);
          return { status: 'unknown' };
        }
      }
      this.indexSources(application.archives);
      this.items = candidate;
      this.generation += 1;
      this.commitReceipt(receipt);
      return { status: 'applied', receipt };
    } catch {
      return { status: 'not-applied', reason: 'host-error' };
    }
  }

  private commitReceipt(receipt: ApplyReceipt): void {
    this.receipts.set(receipt.intentId, receipt);
    try { this.persistReceipt?.(receipt); } catch {  }
  }

  async lookupReceipt(intentId: IntentId): Promise<ReceiptLookup> {
    const receipt = this.receipts.get(intentId) ?? this.durableReceipts.get(intentId);
    return receipt !== undefined ? { status: 'applied', receipt } : { status: 'unknown' };
  }

  refusal(): { readonly code: string; readonly detail: string } | null {
    return this.lastRefusal;
  }

  settleDurableReceipt(intentId: IntentId): void {
    this.durableReceipts.delete(intentId);
  }

  private applyRevert(request: ApplyRequest): ApplyResult {
    const { application, intent } = request;
    const revert = application.revert;
    if (revert === undefined) return { status: 'not-applied', reason: 'host-error' };
    const session = this.revert;
    if (session === undefined) return { status: 'not-applied', reason: 'unsupported' };
    let candidate: readonly DshTranscriptItem[];
    let partialKeeps: DshPartialKeepSet = NO_PARTIAL_KEEPS;
    try {
      if (revertPlanSha256(revert) !== revert.planSha256) {
        return { status: 'not-applied', reason: 'host-error' };
      }
      const surface = session.surface();
      if (surface.length !== this.items.length
        || surface.some((node, index) => node.id !== this.items[index]?.id)) {
        return { status: 'not-applied', reason: 'stale-revision' };
      }
      if (checkRevertPlan(revert, application.appendRecords, this.items) !== null) {
        return { status: 'not-applied', reason: 'host-error' };
      }
      partialKeeps = partialKeepsFromArchives(application.archives);
      if (partialKeeps.status === 'invalid') return { status: 'not-applied', reason: 'host-error' };
      candidate = stageRevert(revert, application.appendRecords, this.items,
        { ...this.state, sessionId: this.sessionId });
    } catch {
      return { status: 'not-applied', reason: 'host-error' };
    }
    const outcome = applyValidatedRevert(session, revert, application.appendRecords, partialKeeps);
    if (outcome.status === 'refused') {
      this.lastRefusal = Object.freeze({ code: outcome.code, detail: outcome.detail });
      return { status: 'not-applied', reason: 'unsupported' };
    }
    if (outcome.status === 'unknown') {
      this.uncertain.add(intent.intentId);
      return { status: 'unknown' };
    }
    const receipt: ApplyReceipt = Object.freeze({ intentId: intent.intentId,
      sessionId: this.sessionId, baseRevision: intent.baseRevision,
      resultRevision: `${this.revisionPrefix}:${this.generation + 1}`,
      applicationSha256: intent.applicationSha256, appliedAtMs: this.clock.nowMs() });
    this.indexSources(application.archives);
    this.items = [...candidate];
    this.generation += 1;
    this.commitReceipt(receipt);
    if (application.archives.length > 0) this.onArchived?.(application.archives.length);
    return { status: 'applied', receipt };
  }
}

export function createDshPort(options: DshPortOptions): DshApplicationPort {
  return new DshApplicationPort(options);
}
