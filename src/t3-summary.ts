import type { ApiUsage } from '@cremator/core';
import { summaryInstruction, wrapSummary } from '@cremator/core';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from './plugin.js';
import {
  DEFAULT_ASK_TIMEOUT_MS, MAX_ASK_DEADLINE_MS, closeIterator, isRecord, messageOf,
  readFinishFailure,
} from './llm-ask.js';
import { readAssistantUsage } from './usage.js';
import { prefixToolHistory } from './prefix-tool-history.js';
import type { PrefixToolHistorySession, ToolDefinitionLike, ToolHistoryShape } from './prefix-tool-history.js';
import { isRawEmptyContent } from './main-wire.js';

const CREMATOR_ASK_MARK = Symbol.for('racoons.ask');

export interface T3RequestHeader {
  readonly config?: Readonly<Record<string, unknown>>;
  readonly tools?: readonly ToolDefinitionLike[];
}

export interface T3SummarySession extends PrefixToolHistorySession {
  readonly id?: string;
  requestHeader?(): T3RequestHeader | undefined;
}

export interface T3ForkRequest extends Record<string, unknown> {
  readonly messages: readonly Record<string, unknown>[];
  readonly tools?: readonly ToolDefinitionLike[];
  readonly toolHistory?: ToolHistoryShape;
  readonly sessionId?: string;
  readonly purpose: 'compaction';
  readonly signal?: AbortSignal;
}

export type T3SummaryFailureReason =
  | 'stream-error'
  | 'stream-truncated'
  | 'timeout'
  | 'invalid-timeout'
  | 'aborted'
  | 'unfinished-summary'
  | 'empty-summary';

export type T3SummaryResult =
  | { readonly ok: true; readonly text: string; readonly usage?: ApiUsage }
  | { readonly ok: false; readonly reason: T3SummaryFailureReason; readonly message: string;
    readonly code?: string;
    readonly usage?: ApiUsage };

function finishKind(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (isRecord(reason) && typeof reason['kind'] === 'string') return reason['kind'];
  return 'unknown';
}

function usageOfChunk(chunk: Record<string, unknown>): ApiUsage | undefined {
  const read = readAssistantUsage({
    type: 'assistant/message',
    seq: 0,
    data: { usage: chunk['usage'] },
  });
  return read !== null && read.kind === 'usage' ? read.usage : undefined;
}

export type T3ForkRequestBuild =
  | { readonly ok: true; readonly request: T3ForkRequest }
  | { readonly ok: false; readonly reason: 'no-header' }
  | { readonly ok: false; readonly reason: 'incomplete-projection';
      readonly missingSeqs: readonly number[] };

function rawHostMessage(event: unknown): { readonly role: string; readonly content: unknown } | null {
  if (!isRecord(event)) return null;
  const data = isRecord(event['data']) ? event['data'] : null;
  if (data === null) return null;
  if (event['type'] === 'user/message') return { role: 'user', content: data['content'] };
  const role = event['type'] === 'assistant/message' ? 'assistant'
    : event['type'] === 'system/message' ? 'system'
      : event['type'] === 'developer/message' ? 'developer' : null;
  const message = isRecord(data['message']) ? data['message'] : null;
  if (role === null || message === null) return null;
  return { role, content: message['content'] };
}

function isEmptyHostRow(event: unknown): boolean {
  const raw = rawHostMessage(event);
  return raw !== null && raw.role !== 'user' && isRawEmptyContent(raw.content);
}

function rawUserMessage(event: unknown): Record<string, unknown> | null {
  if (!isRecord(event) || event['type'] !== 'user/message') return null;
  const data = isRecord(event['data']) ? event['data'] : null;
  if (data === null) return null;
  return Array.isArray(data['content']) || isRecord(data['source']) ? data : null;
}

export function buildT3ForkRequest(
  session: T3SummarySession,
  prefixSeqs: readonly number[],
  part: number,
  signal?: AbortSignal,
): T3ForkRequestBuild {
  const header = session.requestHeader?.();
  if (!header) return { ok: false, reason: 'no-header' };

  const derive = session.deriveEventMessage;
  if (typeof derive !== 'function') {
    return { ok: false, reason: 'incomplete-projection', missingSeqs: [...prefixSeqs] };
  }
  const prefixMessages: Record<string, unknown>[] = [];
  const missingSeqs: number[] = [];
  for (const seq of prefixSeqs) {
    const event = session.eventAt?.(seq);
    const derived = derive.call(session, event);
    const message = isRecord(derived) ? derived : rawUserMessage(event);
    if (isRecord(message)) {
      prefixMessages.push(message);
      continue;
    }
    if (isEmptyHostRow(event)) continue;
    missingSeqs.push(seq);
  }
  if (missingSeqs.length > 0) {
    return { ok: false, reason: 'incomplete-projection', missingSeqs };
  }

  const tools = Array.isArray(header.tools) ? header.tools : undefined;
  const toolHistory = prefixToolHistory(session, prefixSeqs);

  const promptMsg: Record<string, unknown> = {
    role: 'user',
    content: [{ type: 'text', text: summaryInstruction(part) }],
  };

  const options: T3ForkRequest = {
    ...(header.config ?? {}),
    messages: [...prefixMessages, promptMsg],
    ...(tools !== undefined ? { tools } : {}),
    ...(toolHistory !== undefined ? { toolHistory } : {}),
    ...(session.id !== undefined ? { sessionId: session.id } : {}),
    purpose: 'compaction',
    ...(signal !== undefined ? { signal } : {}),
  };

  (options as unknown as Record<symbol, unknown>)[CREMATOR_ASK_MARK] = true;
  return { ok: true, request: options };
}

