import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession,
} from '../../src/plugin.js';

export const ROUTE = { provider: 'p', model: 'm' };
export const REQUEST_TOOLS = [
  { name: 'read', description: 'read a file', parameters: { type: 'object' } },
] as const;
export const FORGET = '{"1":{"forgetall":true,"summary":"oversized read"}}';
export interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

export interface JournalLine { readonly kind: string; readonly [field: string]: unknown }

export function fakeLlm(answers: readonly string[]): { stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> } {
  let calls = 0;
  return {
    stream(options) {
      void options;
      const answer = answers[Math.min(calls, answers.length - 1)] ?? '';
      calls += 1;
      return (async function* emit() {
        yield { type: 'text-delta', index: 0, text: answer.slice(0, 5) };
        yield { type: 'text-delta', index: 0, text: answer.slice(5) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

export function fakeSession(id: string,
  route?: { readonly provider: string; readonly model: string }): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const headerRoute = route;
  return {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage: (event: unknown) =>
      (event as { data?: { message?: unknown } } | undefined)?.data?.message,
    ...(headerRoute === undefined ? {} : {
      requestHeader: () => ({ provider: headerRoute.provider, model: headerRoute.model,
        config: { provider: headerRoute.provider, model: headerRoute.model },
        tools: REQUEST_TOOLS }),
    }),
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      for (const listener of listeners) listener(this, event);
      return event;
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

export const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });

export const ESTIMATE_MESSAGE = (message: unknown): number =>
  Math.ceil(JSON.stringify(message).length / 4);

export function step(session: FakeSession, body: string, callId = 'c1', path = 'big.txt',
  turn = 1): void {
  const message = (id: string, role: string, content: unknown[], source: unknown): void => {
    session.append(`${role}/message`, { turn, step: 1, message: { role, content, source, id } },
      { surfaceOp: 'append' });
  };
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  message(`sys-${String(turn)}`, 'system', [text('sys')], { kind: 'system-prompt' });
  message(`user-${String(turn)}`, 'user', [text('task')], { kind: 'user' });
  const callSeq = session.append('tool/call', { turn, step: 1, callId, name: 'read',
    arguments: JSON.stringify({ file_path: path }) }).seq;
  message(`asst-${callId}`, 'assistant', [{ type: 'tool-call', id: callId, name: 'read',
    arguments: JSON.stringify({ file_path: path }) }], { kind: 'model', provider: 'p', model: 'm' });
  session.append('tool/result', { turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId }, toolCallId: callId, content: [text(body)],
    isError: false, id: `result-${callId}` },
    meta: { path, offset: 1, lines: Array.from({ length: 640 }, () => '') } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn, step: 1 });
}

export function oversizedBody(bytes: number): string {
  const line = 'x'.repeat(63);
  return `${`${line}\n`.repeat(Math.ceil(bytes / (line.length + 1)))}`.slice(0, bytes);
}

