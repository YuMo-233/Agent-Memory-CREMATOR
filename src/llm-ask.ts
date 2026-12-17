import {
  ForkError, forkErrorMessage, hashMessage, hashSystem, hashTools,
} from '@cremator/core';
import type { ApiUsage, Sha256 } from '@cremator/core';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from './plugin.js';
import type { ForkPrefix } from './fork-prefix.js';
import { forkPrefixFor } from './fork-prefix.js';
import { readAssistantUsage } from './usage.js';

export const DEFAULT_ASK_TIMEOUT_MS = 300_000;

export const MAX_ASK_DEADLINE_MS = 2_147_483_647;

const CREMATOR_ASK_MARK = Symbol.for('racoons.ask');

export function isRacoonsAskRequest(options: unknown): boolean {
  return options !== null && typeof options === 'object'
    && (options as Record<symbol, unknown>)[CREMATOR_ASK_MARK] === true;
}

export type StreamFailureReason =
  | 'not-configured' | 'invalid-timeout' | 'stream-error' | 'stream-truncated'
  | 'timeout' | 'aborted' | 'no-text';

export interface AskFailure<Reason extends string> {
  readonly status: 'refused';
  readonly reason: Reason;
  readonly code: string | null;
  readonly message: string;
  readonly usage?: ApiUsage;
}

export type StreamRefusal = AskFailure<StreamFailureReason>;

export interface StreamAskOptions {
  readonly provider: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  /** Read-only seed prefix supplied by this pass when the global main cache misses. */
  readonly localPrefix?: ForkPrefix;
  /** Tool history from the seed request, kept even when no raw prefix is usable. */
  readonly toolHistory?: unknown;
  /** Reasoning effort from the seed request, kept even when no raw prefix is usable. */
  readonly reasoningEffort?: unknown;
}

export interface StreamAnswer {
  readonly status: 'answered';
  readonly text: string;
  readonly finish: string | null;
  readonly usage?: ApiUsage;
}

export type StreamOutcome = StreamAnswer | StreamRefusal;

export interface WireAskHashes {
  readonly systemHash: Sha256;
  readonly toolsHash: Sha256;
}

