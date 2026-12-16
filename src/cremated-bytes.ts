import type { LedgerEvent, SessionId } from '@cremator/core';

export interface CrematedLedgerSource {
  events(sessionId: SessionId): AsyncIterable<{ readonly event: LedgerEvent }>;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

function roundOne(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let unit = 0;
  let scaled = bytes;
  while (scaled >= 1024 && unit < UNITS.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  let text = roundOne(scaled);
  if (Number(text) >= 1024 && unit < UNITS.length - 1) {
    unit += 1;
    text = roundOne(bytes / 1024 ** unit);
  }
  return `${text} ${UNITS[unit] ?? 'B'}`;
}

export function formatNetByteSize(bytes: number): string {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes < 0) return `-${formatByteSize(-bytes)}`;
  return formatByteSize(bytes);
}

export function preparedRemovedBytes(event: LedgerEvent): number | null {
  const value: unknown = preparedEngine(event)?.removedBytes;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

export function preparedGeneratedBytes(event: LedgerEvent): number | null {
  const value: unknown = preparedEngine(event)?.generatedBytes;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function preparedEngine(event: LedgerEvent): Record<string, unknown> | null {
  if (event.kind !== 'prepared') return null;
  const engine: unknown = (event as unknown as { engine?: unknown }).engine;
  return typeof engine === 'object' && engine !== null
    ? engine as Record<string, unknown>
    : null;
}

const STORED_REBUILD_EVENT_ID = /^dsh:.+:rebuild:\d+$/u;

function isStoredRebuildPrepared(event: LedgerEvent): boolean {
  const engine = preparedEngine(event);
  if (engine === null) return false;
  const intent: unknown = engine.intent;
  if (typeof intent !== 'object' || intent === null) return false;
  const eventId: unknown = (intent as { eventId?: unknown }).eventId;
  if (typeof eventId !== 'string' || !STORED_REBUILD_EVENT_ID.test(eventId)) return false;
  const sealed: unknown = engine.sealedEpisodeIds;
  return Array.isArray(sealed) && sealed.length === 0;
}

function generatedTermOf(event: LedgerEvent): number | null {
  const generated = preparedGeneratedBytes(event);
  if (generated === 0 && isStoredRebuildPrepared(event)) return null;
  return generated;
}

export interface AppliedByteCounts {
  readonly removedBytes: number;
  readonly generatedBytes: number | null;
  readonly netBytes: number | null;
}

export function sumAppliedByteCounts(
  entries: Iterable<{ readonly event: LedgerEvent }>,
): AppliedByteCounts {
  const events = [...entries].map(entry => entry.event);
  const removed = new Map<string, number>();
  const generated = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'prepared') continue;
    const removedBytes = preparedRemovedBytes(event);
    if (removedBytes !== null && !removed.has(event.intentId)) {
      removed.set(event.intentId, removedBytes);
    }
    const generatedBytes = generatedTermOf(event);
    if (generatedBytes !== null && !generated.has(event.intentId)) {
      generated.set(event.intentId, generatedBytes);
    }
  }
  let removedBytes = 0;
  let generatedBytes: number | null = 0;
  let netBytes: number | null = 0;
  for (const event of events) {
    if (event.kind !== 'applied') continue;
    const removedTerm = removed.get(event.receipt.intentId);
    const generatedTerm = generated.get(event.receipt.intentId);
    removedBytes += removedTerm ?? 0;
    if (generatedTerm === undefined) generatedBytes = null;
    else if (generatedBytes !== null) generatedBytes += generatedTerm;
    if (removedTerm === undefined || generatedTerm === undefined) netBytes = null;
    else if (netBytes !== null) netBytes += removedTerm - generatedTerm;
  }
  return { removedBytes, generatedBytes, netBytes };
}

export function sumAppliedRemovedBytes(entries: Iterable<{ readonly event: LedgerEvent }>): number {
  return sumAppliedByteCounts(entries).removedBytes;
}

export function sumAppliedGeneratedBytes(
  entries: Iterable<{ readonly event: LedgerEvent }>,
): number | null {
  return sumAppliedByteCounts(entries).generatedBytes;
}

export async function readAppliedByteCounts(
  source: CrematedLedgerSource,
  sessionId: SessionId,
): Promise<AppliedByteCounts> {
  const entries: { readonly event: LedgerEvent }[] = [];
  for await (const entry of source.events(sessionId)) entries.push({ event: entry.event });
  return sumAppliedByteCounts(entries);
}

export async function readAppliedRemovedBytes(
  source: CrematedLedgerSource,
  sessionId: SessionId,
): Promise<number> {
  return (await readAppliedByteCounts(source, sessionId)).removedBytes;
}

export async function readAppliedGeneratedBytes(
  source: CrematedLedgerSource,
  sessionId: SessionId,
): Promise<number | null> {
  return (await readAppliedByteCounts(source, sessionId)).generatedBytes;
}
