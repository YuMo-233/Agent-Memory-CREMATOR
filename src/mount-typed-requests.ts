/**
 * The typed `/cremate` request one mount captured and the registered command's
 * pass coordination (ISSUE-947, ISSUE-1127, ISSUE-1142/1159/1161/1166,
 * ISSUE-535, ISSUE-545).
 *
 * The record identity a mount captured is per-mount state; the capture
 * registry of every live mount and the owed clears are process-wide, so both
 * stay at module scope exactly as they were. The command requests and their
 * waiters belong to one mount, so the factory owns them and the mount hands in
 * its request sets and target derivation.
 */
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { CrematePassResult, CremateWait } from './cremate-command.js';
import type { MountJournal } from './journal-kinds.js';
import { readTypedPruneRequest, writeTypedPruneRequest } from './mount-state.js';
import type { DurableTypedRequest } from './mount-state.js';
import { normalizeMountRoot, resolveSessionStorage } from './storage.js';
import type { ResolvedRacoonsStorage } from './storage.js';

/**
 * The identity one live mount holds for a typed request it captured
 * (ISSUE-1127). ISSUE-1161: `dir` is the normalized session directory the
 * record was read from or written to, so a capture is found by the record it
 * is (directory, token, owner) and not only by the map key the mount served.
 */
export interface CapturedTypedRequest {
  readonly token?: string;
  readonly owner?: string;
  readonly dir: string;
}

/**
 * A served record whose durable clear was refused, owed to this process
 * (ISSUE-1159). ISSUE-1162: the debt is marked here rather than by a kept
 * capture, so the 1142 branch — a record no capture holds — is retried too.
 * ISSUE-1163: the key is the record's identity (directory, owner, token), not
 * a capture map key, so a queued request that never landed cannot shadow it.
 */
export interface OwedTypedClear {
  readonly sessionId: string;
  readonly target: ResolvedRacoonsStorage;
  readonly token?: string;
  readonly owner?: string;
  /**
   * ISSUE-1166: the debt was owed by a true ending whose read was refused, so
   * no record identity was read. The retry re-runs the ending's decision on
   * whatever record reads then instead of comparing token and owner.
   */
  readonly recordUnknown?: true;
}

/**
 * The captured typed requests of every live mount in this process. A record is
 * one session-directory fact more than one mount can own (ADR-0075), while
 * `sessions` and the capture map are per-mount state; a true ending on an id
 * this mount never opened can therefore tell a live peer's record from a
 * previous process's copy only through its writer's capture. ISSUE-1158: the
 * entry keeps the plan the mount was created with, and the peer identity is the
 * session directory that plan names for the ending id — where the record
 * actually lives, never the plan's own spelling. A mount adds its map here at
 * creation and removes it at `close`.
 */
interface LiveMountTypedCaptures {
  readonly plan: ResolvedRacoonsStorage;
  readonly captures: Map<string, CapturedTypedRequest>;
}
const liveMountTypedCaptures = new Set<LiveMountTypedCaptures>();

/**
 * Records this process served whose durable clear a refused write left on
 * disk (ISSUE-1159), by record identity so no capture-map key can hide one
 * (ISSUE-1162/1163). Independent of `capturedTypedRequests`: a release or a
 * close retries every entry the id owes. ISSUE-1165: the debt belongs to the
 * process, not the mount that owed it — a mount opened after a refused read at
 * the close still sees the payable clear and performs it at the replay
 * (ISSUE-1164) instead of replaying the record into a paid pass.
 */
export const owedTypedClears = new Map<string, OwedTypedClear>();


/**
 * The derivation `deriveTarget` answers: a durable plan, or the typed refusal
 * an id that cannot name a directory gets.
 */
export type DerivedStorageTarget =
  | { readonly target: ResolvedRacoonsStorage }
  | { readonly refusal: {
    readonly code: string; readonly path: string | null; readonly message: string;
    readonly storagePath: string;
  } };

