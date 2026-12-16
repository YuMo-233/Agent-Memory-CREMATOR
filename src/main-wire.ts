import type { Sha256, WireMessage, WireRequest, WireTool } from '@cremator/core';
import { wireRequestHash } from '@cremator/core';
import { forgetForkPrefix, rememberForkPrefix } from './fork-prefix.js';
import { isRacoonsAskRequest } from './llm-ask.js';

export interface CapturedMainRequest {
  readonly wire: WireRequest;
  readonly seedHash: Sha256;
  readonly systemFromMessage: boolean;
  readonly droppedMessages: number;
  readonly droppedBlocks: number;
  readonly provider: string | null;
  readonly model: string | null;
  readonly reasoningEffort?: unknown;
  readonly rawMessages: readonly Readonly<Record<string, unknown>>[] | null;
  readonly toolHistory?: unknown;
}

function hostMessages(raw: unknown): readonly Readonly<Record<string, unknown>>[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  for (const message of raw) {
    if (!isRecord(message)) return null;
    if (typeof message['role'] !== 'string') return null;
    if (!Array.isArray(message['content'])) return null;
    if (message['role'] === 'assistant') {
      const source = message['source'];
      if (!isRecord(source) || typeof source['kind'] !== 'string') return null;
    }
  }
  return raw as readonly Readonly<Record<string, unknown>>[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function messageText(content: unknown): { text: string; dropped: number } {
  if (typeof content === 'string') return { text: content, dropped: 0 };
  if (!Array.isArray(content)) return { text: '', dropped: 0 };
  const parts: string[] = [];
  let dropped = 0;
  for (const block of content) {
    if (!isRecord(block)) { dropped += 1; continue; }
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text']);
      continue;
    }
    if (block['type'] === 'tool-call') {
      const name = typeof block['name'] === 'string' ? block['name'] : 'tool';
      const raw = block['arguments'];
      let args: string | undefined;
      if (typeof raw === 'string') args = raw;
      else if (raw === undefined) args = '';
      else { try { args = JSON.stringify(raw); } catch { args = undefined; } }
      if (args === undefined) { dropped += 1; continue; }
      parts.push(`[tool call ${name} ${args}]`);
      continue;
    }
    dropped += 1;
  }
  return { text: parts.join(''), dropped };
}

const SEED_ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool']);

export function isRawEmptyContent(content: unknown): boolean {
  if (Array.isArray(content)) return content.length === 0;
  if (typeof content === 'string') return content.length === 0;
  return content === undefined || content === null;
}

function seedRole(role: string): WireMessage['role'] {
  return role as WireMessage['role'];
}

export function captureMainRequest(options: unknown): CapturedMainRequest | null {
  if (!isRecord(options)) return null;
  if (isRacoonsAskRequest(options)) return null;
  const purpose = options['purpose'];
  if (purpose !== undefined && purpose !== null && purpose !== 'main') return null;
  const messages = options['messages'];
  if (!Array.isArray(messages)) return null;
  const tools = Array.isArray(options['tools'])
    ? (options['tools'] as unknown[]).filter(isRecord) as unknown as WireTool[] : [];
  const system = typeof options['system'] === 'string' ? options['system'] : '';
  let droppedMessages = 0;
  let droppedBlocks = 0;
  const turns: WireMessage[] = [];
  for (const message of messages) {
    if (!isRecord(message)) { droppedMessages += 1; continue; }
    const role = message['role'];
    if ((role === 'system' || role === 'assistant') && isRawEmptyContent(message['content'])) {
      continue;
    }
    if (typeof role !== 'string' || !SEED_ROLES.has(role)) {
      droppedMessages += 1;
      continue;
    }
    const read = messageText(message['content']);
    droppedBlocks += read.dropped;
    turns.push({ role: seedRole(role), text: read.text });
  }
  const wire: WireRequest = { system, tools, messages: turns };
  return { wire, seedHash: wireRequestHash(wire), systemFromMessage: false,
    droppedMessages, droppedBlocks,
    provider: typeof options['provider'] === 'string' ? options['provider'] : null,
    model: typeof options['model'] === 'string' ? options['model'] : null,
    ...(typeof options['reasoningEffort'] === 'string'
      ? { reasoningEffort: options['reasoningEffort'] } : {}),
    rawMessages: hostMessages(options['messages']),
    ...(options['toolHistory'] === undefined ? {} : { toolHistory: options['toolHistory'] }) };
}

export interface MainWireCapture {
  note(options: unknown): void;
  last(sessionId: string): CapturedMainRequest | null;
  evict(sessionId: string): void;
  sessionIds(): string[];
}

export function createMainWireCapture(): MainWireCapture {
  const bySession = new Map<string, CapturedMainRequest>();
  return {
    note(options) {
      const captured = captureMainRequest(options);
      if (captured === null) return;
      if (!isRecord(options)) return;
      const id = options['sessionId'];
      if (typeof id !== 'string' || id === '') return;
      bySession.set(id, captured);
      rememberForkPrefix(id, { system: captured.wire.system, tools: captured.wire.tools,
        projected: captured.wire.messages, raw: captured.rawMessages,
        toolHistory: captured.toolHistory, reasoningEffort: captured.reasoningEffort });
    },
    last(sessionId) {
      return bySession.get(sessionId) ?? null;
    },
    evict(sessionId) {
      bySession.delete(sessionId);
      forgetForkPrefix(sessionId);
    },
    sessionIds() {
      return [...bySession.keys()];
    },
  };
}
