import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { CrematePassResult, CremateWait } from './cremate-command.js';
import type { MountJournal } from './journal-kinds.js';
import { readTypedPruneRequest, writeTypedPruneRequest } from './mount-state.js';
import type { DurableTypedRequest } from './mount-state.js';
import { normalizeMountRoot, resolveSessionStorage } from './storage.js';
import type { ResolvedRacoonsStorage } from './storage.js';

export interface CapturedTypedRequest {
  readonly token?: string;
  readonly owner?: string;
  readonly dir: string;
}

export interface OwedTypedClear {
  readonly sessionId: string;
  readonly target: ResolvedRacoonsStorage;
  readonly token?: string;
  readonly owner?: string;
  readonly recordUnknown?: true;
}

interface LiveMountTypedCaptures {
  readonly plan: ResolvedRacoonsStorage;
  readonly captures: Map<string, CapturedTypedRequest>;
}
const liveMountTypedCaptures = new Set<LiveMountTypedCaptures>();

export const owedTypedClears = new Map<string, OwedTypedClear>();


export type DerivedStorageTarget =
  | { readonly target: ResolvedRacoonsStorage }
  | { readonly refusal: {
    readonly code: string; readonly path: string | null; readonly message: string;
    readonly storagePath: string;
  } };

export interface PruneWaitEntry {
  done: boolean;
  settle(result: CrematePassResult): void;
}
export interface CremateRequest {
  readonly sessionId: string;
  readonly messageId: string;
  readonly commandId: string | undefined;
  turn: number | null;
  readonly waiters: PruneWaitEntry[];
}

