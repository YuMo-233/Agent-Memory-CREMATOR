import { summaryInstruction, wrapSummary } from '@cremator/core';
import type { OpencodeGenerateOutput, OpencodeMessage } from './host.js';
import { stableMessageId } from './tier-state.js';

export interface OpencodeT3InFlight {
  readonly prompt: string;
  readonly prefixMessages: readonly OpencodeMessage[];
  prefixConfirmed: boolean;
  readonly startedHostCompactionGeneration: number;
}

export type T3PrefixBuildResult =
  | { readonly ok: true; readonly prefixMessages: readonly OpencodeMessage[] }
  | { readonly ok: false; readonly reason: 'no-last-array' | 'anchor-not-in-last' };

export type T3SummaryReplyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'empty-summary' | 'truncated-summary' };

export type OpencodeT3SummarySkipReason =
  | 'prefix-unconfirmed'
  | 'compaction-stale'
  | 'empty-summary'
  | 'truncated-summary'
  | 'generate-error';

export type OpencodeT3SummaryRunResult =
  | {
    readonly ok: true;
    readonly text: string;
    readonly usage: unknown;
    readonly cost: unknown;
  }
  | {
    readonly ok: false;
    readonly reason: OpencodeT3SummarySkipReason;
    readonly usage: unknown;
    readonly cost: unknown;
    readonly message?: string;
  };

export interface RunOpencodeT3SummaryInput {
  readonly sessionId: string;
  readonly part: number;
  readonly prefixMessages: readonly OpencodeMessage[];
  readonly startedHostCompactionGeneration: number;
  readonly currentHostCompactionGeneration: () => number;
  readonly setInFlight: (state: OpencodeT3InFlight | null) => void;
  readonly callGenerate: (prompt: string) => Promise<OpencodeGenerateOutput>;
}

const SUMMARY_OPEN_TAG = '<cremator-summary';
const SUMMARY_CLOSE_TAG = '</cremator-summary>';

function messageTextOf(message: OpencodeMessage): string {
  const content = Array.isArray(message.content) ? message.content : [];
  let out = '';
  for (const part of content) {
    const text = part['text'];
    if (part.type === 'text' && typeof text === 'string') out += text;
  }
  return out;
}

export function matchAndApplyT3GenerateHook(
  inFlight: OpencodeT3InFlight | null,
  messages: OpencodeMessage[],
): boolean {
  if (inFlight === null || messages.length === 0) return false;
  const lastMessage = messages[messages.length - 1];
  if (lastMessage === undefined) return false;
  if (lastMessage.role !== 'user') return false;
  if (messageTextOf(lastMessage) !== inFlight.prompt) return false;
  messages.splice(0, messages.length, ...inFlight.prefixMessages, lastMessage);
  inFlight.prefixConfirmed = true;
  return true;
}

export function buildT3PrefixFromLastMessages(
  lastMessages: readonly OpencodeMessage[] | null,
  cutEndMessageId: string,
): T3PrefixBuildResult {
  if (lastMessages === null) return { ok: false, reason: 'no-last-array' };
  for (let index = 1; index < lastMessages.length; index += 1) {
    const message = lastMessages[index];
    if (message !== undefined && stableMessageId(message) === cutEndMessageId) {
      return { ok: true, prefixMessages: lastMessages.slice(0, index) };
    }
  }
  return { ok: false, reason: 'anchor-not-in-last' };
}

export function normalizeT3SummaryReply(
  part: number,
  rawText: string,
): T3SummaryReplyResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty-summary' };
  if (trimmed.includes(SUMMARY_OPEN_TAG) && !trimmed.includes(SUMMARY_CLOSE_TAG)) {
    return { ok: false, reason: 'truncated-summary' };
  }
  const text = wrapSummary(part, trimmed);
  if (text.length === 0) return { ok: false, reason: 'empty-summary' };
  return { ok: true, text };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function runOpencodeT3Summary(
  input: RunOpencodeT3SummaryInput,
): Promise<OpencodeT3SummaryRunResult> {
  const prompt = summaryInstruction(input.part);
  const inFlight: OpencodeT3InFlight = {
    prompt,
    prefixMessages: input.prefixMessages,
    prefixConfirmed: false,
    startedHostCompactionGeneration: input.startedHostCompactionGeneration,
  };
  input.setInFlight(inFlight);
  try {
    let reply: OpencodeGenerateOutput;
    try {
      reply = await input.callGenerate(prompt);
    } catch (error) {
      return {
        ok: false,
        reason: 'generate-error',
        message: errorMessageOf(error),
        usage: undefined,
        cost: undefined,
      };
    }
    const replyRecord = isRecord(reply) ? reply : null;
    const usage = replyRecord === null ? undefined
      : (replyRecord['tokens'] ?? replyRecord['usage']);
    const cost = replyRecord === null ? undefined : replyRecord['cost'];
    if (!inFlight.prefixConfirmed) {
      return { ok: false, reason: 'prefix-unconfirmed', usage, cost };
    }
    if (input.currentHostCompactionGeneration() !== input.startedHostCompactionGeneration) {
      return { ok: false, reason: 'compaction-stale', usage, cost };
    }
    const replyText = replyRecord === null ? undefined : replyRecord['text'];
    const normalized = normalizeT3SummaryReply(input.part,
      typeof replyText === 'string' ? replyText : '');
    if (!normalized.ok) return { ok: false, reason: normalized.reason, usage, cost };
    return { ok: true, text: normalized.text, usage, cost };
  } finally {
    input.setInFlight(null);
  }
}