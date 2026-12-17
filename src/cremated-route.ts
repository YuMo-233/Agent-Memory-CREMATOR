import { existsSync } from 'node:fs';
import type { SessionId } from '@cremator/core';
import type { RacoonsMount } from './plugin.js';
import type { AppliedByteCounts } from './cremated-bytes.js';
import { formatNetByteSize, readAppliedByteCounts } from './cremated-bytes.js';
import type { CrematedTierSums } from './prune-round-store.js';
import { readCrematedTierRead } from './prune-round-store.js';
import { openLedger, resolveSessionStorage } from './storage.js';

export const CREMATED_ROUTE_PATH = '/cremator/cremated';

export interface CrematedRouteReporter {
  warn(message: string): void;
  journal(fields: Record<string, unknown>): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface CrematedWebServer {
  register(route: {
    kind: 'prefix';
    path: string;
    resource: (request: Request) => Promise<Response> | Response;
  }): unknown;
}

const ZERO_TIER_SUMS: CrematedTierSums = Object.freeze({
  shadowed: 0, replacement: 0, superseded: 0, removals: 0,
});

const COLD_READ_CLOCK = { nowMs: () => Date.now() };

async function storedAppliedCounts(mount: RacoonsMount,
  sessionId: string): Promise<AppliedByteCounts | null> {
  const root = mount.storageRoot;
  if (typeof root !== 'string' || root.length === 0) return null;
  let target;
  try { target = resolveSessionStorage(root, sessionId); } catch { return null; }
  if (!existsSync(target.databasePath)) return null;
  const ledger = await openLedger(target, COLD_READ_CLOCK);
  try {
    return await readAppliedByteCounts(ledger, sessionId as SessionId);
  } finally {
    await ledger.close().catch(() => {});
  }
}

interface CrematedCounts {
  readonly removedBytes: number;
  readonly generatedBytes: number | null;
  readonly netBytes: number | null;
  readonly t2: CrematedTierSums;
  readonly t3: CrematedTierSums;
  readonly carrierPartial: boolean;
}

function tierSumsOf(mount: RacoonsMount, sessionId: string):
{ readonly t2: CrematedTierSums; readonly t3: CrematedTierSums; readonly partial: boolean } {
  const root = mount.storageRoot;
  if (typeof root !== 'string' || root.length === 0) {
    return { t2: ZERO_TIER_SUMS, t3: ZERO_TIER_SUMS, partial: false };
  }
  try {
    return readCrematedTierRead(resolveSessionStorage(root, sessionId), sessionId);
  } catch {
    return { t2: ZERO_TIER_SUMS, t3: ZERO_TIER_SUMS, partial: true };
  }
}

function tierNetBytes(sums: CrematedTierSums, known: boolean): number | null {
  return known ? sums.shadowed - sums.replacement : null;
}

function countsBody(counts: CrematedCounts): Record<string, unknown> {
  const t2NetBytes = tierNetBytes(counts.t2, !counts.carrierPartial);
  const t3NetBytes = tierNetBytes(counts.t3, !counts.carrierPartial);
  const netBytes = counts.netBytes === null || t2NetBytes === null || t3NetBytes === null
    ? null
    : counts.netBytes + t2NetBytes + t3NetBytes;
  const partial = netBytes === null;
  return {
    removedBytes: counts.removedBytes,
    netBytes,
    partial,
    display: netBytes === null ? '-' : formatNetByteSize(netBytes),
    t1: {
      removedBytes: counts.removedBytes,
      generatedBytes: counts.generatedBytes,
      netBytes: counts.netBytes,
    },
    t2: { ...counts.t2, netBytes: t2NetBytes },
    t3: { ...counts.t3, netBytes: t3NetBytes },
  };
}

function jsonResponse(counts: CrematedCounts | null, status = 200): Response {
  const body = counts === null
    ? { removedBytes: null, netBytes: null, partial: false, display: '-' }
    : countsBody(counts);
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export async function handleCrematedRequest(mount: RacoonsMount, request: Request): Promise<Response> {
  try {
    if (request.method !== 'GET') return jsonResponse(null, 405);
    const sessionId = new URL(request.url).searchParams.get('session');
    if (sessionId === null || sessionId === '') return jsonResponse(null);
    const entry = mount.sessions.get(sessionId);
    const counts: AppliedByteCounts | null = entry === undefined
      ? await storedAppliedCounts(mount, sessionId)
      : await readAppliedByteCounts(entry.ledger, sessionId as SessionId);
    if (counts === null) return jsonResponse(null);
    const tiers = tierSumsOf(mount, sessionId);
    return jsonResponse({
      ...counts, t2: tiers.t2, t3: tiers.t3, carrierPartial: tiers.partial,
    }, 200);
  } catch {
    return jsonResponse(null);
  }
}

export function registerCrematedRoute(webServer: unknown, mount: RacoonsMount,
  reporter?: CrematedRouteReporter): (() => void) | null {
  if (typeof webServer !== 'object' || webServer === null) return null;
  const register = (webServer as { register?: unknown }).register;
  if (typeof register !== 'function') return null;
  try {
    const dispose: unknown = (register as (this: unknown, route: {
      kind: 'prefix';
      path: string;
      resource: (request: Request) => Promise<Response> | Response;
    }) => unknown).call(webServer, {
      kind: 'prefix',
      path: CREMATED_ROUTE_PATH,
      resource: request => handleCrematedRequest(mount, request),
    });
    return typeof dispose === 'function' ? dispose as () => void : () => {};
  } catch (error) {
    const reason = messageOf(error);
    try { reporter?.warn(`endpoint registration failed for ${CREMATED_ROUTE_PATH}: ${reason}`); }
    catch {  }
    try { reporter?.journal({ route: CREMATED_ROUTE_PATH, reason }); }
    catch {  }
    return null;
  }
}
