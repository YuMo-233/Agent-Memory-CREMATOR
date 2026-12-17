import {
  hashMessage, hashSystem, hashTools,
} from '@cremator/core';
import type { Sha256 } from '@cremator/core';

export type RawMessages = readonly Readonly<Record<string, unknown>>[];

export interface ForkPrefix {
  readonly messages: RawMessages;
  readonly projectedCount: number;
  readonly toolHistory: unknown;
  readonly reasoningEffort?: unknown;
  readonly systemHash?: Sha256;
  readonly toolsHash?: Sha256;
  readonly projectedHash?: Sha256;
}

interface Remembered {
  readonly systemHash: Sha256;
  readonly toolsHash: Sha256;
  readonly projectedHash: Sha256;
  readonly projectedCount: number;
  readonly raw: RawMessages;
  readonly toolHistory: unknown;
  readonly reasoningEffort: unknown;
}

const remembered = new Map<string, Remembered>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface SeenRequest {
  readonly system: string;
  readonly tools: readonly unknown[];
  readonly projected: readonly unknown[];
  readonly raw: unknown;
  readonly toolHistory: unknown;
  readonly reasoningEffort?: unknown;
}

export function rememberForkPrefix(sessionId: string, seen: SeenRequest): void {
  if (sessionId === '') return;
  const raw = seen.raw;
  if (!Array.isArray(raw) || !raw.every(isRecord)) {
    remembered.delete(sessionId);
    return;
  }
  remembered.set(sessionId, {
    systemHash: hashSystem(seen.system),
    toolsHash: hashTools(seen.tools),
    projectedHash: hashMessage(seen.projected),
    projectedCount: seen.projected.length,
    raw: raw as RawMessages,
    toolHistory: seen.toolHistory,
    reasoningEffort: seen.reasoningEffort,
  });
}

export function forgetForkPrefix(sessionId: string): void {
  remembered.delete(sessionId);
}

export function forkPrefixFor(sessionId: string | undefined, ask: {
  readonly system: string;
  readonly tools: readonly unknown[];
  readonly messages: readonly { readonly role: string; readonly text: string }[];
}): ForkPrefix | null {
  if (sessionId === undefined || sessionId === '') return null;
  const seed = remembered.get(sessionId);
  if (seed === undefined) return null;
  if (ask.messages.length < seed.projectedCount) return null;
  if (hashSystem(ask.system) !== seed.systemHash) return null;
  if (hashTools(ask.tools) !== seed.toolsHash) return null;
  if (hashMessage(ask.messages.slice(0, seed.projectedCount)) !== seed.projectedHash) return null;
  return { messages: seed.raw,
    projectedCount: seed.projectedCount, toolHistory: seed.toolHistory,
    reasoningEffort: seed.reasoningEffort };
}
