import type { DshContentBlock, DshPriceRow, DshRevertSession, DshSurfaceNode,
  DshSurfaceType } from './revert.js';
import type { DshMountEvent, DshMountSession } from './plugin.js';
import { resolvedOriginSeq } from './rebuild-plan.js';

const SURFACE_TYPES: ReadonlySet<string> = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nodeIdOf(sessionId: string, seq: number, type: string, callId: string,
  copyOriginBySeq?: ReadonlyMap<number, number>): string {
  return type === 'tool/result'
    ? `dsh:${sessionId}:result:${callId}`
    : `dsh:${sessionId}:message:${String(resolvedOriginSeq(seq, copyOriginBySeq))}`;
}

function callIdOf(data: Readonly<Record<string, unknown>>): string | null {
  const message = isRecord(data['message']) ? data['message'] : {};
  const source = isRecord(message['source']) ? message['source'] : {};
  if (typeof source['callId'] === 'string') return source['callId'];
  return typeof message['toolCallId'] === 'string' ? message['toolCallId'] : null;
}

function contentOf(type: string, data: Readonly<Record<string, unknown>>): unknown {
  if (type === 'user/message') return data['content'];
  const message = isRecord(data['message']) ? data['message'] : {};
  return message['content'];
}

function blocksOf(type: string, data: Readonly<Record<string, unknown>>): DshContentBlock[] {
  const content = contentOf(type, data);
  if (!Array.isArray(content)) return [];
  const blocks: DshContentBlock[] = [];
  for (const block of content) {
    if (!isRecord(block) || typeof block['type'] !== 'string') continue;
    blocks.push({ type: block['type'],
      ...(typeof block['text'] === 'string' ? { text: block['text'] } : {}),
      ...(typeof block['id'] === 'string' ? { id: block['id'] } : {}) });
  }
  return blocks;
}

function surfaceNodeOf(sessionId: string, event: DshMountEvent,
  copyOriginBySeq?: ReadonlyMap<number, number>): DshSurfaceNode | null {
  if (!SURFACE_TYPES.has(event.type)) return null;
  const type = event.type as DshSurfaceType;
  const data = isRecord(event.data) ? event.data : {};
  if (type !== 'tool/result') {
    return { id: nodeIdOf(sessionId, event.seq, type, '', copyOriginBySeq), seq: event.seq, type,
      blocks: blocksOf(type, data), data };
  }
  const callId = callIdOf(data);
  if (callId === null) return null;
  return { id: nodeIdOf(sessionId, event.seq, type, callId, copyOriginBySeq), seq: event.seq, type,
    blocks: blocksOf(type, data), callId, data };
}

function surfaceOf(session: DshMountSession, sessionId: string,
  copyOriginBySeq?: ReadonlyMap<number, number>): readonly DshSurfaceNode[] {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const surface: DshSurfaceNode[] = [];
  for (const seq of nodes) {
    const event = session.eventAt?.(seq);
    if (event === undefined) throw new Error(`racoons: the host surface names no event at seq ${String(seq)}`);
    const node = surfaceNodeOf(sessionId, event, copyOriginBySeq);
    if (node !== null) surface.push(node);
  }
  return surface;
}

export function revertSessionFromHost(session: DshMountSession | undefined,
  copyOriginBySeq?: ReadonlyMap<number, number>,
  estimateMessage?: (message: unknown) => number): DshRevertSession | null {
  if (session === undefined) return null;
  if (typeof session.append !== 'function' || typeof session.eventAt !== 'function'
    || typeof session.seq !== 'number' || !Array.isArray(session.surface?.nodes)) return null;
  const sessionId = session.id;
  const derive = session.deriveEventMessage;
  return {
    surface: () => surfaceOf(session, sessionId, copyOriginBySeq),
    nextSeq: () => session.seq ?? 0,
    append: (type, data, intent) => ({ seq: session.append(type, data, { ...intent }).seq }),
    ...(derive === undefined || estimateMessage === undefined ? {} : {
      shadowedTokenCount: (seqs: readonly number[]): number => {
        let total = 0;
        for (const seq of seqs) {
          const event = session.eventAt?.(seq);
          if (event === undefined) {
            throw new Error(`racoons: the host surface names no event at seq ${String(seq)}`);
          }
          const message = derive.call(session, event);
          total += message === null || message === undefined ? 0 : estimateMessage(message);
        }
        return total;
      },
      appendPriceRow: (data: DshPriceRow) => ({ seq: session.append('compaction/prune', data).seq }),
    }),
  };
}