export interface TypedRequestDeps {
  readonly storage: ResolvedRacoonsStorage;
  readonly journal: MountJournal;
  readonly pruneRequests: Set<string>;
  readonly passRunning: Set<string>;
  readonly deriveTarget: (sessionId: string) => DerivedStorageTarget;
  readonly targetOf: (sessionId: string) => ResolvedRacoonsStorage | undefined;
}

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
  releaseLiveCaptures(): void;
  durableTargetOf(sessionId: string): ResolvedRacoonsStorage | null;
  readTypedPruneRequestTellingRefusal(target: ResolvedRacoonsStorage,
    journal: MountJournal, sessionId: string): { current: DurableTypedRequest | null;
      refused: boolean };
  isCapturedTypedRequest(sessionId: string, current: DurableTypedRequest): boolean;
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
  const capturedTypedRequests = new Map<string, CapturedTypedRequest>();
  const liveCaptures: LiveMountTypedCaptures = {
    plan: storage, captures: capturedTypedRequests };
  if (storage.databasePath !== ':memory:') liveMountTypedCaptures.add(liveCaptures);
  function durableTargetOf(sessionId: string): ResolvedRacoonsStorage | null {
    const known = deps.targetOf(sessionId);
    if (known !== undefined) return known.databasePath === ':memory:' ? null : known;
    const derived = deriveTarget(sessionId);
    return 'target' in derived && derived.target.databasePath !== ':memory:'
      ? derived.target : null;
  }

  function isCapturedTypedRequest(sessionId: string, current: DurableTypedRequest): boolean {
    const captured = capturedTypedRequests.get(sessionId);
    return captured !== undefined
      && current.token === captured.token && current.owner === captured.owner;
  }

  function peerSessionDir(plan: ResolvedRacoonsStorage, sessionId: string): string | null {
    if (plan.databasePath === ':memory:') return null;
    if (plan.root === undefined) return normalizeMountRoot(dirname(plan.databasePath));
    try {
      return normalizeMountRoot(
        dirname(resolveSessionStorage(plan.root, sessionId).databasePath));
    } catch {
      return null;
    }
  }

  function isOwnCapturedTypedRequest(dir: string, current: DurableTypedRequest): boolean {
    for (const captured of capturedTypedRequests.values()) {
      if (captured.dir === dir && current.token === captured.token
        && current.owner === captured.owner) return true;
    }
    return false;
  }

  function endingCondemnsRecord(sessionId: string, dir: string,
    current: DurableTypedRequest): boolean {
    const mine = isOwnCapturedTypedRequest(dir, current);
    return ((current.owner ?? sessionId) === sessionId && mine)
      || (!mine && !isPeerCapturedTypedRequest(sessionId, current));
  }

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

  function typedClearKey(dir: string, current: DurableTypedRequest): string {
    return JSON.stringify([dir, current.owner ?? null, current.token ?? null]);
  }

  function oweTypedClear(sessionId: string, target: ResolvedRacoonsStorage,
    current: DurableTypedRequest): void {
    owedTypedClears.set(typedClearKey(normalizeMountRoot(dirname(target.databasePath)), current), {
      sessionId, target,
      ...(current.token === undefined ? {} : { token: current.token }),
      ...(current.owner === undefined ? {} : { owner: current.owner }),
    });
  }

  function oweUnreadTypedClear(sessionId: string, target: ResolvedRacoonsStorage): void {
    const dir = normalizeMountRoot(dirname(target.databasePath));
    owedTypedClears.set(typedClearKey(dir, { seq: null }), {
      sessionId, target, recordUnknown: true,
    });
  }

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

  function retryOwedTypedClears(sessionId: string): void {
    for (const [key, owed] of [...owedTypedClears]) {
      if (owed.sessionId !== sessionId) continue;
      const { current, refused: readRefused } =
        readTypedPruneRequestTellingRefusal(owed.target, journal, sessionId);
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

  function requestPrune(sessionId: string, seq: number | undefined): void {
    if (pruneRequests.has(sessionId) || passRunning.has(sessionId)
        || cremateRunning.has(sessionId)
        || (cremateRequests.get(sessionId)?.size ?? 0) > 0) return;
    pruneRequests.add(sessionId);
    journal('prune-requested', { sessionId, seq });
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
  const cremateRunning = new Set<string>();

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
      existing.waiters.push(waiter);
      return cremateWait(sessionId, messageId, waiter, result);
    }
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

  function cremateWait(sessionId: string, messageId: string,
    waiter: PruneWaitEntry, result: Promise<CrematePassResult>): CremateWait {
    return {
      result,
      abandon: (message: string) => {
        waiter.settle({ status: 'failed', code: 'cancelled', message });
        const pending = cremateRequests.get(sessionId);
        const request = pending?.get(messageId);
        if (request === undefined || !request.waiters.every(entry => entry.done)) return;
        pending?.delete(messageId);
        if (pending?.size === 0) cremateRequests.delete(sessionId);
      },
    };
  }

  function takeCremate(sessionId: string, messageId: string): CremateRequest | undefined {
    const byMessage = cremateRequests.get(sessionId);
    const request = byMessage?.get(messageId);
    if (byMessage === undefined || request === undefined) return undefined;
    byMessage.delete(messageId);
    if (byMessage.size === 0) cremateRequests.delete(sessionId);
    cremateRunning.add(sessionId);
    return request;
  }

  function settleCremate(request: CremateRequest | undefined,
    result: CrematePassResult): void {
    if (request === undefined) return;
    cremateRunning.delete(request.sessionId);
    for (const waiter of request.waiters) waiter.settle(result);
  }

  function cancelCremate(sessionId: string, messageId: string, message: string,
    code: 'cancelled' | 'failed' | 'busy' = 'cancelled'): void {
    const request = takeCremate(sessionId, messageId);
    if (request === undefined) return;
    settleCremate(request, { status: 'failed', code, message });
  }

  function claimCremate(sessionId: string, messageId: string, turn: number): void {
    const request = cremateRequests.get(sessionId)?.get(messageId);
    if (request !== undefined) request.turn = turn;
  }

  function failCremateTurn(sessionId: string, turn: number): void {
    const byMessage = cremateRequests.get(sessionId);
    if (byMessage === undefined) return;
    for (const request of [...byMessage.values()]) {
      if (request.turn !== turn) continue;
      cancelCremate(sessionId, request.messageId,
        'the turn ended before the cremation pass ran');
    }
  }

  function abandonCremateWaits(sessionId: string, message: string): void {
    const byMessage = cremateRequests.get(sessionId);
    if (byMessage === undefined) return;
    cremateRequests.delete(sessionId);
    for (const request of byMessage.values()) {
      settleCremate(request, { status: 'failed', code: 'cancelled', message });
    }
  }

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