/**
 * The registered `/cremate` command's pass requests, by session and marker
 * message id (ISSUE-535). A command handler runs outside a turn, so it cannot
 * run the pass itself: the pass appends `tool/result` surface replacements,
 * and the host's session format accepts those only inside an open turn. Each
 * request therefore names the marker message whose `agent/pre-step` runs it,
 * and owns the one-shot wait the command card awaits. It stays module scope
 * because the mount's request seam names the type.
 */
export interface PruneWaitEntry {
  done: boolean;
  settle(result: CrematePassResult): void;
}
export interface CremateRequest {
  readonly sessionId: string;
  readonly messageId: string;
  readonly commandId: string | undefined;
  /** The host turn that claimed the marker; null until the claim. */
  turn: number | null;
  readonly waiters: PruneWaitEntry[];
}

/** Everything this slice reads from its mount, passed explicitly. */
export interface TypedRequestDeps {
  readonly storage: ResolvedRacoonsStorage;
  readonly journal: MountJournal;
  readonly pruneRequests: Set<string>;
  readonly passRunning: Set<string>;
  readonly deriveTarget: (sessionId: string) => DerivedStorageTarget;
  readonly targetOf: (sessionId: string) => ResolvedRacoonsStorage | undefined;
}

/** The request seams the mount calls, and the per-mount maps it shares. */
export interface TypedRequests {
  readonly capturedTypedRequests: Map<string, CapturedTypedRequest>;
  readonly cremateRequests: Map<string, Map<string, CremateRequest>>;
  requestPrune(sessionId: string, seq: number | undefined): void;
  beginCremate(sessionId: string, messageId: string,
    commandId: string | undefined): CremateWait | null;
  claimCremate(sessionId: string, messageId: string, turn: number): void;
  cancelCremate(sessionId: string, messageId: string, message: string,
    code?: 'cancelled' | 'failed' | 'busy'): void;
  abandonCremateWaits(sessionId: string, message: string): void;
  takeCremate(sessionId: string, messageId: string): CremateRequest | undefined;
  settleCremate(request: CremateRequest | undefined, result: CrematePassResult): void;
  cremateRequestOf(sessionId: string, messageId: string): CremateRequest | undefined;
  failCremateTurn(sessionId: string, turn: number): void;
  /** Drop this mount's entry from the process-wide capture registry at close. */
  releaseLiveCaptures(): void;
  /** The durable target the typed-request fact is written to, when it is durable. */
  durableTargetOf(sessionId: string): ResolvedRacoonsStorage | null;
  /** Read the record and tell a refused document read from a confirmed absence. */
  readTypedPruneRequestTellingRefusal(target: ResolvedRacoonsStorage,
    journal: MountJournal, sessionId: string): { current: DurableTypedRequest | null;
      refused: boolean };
  isCapturedTypedRequest(sessionId: string, current: DurableTypedRequest): boolean;
  /** The record identity the owed-clear map is keyed by (ISSUE-1159/1161). */
  typedClearKey(dir: string, current: DurableTypedRequest): string;
  oweTypedClear(sessionId: string, target: ResolvedRacoonsStorage,
    current: DurableTypedRequest): void;
  oweUnreadTypedClear(sessionId: string, target: ResolvedRacoonsStorage): void;
  endingCondemnsRecord(sessionId: string, dir: string,
    current: DurableTypedRequest): boolean;
  retryOwedTypedClears(sessionId: string): void;
}

