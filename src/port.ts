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
  /**
   * The scope items the snapshot carries beside the surface nodes (ADR-0079):
   * tool-call arguments, resendable assistant reasoning and checkpoint cards.
   * Absent means the
   * snapshot has no `scopeNodes` key at all, which is exactly the shipped shape.
   */
  readonly scopeTranscript?: readonly DshScopeItem[];
  readonly revision?: string;
  readonly state?: Partial<DshSessionState>;
  readonly failApply?: 'not-applied' | 'unknown';
  /**
   * The host's shadow-replace seam (design-protocol §4). Supplying it is what
   * makes `revertHistory` true; absent, revert mode keeps answering
   * `not-applied`/`unsupported`, because no code path could honour it. The
   * plugin derives it from the live session (`mount-revert.ts`), never from a
   * config flag.
   */
  readonly revert?: DshRevertSession;
  /** Synchronous host publication, after validation and before the receipt is committed. */
  readonly publish?: (request: ApplyRequest, candidate: readonly DshTranscriptItem[]) => void;
  /**
   * Called after a host write lands an application that banked archives
   * (ISSUE-904), with how many were archived. Never called for an application
   * that archived nothing. The dsh mount no longer reads it: no tool is
   * withheld on a stored copy (ADR-0084 decision 5, owner ruling 2026-12-07).
   */
  readonly onArchived?: (count: number) => void;
  /**
   * The host workspace root a recall's source lane may read inside (ISSUE-053;
   * PRD §6.7). Absent, or not absolute, means this mount cannot name the
   * boundary: it supplies no reader and a ledger miss stays `not-found`.
   */
  readonly workspaceRoot?: string;
  /**
   * Applied receipts a previous process minted for this session (ISSUE-417).
   * The in-process map dies with the process; these rows come back from the
   * mount's durable state so `lookupReceipt` can resolve a prepared ledger row
   * the previous process landed instead of answering `unknown` forever.
   */
  readonly receipts?: readonly ApplyReceipt[];
  /**
   * Called once per receipt the port mints, at the host write and before the
   * engine's own `applied` ledger row (ISSUE-417). A process death between the
   * two therefore leaves a durable receipt the remount can answer from.
   * Fail-open: a throwing callback never changes the apply's outcome.
   */
  readonly persistReceipt?: (receipt: ApplyReceipt) => void;
}

