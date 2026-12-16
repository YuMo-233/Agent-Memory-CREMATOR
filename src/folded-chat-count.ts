
export interface FoldedChatSession {
  readonly surface?: { readonly nodes?: readonly number[] } | null;
  eventAt?(seq: number): unknown;
  deriveEventMessage?(event: unknown): unknown;
  requestHeader?(): { readonly tools?: readonly unknown[] } | undefined;
}

export interface FoldedChatChars {
  readonly text: number;
  readonly reasoning: number;
  readonly call: number;
  readonly result: number;
  readonly other: number;
  readonly tools: number;
  readonly messages: number;
}

export type FoldedChatCountRefusal =
  | 'no-surface'
  | 'no-event-read'
  | 'no-request-header'
  | 'threw';

export type FoldedChatCount =
  | { readonly ok: true; readonly tokens: number; readonly chars: FoldedChatChars }
  | { readonly ok: false; readonly reason: FoldedChatCountRefusal; readonly detail?: string };

export interface FoldedChatKind {
  readonly key: 'text' | 'reasoning' | 'call' | 'result' | 'other' | 'tools';
  readonly charsPerToken: number;
}

export const FOLDED_CHAT_KINDS: readonly FoldedChatKind[] = [
  { key: 'text', charsPerToken: 4.1 },
  { key: 'reasoning', charsPerToken: 6.3 },
  { key: 'call', charsPerToken: 1.9 },
  { key: 'result', charsPerToken: 3.2 },
  { key: 'other', charsPerToken: 1.9 },
  { key: 'tools', charsPerToken: 2.6 },
];

export const FOLDED_CHAT_TOKENS_PER_MESSAGE = 30;

export const FOLDED_CHAT_BAND_SHARE = 0.1;

export type FoldedChatVerdict = 'over' | 'within-band' | 'under';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lengthOf(value: unknown): number {
  return typeof value === 'string' ? value.length : JSON.stringify(value)?.length ?? 0;
}

function emptyChars(): Record<keyof FoldedChatChars, number> {
  return { text: 0, reasoning: 0, call: 0, result: 0, other: 0, tools: 0, messages: 0 };
}

export function countFoldedChat(session: FoldedChatSession): FoldedChatCount {
  const nodes = session.surface?.nodes;
  if (!Array.isArray(nodes)) return { ok: false, reason: 'no-surface' };
  if (typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function') {
    return { ok: false, reason: 'no-event-read' };
  }
  const header = session.requestHeader?.();
  if (!isRecord(header) || !Array.isArray(header['tools'])) {
    return { ok: false, reason: 'no-request-header' };
  }
  const chars = emptyChars();
  try {
    chars.tools = JSON.stringify(header['tools'])?.length ?? 0;
    for (const seq of nodes) {
      const message = session.deriveEventMessage?.(session.eventAt?.(seq));
      if (!isRecord(message) || !Array.isArray(message['content'])) continue;
      chars.messages += 1;
      const role = message['role'];
      for (const block of message['content'] as readonly unknown[]) {
        if (!isRecord(block)) { chars.other += lengthOf(block); continue; }
        const type = block['type'];
        if (type === 'text' && typeof block['text'] === 'string') {
          if (role === 'tool') chars.result += block['text'].length;
          else chars.text += block['text'].length;
        } else if (type === 'reasoning') {
          chars.reasoning += lengthOf(block['text']);
        } else if (type === 'tool-call') {
          chars.call += lengthOf(block['name']) + lengthOf(block['arguments']);
        } else {
          chars.other += lengthOf(block);
        }
      }
    }
  } catch (error) {
    return { ok: false, reason: 'threw',
      detail: error instanceof Error ? error.message : String(error) };
  }
  const tokens = FOLDED_CHAT_KINDS.reduce((sum, kind) =>
    sum + (chars[kind.key] <= 0 ? 0 : Math.ceil(chars[kind.key] / kind.charsPerToken)),
  FOLDED_CHAT_TOKENS_PER_MESSAGE * chars.messages);
  return { ok: true, tokens, chars: { ...chars } };
}

export function foldedChatBand(line: number): number {
  return Math.round(FOLDED_CHAT_BAND_SHARE * Math.max(0, line));
}

export function judgeFoldedChatCount(tokens: number, line: number): {
  readonly band: number; readonly verdict: FoldedChatVerdict;
} {
  const band = foldedChatBand(line);
  const verdict: FoldedChatVerdict = tokens >= line + band ? 'over'
    : tokens < line - band ? 'under' : 'within-band';
  return { band, verdict };
}