export function createTypedRequests(deps: TypedRequestDeps): TypedRequests {
  const { journal, pruneRequests, passRunning, deriveTarget, storage } = deps;
  /**
   * The typed `/cremate` request this mount captured: the record its own
   * observation wrote (ISSUE-947), or the durable record a restart replayed at
   * open. The pass-start consume and a true ending clear only that record
   * (ISSUE-1127), so a peer mount's request is left for its own mount to
   * consume, the same identity check the fork clear makes on the copy it
   * captured (ISSUE-1037/1074).
   */
  const capturedTypedRequests = new Map<string, CapturedTypedRequest>();
  // ISSUE-1154: a true ending on an id this mount never opened asks the live
  // mounts in this process too, because the record's writer may be one of them
  // rather than a dead process. ISSUE-1155: the identity is normalized, so two
  // spellings of one directory match. ISSUE-1158: it is the session directory
  // the record lives in, not the plan that names it, so a rootless durable plan
  // and a rooted mount over the same session directory are peers.
  // ISSUE-1157: the guard is durability, the same `databasePath !== ':memory:'`
  // test `durableTargetOf` uses, not root presence; a rootless durable plan
  // writes and holds records too. Memory mounts have no durable record to own.
  const liveCaptures: LiveMountTypedCaptures = {
    plan: storage, captures: capturedTypedRequests };
  if (storage.databasePath !== ':memory:') liveMountTypedCaptures.add(liveCaptures);
  /**
   * The durable target this session's state lives in, or null when it is in
   * memory or the id was refused. Used by the typed-request fact (ISSUE-947),
   * which may be written before the entry opens.
   */
  function durableTargetOf(sessionId: string): ResolvedRacoonsStorage | null {
    const known = deps.targetOf(sessionId);
    if (known !== undefined) return known.databasePath === ':memory:' ? null : known;
    const derived = deriveTarget(sessionId);
    return 'target' in derived && derived.target.databasePath !== ':memory:'
      ? derived.target : null;
  }

  /**
   * Whether the durable record is the request this mount captured. A record
   * another mount wrote carries a different token and is left for its own
   * mount to consume (ISSUE-1127); a tokenless legacy record compares equal to
   * a tokenless capture, the pre-1037 rule.
   */
  function isCapturedTypedRequest(sessionId: string, current: DurableTypedRequest): boolean {
    const captured = capturedTypedRequests.get(sessionId);
    return captured !== undefined
      && current.token === captured.token && current.owner === captured.owner;
  }

  /**
   * The session directory a mount's plan names for one id, normalized to the
   * one directory it is (ISSUE-498/1155). ISSUE-1158: the typed record lives in
   * that directory (`dirname(databasePath)`, `sessionDirOf`), not at the plan's
   * own spelling, so a rootless durable plan and a rooted mount over one
   * session directory compare equal. Null in memory or for an id that names no
   * directory.
   */
  function peerSessionDir(plan: ResolvedRacoonsStorage, sessionId: string): string | null {
    if (plan.databasePath === ':memory:') return null;
    if (plan.root === undefined) return normalizeMountRoot(dirname(plan.databasePath));
    try {
      return normalizeMountRoot(
        dirname(resolveSessionStorage(plan.root, sessionId).databasePath));
    } catch {
      // An id that cannot be a directory name names no session directory.
      return null;
    }
  }

  /**
   * Whether this mount holds a capture of the record read from `dir`. The
   * capture map is keyed by the id the mount served, which is not the record's
   * identity: a rootless plan serves every id from one directory (ISSUE-1161).
   */
  function isOwnCapturedTypedRequest(dir: string, current: DurableTypedRequest): boolean {
    for (const captured of capturedTypedRequests.values()) {
      if (captured.dir === dir && current.token === captured.token
        && current.owner === captured.owner) return true;
    }
    return false;
  }

  /**
   * ISSUE-1142/1154/1156/1160/1161: whether a true ending clears this record —
   * the record this mount captured for the ended id, or one no live mount in
   * this process holds. ISSUE-1166: the owed-clear retry re-runs this decision
   * when the ending's read was refused and no record was identified.
   */
  function endingCondemnsRecord(sessionId: string, dir: string,
    current: DurableTypedRequest): boolean {
    const mine = isOwnCapturedTypedRequest(dir, current);
    return ((current.owner ?? sessionId) === sessionId && mine)
      || (!mine && !isPeerCapturedTypedRequest(sessionId, current));
  }

  /**
   * Whether a live peer mount over the same session directory captured the
   * same record. The token and owner are the writer's own identity
   * (ISSUE-1127), so a match is proof the record is a live mount's request; a
   * record only a dead process or a closed mount left has no capture here and
   * is cleared by the ending (ISSUE-1142/1156). ISSUE-1158: the ending mount's
   * directory is the durable target the record was read from, so a peer is
   * asked by the directory its own plan derives for the same id. ISSUE-1160:
   * the record names its writer (`owner`), so the match is against the
   * record's own identity, not the id of the ending that reads the directory.
   * ISSUE-1161: the peer's capture is found by that identity (directory, token
   * and owner), not by the map key it happens to be stored under — a replay
   * capture is keyed by the id the peer opened.
   */
  function isPeerCapturedTypedRequest(sessionId: string, current: DurableTypedRequest): boolean {
    const ended = durableTargetOf(sessionId);
    if (ended === null) return false;
    const dir = normalizeMountRoot(dirname(ended.databasePath));
    for (const peer of liveMountTypedCaptures) {
      if (peer.captures === capturedTypedRequests
        || peerSessionDir(peer.plan, sessionId) !== dir) continue;
      for (const captured of peer.captures.values()) {
        if (captured.dir === dir && current.token === captured.token
          && current.owner === captured.owner) return true;
      }
    }
    return false;
  }

  /**
   * One record's identity for the owed-clear map: the session directory it
   * lives in, its owner and its token (ISSUE-1159/1161).
   */
  function typedClearKey(dir: string, current: DurableTypedRequest): string {
    return JSON.stringify([dir, current.owner ?? null, current.token ?? null]);
  }

  /** Mark a served record's refused clear as owed to this process. */
  function oweTypedClear(sessionId: string, target: ResolvedRacoonsStorage,
    current: DurableTypedRequest): void {
    owedTypedClears.set(typedClearKey(normalizeMountRoot(dirname(target.databasePath)), current), {
      sessionId, target,
      ...(current.token === undefined ? {} : { token: current.token }),
      ...(current.owner === undefined ? {} : { owner: current.owner }),
    });
  }

  /**
   * ISSUE-1166: a true ending whose read was refused never identified the
   * record it must clear. The debt is owed anyway, and the retry re-runs the
   * ending's decision on whatever record the next read answers.
   */
  function oweUnreadTypedClear(sessionId: string, target: ResolvedRacoonsStorage): void {
    const dir = normalizeMountRoot(dirname(target.databasePath));
    owedTypedClears.set(typedClearKey(dir, { seq: null }), {
      sessionId, target, recordUnknown: true,
    });
  }

  /**
   * Read the typed request and tell a refused document read from a confirmed
   * absence: the reader answers null for both (ISSUE-1165), and its rejection
   * sink names a refused read (`refused: true`, ISSUE-499). An owed clear keeps
   * the debt on a refused read instead of retiring it (ISSUE-1165/1166).
   */
  function readTypedPruneRequestTellingRefusal(target: ResolvedRacoonsStorage,
    journal: MountJournal, sessionId: string): { current: DurableTypedRequest | null;
      refused: boolean } {
    let refused = false;
    const current = readTypedPruneRequest(target, (kind, fields) => {
      if (kind === 'mount-state-error' && fields['fact'] === 'typedPruneRequest'
        && fields['refused'] === true) refused = true;
      journal(kind, fields);
    }, sessionId);
    return { current, refused };
  }

  /**
   * Retry the clears this id owes. The record is read from the same target the
   * refusal left it in and cleared only while it still carries the owed token
   * and owner: a record that is gone was already settled, and one another
   * writer replaced is that writer's request, not this clear's.
   */
  function retryOwedTypedClears(sessionId: string): void {
    for (const [key, owed] of [...owedTypedClears]) {
      if (owed.sessionId !== sessionId) continue;
      // ISSUE-1165: the reader answers null for a refused document read too, so
      // a null retires the debt only when the read named no refusal; a refused
      // read is not proof the record is absent.
      const { current, refused: readRefused } =
        readTypedPruneRequestTellingRefusal(owed.target, journal, sessionId);
      // ISSUE-1166: a debt owed without a record identity re-runs the ending's
      // decision; a named record is cleared only while its identity matches.
      const clearable = current !== null && (owed.recordUnknown === true
        ? endingCondemnsRecord(sessionId,
          normalizeMountRoot(dirname(owed.target.databasePath)), current)
        : current.token === owed.token && current.owner === owed.owner);
      if (clearable) {
        if (writeTypedPruneRequest(owed.target, null, journal, sessionId)) {
          owedTypedClears.delete(key);
        }
      } else if (current !== null || !readRefused) {
        owedTypedClears.delete(key);
      }
    }
  }

  /**
   * Record one typed `/cremate` message's request; the next `agent/pre-step`
   * runs it. A second typed message for a session already waiting is a no-op.
   * The registered command does not use this seam: its pass is scoped to the
   * marker turn that runs it ({@link beginCremate}, ISSUE-535).
   */
  function requestPrune(sessionId: string, seq: number | undefined): void {
    if (pruneRequests.has(sessionId) || passRunning.has(sessionId)
        || cremateRunning.has(sessionId)
        || (cremateRequests.get(sessionId)?.size ?? 0) > 0) return;
    pruneRequests.add(sessionId);
    journal('prune-requested', { sessionId, seq });
    // ISSUE-947: the typed request must survive an unload before the next
    // pre-step. The host does not publish a stored message again after a
    // resume, so the in-memory set is the only copy unless it is written beside
    // the session now. The entry may not be open yet (the message arrives before
    // the first pre-step), so the target is derived from the mount's own root.
    const durable = durableTargetOf(sessionId);
    if (durable !== null) {
      const token = randomUUID();
      if (writeTypedPruneRequest(durable, { seq: seq ?? null, token, owner: sessionId },
        journal, sessionId)) {
        capturedTypedRequests.set(sessionId, { token, owner: sessionId,
          dir: normalizeMountRoot(dirname(durable.databasePath)) });
      }
    }
  }

  const cremateRequests = new Map<string, Map<string, CremateRequest>>();
  /**
   * Sessions whose command pass has been taken and not settled. A second
   * command between the take and the settle must report busy instead of
   * queueing another pass (ISSUE-545).
   */
  const cremateRunning = new Set<string>();

  /** Register one command invocation's request and its awaited outcome. */
  function beginCremate(sessionId: string, messageId: string,
    commandId: string | undefined): CremateWait | null {
    let resolveResult!: (result: CrematePassResult) => void;
    const result = new Promise<CrematePassResult>((resolve) => { resolveResult = resolve; });
    const waiter: PruneWaitEntry = {
      done: false,
      settle(next) {
        if (waiter.done) return;
        waiter.done = true;
        resolveResult(next);
      },
    };
    const byMessage = cremateRequests.get(sessionId) ?? new Map<string, CremateRequest>();
    const existing = byMessage.get(messageId);
    if (existing !== undefined) {
      // One invocation per message id; a repeat joins the same request.
      existing.waiters.push(waiter);
      return cremateWait(sessionId, messageId, waiter, result);
    }
    // Busy is a report, not a queue: no marker turn is opened, so no second
    // pass can follow this one (native `/compact` reports the same way).
    if (byMessage.size > 0 || cremateRunning.has(sessionId)
        || passRunning.has(sessionId) || pruneRequests.has(sessionId)) {
      journal('prune-requested', { sessionId, seq: undefined, source: 'command',
        messageId, commandId, busy: true });
      return null;
    }
    byMessage.set(messageId, { sessionId, messageId, commandId, turn: null,
      waiters: [waiter] });
    cremateRequests.set(sessionId, byMessage);
    journal('prune-requested', { sessionId, seq: undefined, source: 'command',
      messageId, commandId });
    return cremateWait(sessionId, messageId, waiter, result);
  }

  /** The one wait handle a registered request hands its command. */
  function cremateWait(sessionId: string, messageId: string,
    waiter: PruneWaitEntry, result: Promise<CrematePassResult>): CremateWait {
    return {
      result,
      abandon: (message: string) => {
        waiter.settle({ status: 'failed', code: 'cancelled', message });
        // An abandoned card also drops its pending request, so the marker turn
        // that follows runs no pass the card already reported as cancelled.
        const pending = cremateRequests.get(sessionId);
        const request = pending?.get(messageId);
        if (request === undefined || !request.waiters.every(entry => entry.done)) return;
        pending?.delete(messageId);
        if (pending?.size === 0) cremateRequests.delete(sessionId);
      },
    };
  }

  /** Take one request for the pass that claimed its marker; the pass settles it. */
  function takeCremate(sessionId: string, messageId: string): CremateRequest | undefined {
    const byMessage = cremateRequests.get(sessionId);
    const request = byMessage?.get(messageId);
    if (byMessage === undefined || request === undefined) return undefined;
    byMessage.delete(messageId);
    if (byMessage.size === 0) cremateRequests.delete(sessionId);
    cremateRunning.add(sessionId);
    return request;
  }

  /** Settle an already-taken request's waiters exactly once. */
  function settleCremate(request: CremateRequest | undefined,
    result: CrematePassResult): void {
    if (request === undefined) return;
    cremateRunning.delete(request.sessionId);
    for (const waiter of request.waiters) waiter.settle(result);
  }

  /**
   * Drop one command request: the host discarded its marker or the open failed.
   * `busy` is the refusal a boundary reports when it runs no pass because one is
   * already running (ISSUE-1266); its card is the busy sentence.
   */
  function cancelCremate(sessionId: string, messageId: string, message: string,
    code: 'cancelled' | 'failed' | 'busy' = 'cancelled'): void {
    const request = takeCremate(sessionId, messageId);
    if (request === undefined) return;
    settleCremate(request, { status: 'failed', code, message });
  }

  /** Bind a request to the turn that claimed its marker message. */
  function claimCremate(sessionId: string, messageId: string, turn: number): void {
    const request = cremateRequests.get(sessionId)?.get(messageId);
    if (request !== undefined) request.turn = turn;
  }

  /**
   * One turn ended. A request whose marker that turn claimed but whose pass
   * never ran fails by name instead of leaving the card pending: a prior
   * pre-step listener may have rejected the step (whereas this mount rejects
   * the marker step only after running the pass).
   */
  function failCremateTurn(sessionId: string, turn: number): void {
    const byMessage = cremateRequests.get(sessionId);
    if (byMessage === undefined) return;
    for (const request of [...byMessage.values()]) {
      if (request.turn !== turn) continue;
      cancelCremate(sessionId, request.messageId,
        'the turn ended before the cremation pass ran');
    }
  }

  /** Every request this session still holds fails: disposal, eviction, close. */
  function abandonCremateWaits(sessionId: string, message: string): void {
    const byMessage = cremateRequests.get(sessionId);
    if (byMessage === undefined) return;
    cremateRequests.delete(sessionId);
    for (const request of byMessage.values()) {
      settleCremate(request, { status: 'failed', code: 'cancelled', message });
    }
  }

  /** The request a marker names, if the host has not claimed its turn yet. */
  function cremateRequestOf(sessionId: string, messageId: string): CremateRequest | undefined {
    return cremateRequests.get(sessionId)?.get(messageId);
  }

  return {
    capturedTypedRequests, cremateRequests, requestPrune, beginCremate, claimCremate,
    cancelCremate, abandonCremateWaits, takeCremate, settleCremate, cremateRequestOf,
    failCremateTurn, durableTargetOf, readTypedPruneRequestTellingRefusal,
    isCapturedTypedRequest, typedClearKey, oweTypedClear, oweUnreadTypedClear,
    endingCondemnsRecord, retryOwedTypedClears,
    releaseLiveCaptures: () => { liveMountTypedCaptures.delete(liveCaptures); },
  };
}