export interface WireAskRequest {
  readonly system: string;
  readonly tools: readonly unknown[];
  readonly messages: readonly { readonly role: string; readonly text: string }[];
  readonly expected?: WireAskHashes;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function refuse<Reason extends string>(reason: Reason, message: string,
  code: string | null = null): AskFailure<Reason> {
  return { status: 'refused', reason, code, message };
}

function finishKind(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (isRecord(reason) && typeof reason['kind'] === 'string') return reason['kind'];
  return 'unknown';
}

export interface FinishFailure {
  readonly message?: string;
  readonly code?: string;
}

export function readFinishFailure(reason: unknown): FinishFailure {
  if (!isRecord(reason)) return {};
  const failure = reason['failure'];
  if (!isRecord(failure)) return {};
  const message = failure['message'];
  const code = failure['code'];
  return {
    ...(typeof message === 'string' && message.length > 0 ? { message } : {}),
    ...(typeof code === 'string' && code.length > 0 ? { code } : {}),
  };
}

export function closeIterator(iterator: AsyncIterator<DshLlmChunk>): void {
  try {
    void Promise.resolve(iterator.return?.()).catch(() => {});
  } catch {
  }
}

function usageOfChunk(chunk: Record<string, unknown>): ApiUsage | undefined {
  const read = readAssistantUsage({ type: 'assistant/message', seq: 0,
    data: { usage: chunk['usage'] } });
  return read !== null && read.kind === 'usage' ? read.usage : undefined;
}

function nextWithin(iterator: AsyncIterator<DshLlmChunk>,
  signal: AbortSignal): Promise<IteratorResult<DshLlmChunk>> {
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

function projectTurn(message: { readonly role: string; readonly text: string },
  options: StreamAskOptions): Readonly<Record<string, unknown>> {
  const role = message.role === 'tool' ? 'user' : message.role;
  return {
    role,
    ...(role === 'assistant'
      ? { source: { kind: 'model', provider: options.provider.trim(),
        model: options.model.trim() } }
      : {}),
    content: [{ type: 'text', text: message.text }],
  };
}

function sendMessages(prefix: ForkPrefix | null,
  messages: readonly { readonly role: string; readonly text: string }[],
  options: StreamAskOptions): readonly Readonly<Record<string, unknown>>[] {
  if (prefix === null) return messages.map(message => projectTurn(message, options));
  return [...prefix.messages,
    ...messages.slice(prefix.projectedCount).map(message => projectTurn(message, options))];
}

function usableLocalPrefix(prefix: ForkPrefix | undefined,
  request: WireAskRequest): ForkPrefix | null {
  if (prefix === undefined) return null;
  if (!Number.isSafeInteger(prefix.projectedCount) || prefix.projectedCount <= 0) return null;
  if (!Array.isArray(prefix.messages) || prefix.messages.length < prefix.projectedCount) return null;
  if (request.messages.length < prefix.projectedCount) return null;
  if (prefix.systemHash !== undefined && hashSystem(request.system) !== prefix.systemHash) {
    return null;
  }
  if (prefix.toolsHash !== undefined && hashTools(request.tools) !== prefix.toolsHash) return null;
  if (prefix.projectedHash !== undefined
    && hashMessage(request.messages.slice(0, prefix.projectedCount)) !== prefix.projectedHash) {
    return null;
  }
  return prefix;
}

export async function askWire(llm: DshLlmService,
  request: WireAskRequest,
  options: StreamAskOptions): Promise<StreamOutcome> {
  assertWireAskIntact(request);
  const prefix = forkPrefixFor(options.sessionId, request)
    ?? usableLocalPrefix(options.localPrefix, request);
  const toolHistory = prefix !== null && prefix.toolHistory !== undefined
    ? prefix.toolHistory : options.toolHistory;
  const reasoningEffort = prefix !== null && prefix.reasoningEffort !== undefined
    ? prefix.reasoningEffort : options.reasoningEffort;
  return askRequest(llm, {
    ...(request.system === '' ? {} : { system: request.system }),
    ...(request.tools.length === 0 ? {} : { tools: request.tools }),
    ...(toolHistory === undefined ? {} : { toolHistory }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    messages: sendMessages(prefix, request.messages, options),
  }, options);
}

function assertWireAskIntact(request: WireAskRequest): void {
  const expected = request.expected;
  if (expected === undefined) return;
  if (hashSystem(request.system) !== expected.systemHash) {
    throw new ForkError('system-hash-drift', forkErrorMessage('system-hash-drift'));
  }
  if (hashTools(request.tools) !== expected.toolsHash) {
    throw new ForkError('tools-hash-drift', forkErrorMessage('tools-hash-drift'));
  }
}

async function askRequest(llm: DshLlmService, fields: {
  readonly system?: string;
  readonly tools?: readonly unknown[];
  readonly messages: readonly Readonly<Record<string, unknown>>[];
  readonly toolHistory?: unknown;
  readonly reasoningEffort?: unknown;
}, options: StreamAskOptions): Promise<StreamOutcome> {
  const provider = options.provider.trim();
  const model = options.model.trim();
  if (provider === '' || model === '') {
    return refuse('not-configured', 'no provider/model for the ask');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  if (options.timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    return refuse('invalid-timeout',
      'timeoutMs must be a positive finite number, or 0 to disable the deadline '
      + `(ISSUE-088); got ${String(options.timeoutMs)}`, 'invalid-timeout');
  }
  if (options.timeoutMs !== undefined && timeoutMs > MAX_ASK_DEADLINE_MS) {
    return refuse('invalid-timeout',
      'timeoutMs must not exceed the platform timer range '
      + `(${String(MAX_ASK_DEADLINE_MS)} ms); got ${String(options.timeoutMs)}`,
      'invalid-timeout');
  }
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? AbortSignal.timeout(Math.floor(timeoutMs)) : null;
  const outer = options.signal;
  const signal = AbortSignal.any([
    ...(deadline === null ? [] : [deadline]),
    ...(outer === undefined ? [] : [outer]),
  ]);
  const timedOut = (): boolean =>
    deadline !== null && signal.aborted && signal.reason === deadline.reason;
  let text = '';
  let finish: string | null = null;
  let finishReason: unknown;
  let usage: ApiUsage | undefined;
  let iterator: AsyncIterator<DshLlmChunk> | null = null;
  try {
    const request: DshLlmStreamOptions = {
      provider, model,
      ...fields.system === undefined ? {} : { system: fields.system },
      ...fields.tools === undefined ? {} : { tools: fields.tools },
      ...fields.toolHistory === undefined ? {} : { toolHistory: fields.toolHistory },
      ...fields.reasoningEffort === undefined
        ? {} : { reasoningEffort: fields.reasoningEffort },
      messages: fields.messages,
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(typeof options.sessionId === 'string' && options.sessionId.length > 0
        ? { sessionId: options.sessionId }
        : {}),
      signal,
    };
    (request as unknown as Record<symbol, unknown>)[CREMATOR_ASK_MARK] = true;
    iterator = llm.stream(request)[Symbol.asyncIterator]();
    for (;;) {
      const step = await nextWithin(iterator, signal);
      if (step.done === true) break;
      const chunk = step.value;
      if (isRecord(chunk) && chunk['type'] === 'text-delta'
        && typeof chunk['text'] === 'string') {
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
      return { ...refuse('timeout',
        `the ask stream produced no answer within ${String(timeoutMs)} ms`), ...paid };
    }
    if (signal.aborted) return { ...refuse('aborted', 'the ask stream was aborted'), ...paid };
    return { ...refuse('stream-error', messageOf(error)), ...paid };
  }
  finally {
    if (iterator !== null) closeIterator(iterator);
  }
  const paid = usage === undefined ? {} : { usage };
  if (timedOut()) {
    return { ...refuse('timeout',
      `the ask stream produced no answer within ${String(timeoutMs)} ms`), ...paid };
  }
  if (finish === 'error' || finish === 'aborted') {
    const failure = readFinishFailure(finishReason);
    return { ...refuse('stream-error',
      failure.message ?? `the ask stream finished with ${finish}`,
      failure.code ?? null), ...paid };
  }
  if (finish === 'max-tokens') {
    return { ...refuse('stream-truncated',
      'the answer hit the token cap and may be incomplete'), ...paid };
  }
  if (text.trim() === '') return { ...refuse('no-text', 'the ask stream had no text'), ...paid };
  return { status: 'answered', text, finish, ...paid };
}