/**
 * The absolute form of one source path, or `null` when it leaves `root`. The
 * workspace root is the boundary the recall source lane may read inside
 * (ISSUE-053; PRD §6.7): a path that escapes it is not this mount's file, so it
 * is a miss, never a read.
 */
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
  /**
   * The scope items the snapshot publishes beside `items` (ADR-0079). They
   * never enter `items`: that list is the surface-aligned one the guard turns
   * into a revert cut, and one non-surface node there desyncs every revert.
   */
  private scopeItems: DshScopeItem[];
  private state: DshSessionState;
  private generation = 0;
  private readonly receipts = new Map<IntentId, ApplyReceipt>();
  /**
   * The receipts a previous process minted, read back from the mount's durable
   * state (ISSUE-417). Kept apart from `this.receipts`: a replayed intent after
   * a restart names a different base revision, so it must not be answered from
   * the live replay map. `lookupReceipt` is the only reader.
   */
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
  /**
   * Per-path byte coverage over every tool-result node this port holds (PRD
   * §6.6, gap G3; ISSUE-053). One meter per session, recorded on every
   * `snapshot()`, so a host sees the rows the engine plans against; recording
   * the same node twice is a no-op, so a re-snapshot cannot inflate a row.
   */
  private readonly coverage = new CoverageMeter();
  private readonly uncertain = new Set<IntentId>();
  /**
   * The refusal the last `apply` answered, when the revert seam named one
   * (ISSUE-1427). `applyValidatedRevert` already speaks in codes and
   * sentences (`price-unavailable` and its reason); the `ApplyResult` arm has
   * only the core's three `reason` words, so this keeps the finer answer for
   * the ledger's `abandoned` row (ISSUE-638) and the mount's `prune-apply`
   * row. Cleared on every `apply`, so a stale refusal never outlives its call.
   */
  private lastRefusal: { readonly code: string; readonly detail: string } | null = null;
  /**
   * The manifests of the archives this port applied, with the file each part
   * came from (ISSUE-053). A ledger miss may answer from those files while
   * they still hold the archived bytes; nothing here caches bytes.
   */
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

  /**
   * ISSUE-432: the entry-opening host is not the session's host forever. The
   * mount rebinds these when a boundary sees a different host, so a later
   * mount's revert seam and recall-source boundary are not the old object's.
   * A mount that opened with no seam stays seam-less: capability truth is
   * decided once at mount (ISSUE-010), so a null seam never turns one on here.
   * A host that names no workspace root leaves the existing boundary in place
   * rather than widening the read allowance.
   */
  updateHostSeams(revert: DshRevertSession | null, workspaceRoot: string | undefined): void {
    if (this.revert !== undefined && revert !== null) this.revert = revert;
    if (workspaceRoot !== undefined) {
      this.workspaceRoot = isAbsolute(workspaceRoot) ? workspaceRoot : this.workspaceRoot;
    }
  }

  transcript(): readonly DshTranscriptItem[] { return structuredClone(this.items); }

  /**
   * The scope items the snapshot publishes beside `items` (ADR-0079), in the
   * same order. They carry the label metadata the surface list cannot — an
   * arguments item's tool name and target, captured from its `tool/call` row —
   * so the prune pass names a row `write <target> arguments` instead of the
   * bare marker. Never part of `items` or of any node's identity.
   */
  scopeTranscript(): readonly DshScopeItem[] { return structuredClone(this.scopeItems); }

  /**
   * Every authoritative host update advances revision, even an ordinal/cache-only
   * update.
   */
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
    // Every tool result the transcript holds is metered HERE, where the snapshot
    // is built, so the rows name exactly the nodes the engine plans against
    // (PRD §6.6, gap G3; ISSUE-053). Recording is idempotent per node id, so a
    // step's repeated snapshots cannot inflate a row, and a write's own
    // invalidation drops the rows it made stale (units/invalidation.ts).
    for (const node of nodes) if (node.kind === 'tool-result') this.coverage.record(node);
    // ADR-0079: the scope list is published beside the surface list. The key is
    // absent when nothing was harvested, so a host that declares no scope nodes
    // sees the shipped snapshot shape.
    const scopeNodes = this.scopeItems.length === 0
      ? [] : toCoreTranscript(this.scopeItems).map(envelope => envelope.node);
    return structuredClone({ ...this.state, sessionId: this.sessionId, revision: this.revision(),
      nodes, ...(scopeNodes.length === 0 ? {} : { scopeNodes }),
      pathCoverage: this.coverage.bytesByPath() });
  }

  /**
   * The source index a ledger miss may answer from, or `null` when this mount
   * cannot name the boundary (ISSUE-053; PRD §6.7). A mount opened with no
   * workspace root supplies no reader, so a miss stays `not-found`; a mount
   * that has applied no archive yet has no path to name, and answers the same.
   * Rebuilt per call and caching no bytes, so a file edited after the archive
   * was minted is refused by the reader's own hash check, never substituted.
   */
  recallReader(): LedgerSourceReader | null {
    if (this.workspaceRoot === undefined || this.sources.size === 0) return null;
    return new FileSourceReader([...this.sources.values()]);
  }

  /**
   * Remember where each part of every archive just applied came from, so a
   * later ledger miss can re-read it (ISSUE-053). The path is the transcript's
   * own target for the archived node, resolved inside the workspace root; a
   * part whose path is unknown or outside the root drops the whole record,
   * because a source lane may name only files this mount could have read.
   */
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
    // No await between observing live state and committing the complete candidate.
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
      // The archives are banked before this call, and their parts' paths come
      // from the transcript the append is about to replace, so the index is
      // built while the archived nodes are still addressable (ISSUE-948).
      this.indexSources(application.archives);
      this.items = candidate;
      this.generation += 1;
      this.commitReceipt(receipt);
      return { status: 'applied', receipt };
    } catch {
      return { status: 'not-applied', reason: 'host-error' };
    }
  }

  /**
   * File one applied receipt in memory and, when the mount supplied a durable
   * sink, persist it at the host write (ISSUE-417). The persist is contained:
   * a storage failure is the mount's own journal line and never changes the
   * apply's outcome.
   */
  private commitReceipt(receipt: ApplyReceipt): void {
    this.receipts.set(receipt.intentId, receipt);
    try { this.persistReceipt?.(receipt); } catch { /* the mount journals its own failure */ }
  }

  async lookupReceipt(intentId: IntentId): Promise<ReceiptLookup> {
    // Absence from this process's map is not a refusal: only a positive host
    // record can answer not-applied (ADR-0015, ISSUE-030 R1). A receipt the
    // previous process minted is a host record, so the durable set answers it
    // for a remount's recovery instead of leaving the prepared row blocked
    // forever (ISSUE-417).
    const receipt = this.receipts.get(intentId) ?? this.durableReceipts.get(intentId);
    return receipt !== undefined ? { status: 'applied', receipt } : { status: 'unknown' };
  }

  /**
   * The refusal the last `apply` answered, or `null` when it applied, was
   * unknown, or refused without a named code. Additive: the engine reads it
   * for the ledger's `abandoned` row (ISSUE-638), and the mount's apply leg
   * reads it for the `prune-apply` row (ISSUE-1427). The `reason` word the
   * `ApplyResult` carries is unchanged; this is the finer answer beside it.
   */
  refusal(): { readonly code: string; readonly detail: string } | null {
    return this.lastRefusal;
  }

  /**
   * Drop one durable receipt once the ledger's `applied` row supersedes it
   * (ISSUE-436). The live map keeps this process's answer; the durable map only
   * exists to resolve a prepared row after a remount, and that row is finished.
   */
  settleDurableReceipt(intentId: IntentId): void {
    this.durableReceipts.delete(intentId);
  }

  /**
   * Applies one approved checkpoint-revert as exactly one host append
   * (design-protocol §4). Ordering: the engine's ledger `prepare` has already
   * written the archives and the receipt records before this method runs, so
   * the receipt precedes the host mutation and a crash between them leaves an
   * inert orphan, never a lost restoration source (ADR-0004).
   *
   * Refusals, all before the single append: an undeclared seam, a mismatched
   * plan digest, a transcript that no longer matches the host surface, a
   * receipt the application does not ship, and every §4 shape precondition
   * (`revert.ts`). A thrown append returns `unknown` and leaves the host log
   * unshortened; it is never reported as `not-applied` and never retried here.
   */
  private applyRevert(request: ApplyRequest): ApplyResult {
    const { application, intent } = request;
    const revert = application.revert;
    if (revert === undefined) return { status: 'not-applied', reason: 'host-error' };
    const session = this.revert;
    if (session === undefined) return { status: 'not-applied', reason: 'unsupported' };
    let candidate: readonly DshTranscriptItem[];
    let partialKeeps: DshPartialKeepSet = NO_PARTIAL_KEEPS;
    try {
      // ADR-0004: the host applies exactly what the ledger prepared. Recompute
      // the plan digest before anything moves, so a substituted cut, anchor or
      // cost refuses rather than silently rewriting a different prefix.
      if (revertPlanSha256(revert) !== revert.planSha256) {
        return { status: 'not-applied', reason: 'host-error' };
      }
      const surface = session.surface();
      if (surface.length !== this.items.length
        || surface.some((node, index) => node.id !== this.items[index]?.id)) {
        // The approved cut indexes the snapshot; a host surface that disagrees
        // with it would apply the plan to a different node.
        return { status: 'not-applied', reason: 'stale-revision' };
      }
      // The host's own re-derivation of the approved plan's claims: cost
      // identity, anchors, receipt integrity and count.
      if (checkRevertPlan(revert, application.appendRecords, this.items) !== null) {
        return { status: 'not-applied', reason: 'host-error' };
      }
      // ISSUE-017: a `keeplines` verdict's kept bytes reach the host only
      // through the archives the ledger prepared. Derive them here, from the
      // same archives, with the same core complement the guard re-derived, so
      // the rebuild carries what recall can restore; a malformed archive
      // refuses before the append instead of keeping a guessed remainder.
      partialKeeps = partialKeepsFromArchives(application.archives);
      if (partialKeeps.status === 'invalid') return { status: 'not-applied', reason: 'host-error' };
      candidate = stageRevert(revert, application.appendRecords, this.items,
        { ...this.state, sessionId: this.sessionId });
    } catch {
      // Nothing has been appended yet: a definite refusal is safe here.
      return { status: 'not-applied', reason: 'host-error' };
    }
    const outcome = applyValidatedRevert(session, revert, application.appendRecords, partialKeeps);
    if (outcome.status === 'refused') {
      // ISSUE-1427: keep the refusal's own code and sentence. The status and
      // reason word stay exactly as they were; only the finer answer is kept.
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
    // The archives are banked before this call (ADR-0004), and their parts'
    // paths come from the transcript the revert is about to replace, so the
    // index is built while the forgotten nodes are still addressable (ISSUE-053).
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