function nextSummaryChunk(iterator: AsyncIterator<DshLlmChunk>,
  signal: AbortSignal | undefined): Promise<IteratorResult<DshLlmChunk>> {
  if (signal === undefined) return iterator.next();
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { reject(new Error('aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export async function runT3Summary(
  llm: DshLlmService,
  request: T3ForkRequest,
  part: number,
  timeoutMs?: number,
): Promise<T3SummaryResult> {
  if (request.signal?.aborted === true) {
    return { ok: false, reason: 'aborted', message: 'the T3 summary stream was aborted' };
  }
  const asked = timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  if (timeoutMs !== undefined && (!Number.isFinite(asked) || asked < 0 || asked > MAX_ASK_DEADLINE_MS)) {
    return { ok: false, reason: 'invalid-timeout',
      message: 'timeoutMs must be a positive finite number no larger than '
        + `${String(MAX_ASK_DEADLINE_MS)}, or 0 to disable the deadline; got ${String(timeoutMs)}` };
  }
  const deadline = Number.isFinite(asked) && asked > 0
    ? AbortSignal.timeout(Math.floor(asked)) : null;
  const outer = request.signal;
  const sources = [...(deadline === null ? [] : [deadline]), ...(outer === undefined ? [] : [outer])];
  const signal = sources.length === 0 ? undefined : AbortSignal.any(sources);
  const timedOut = (): boolean =>
    deadline !== null && signal !== undefined && signal.aborted && signal.reason === deadline.reason;

  let text = '';
  let finish: string | null = null;
  let finishReason: unknown;
  let usage: ApiUsage | undefined;
  let iterator: AsyncIterator<DshLlmChunk> | null = null;

  try {
    const streamRequest = (signal === undefined || signal === outer ? request
      : { ...request, signal }) as unknown as DshLlmStreamOptions;
    iterator = llm.stream(streamRequest)[Symbol.asyncIterator]();
    for (;;) {
      const step = await nextSummaryChunk(iterator, signal);
      if (step.done === true) break;
      const chunk = step.value;
      if (isRecord(chunk) && chunk['type'] === 'text-delta' && typeof chunk['text'] === 'string') {
        text += chunk['text'];
        continue;
      }
      if (isRecord(chunk) && chunk['type'] === 'usage') {
        usage = usageOfChunk(chunk) ?? usage;
        continue;
      }
      if (isRecord(chunk) && chunk['type'] === 'finish') {
        finishReason = chunk['reason'];
        finish = finishKind(chunk['reason']);
        break;
      }
    }
  } catch (error) {
    const paid = usage === undefined ? {} : { usage };
    if (timedOut()) {
      return { ok: false, reason: 'timeout',
        message: `the T3 summary stream produced no answer within ${String(asked)} ms`, ...paid };
    }
    if (signal?.aborted === true) {
      return { ok: false, reason: 'aborted', message: 'the T3 summary stream was aborted', ...paid };
    }
    return { ok: false, reason: 'stream-error', message: messageOf(error), ...paid };
  }
  finally {
    if (iterator !== null) closeIterator(iterator);
  }

  const paid = usage === undefined ? {} : { usage };
  const failure = readFinishFailure(finishReason);
  const codeField = failure.code === undefined ? {} : { code: failure.code };
  if (timedOut()) {
    return { ok: false, reason: 'timeout',
      message: `the T3 summary stream produced no answer within ${String(asked)} ms`, ...paid };
  }
  if (finish === 'aborted') {
    return { ok: false, reason: 'aborted',
      message: failure.message ?? 'the T3 summary stream finished with aborted', ...codeField, ...paid };
  }
  if (finish === 'error') {
    return { ok: false, reason: 'stream-error',
      message: failure.message ?? 'the T3 summary stream finished with error', ...codeField, ...paid };
  }
  if (finish === 'max-tokens') {
    return { ok: false, reason: 'stream-truncated', message: 'the T3 summary hit max-tokens', ...paid };
  }
  if (finish !== 'stop') {
    return {
      ok: false,
      reason: 'unfinished-summary',
      message: finish === null
        ? 'the T3 summary stream ended with no finish'
        : `the T3 summary stream finished with ${finish}`,
      ...paid,
    };
  }

  const wrapped = wrapSummary(part, text);
  if (wrapped === '') {
    return { ok: false, reason: 'empty-summary', message: 'the T3 summary stream had no text', ...paid };
  }

  return { ok: true, text: wrapped, ...paid };
}
