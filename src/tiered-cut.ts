
import { planEarlyCompactCut } from '@cremator/core';
import type { CutNode } from '@cremator/core';
import { resolvedOriginSeq } from './rebuild-plan.js';

export interface TieredCutSession {
  readonly surface?: { readonly nodes?: readonly number[] };
  eventAt?(seq: number): unknown;
  deriveEventMessage?(event: unknown): unknown;
}

export type TieredCutPlan =
  | {
    readonly ok: true;
    readonly startIdx: number;
    readonly cutIdx: number;
    readonly cutBasis: 'reasoning-turns' | 'assistant-turns';
    readonly keptTurns: number;
    readonly startSeq: number;
    readonly endSeq: number;
    readonly shadowedSeqs: readonly number[];
    readonly prefixSeqs: readonly number[];
    readonly tailSeqs: readonly number[];
    readonly priorSummaryCount: number;
  }
  | {
    readonly ok: false;
    readonly reason: 'not-enough-turns' | 'cut-empty' | 'span-unbalanced';
  };

const CUT_NODE_TYPES: ReadonlySet<CutNode['type']> = new Set<CutNode['type']>([
  'assistant/message',
  'user/message',
  'system/message',
  'developer/message',
  'tool/result',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCutNodeType(value: unknown): value is CutNode['type'] {
  return typeof value === 'string' && CUT_NODE_TYPES.has(value as CutNode['type']);
}

function messageOfEvent(
  session: TieredCutSession,
  ev: Record<string, unknown>,
): Record<string, unknown> | null {
  const data = isRecord(ev['data']) ? ev['data'] : null;
  if (ev['type'] === 'user/message') {
    if (data !== null) {
      if (Array.isArray(data['content']) || isRecord(data['source'])) return data;
      if (isRecord(data['message'])) return data['message'];
      return data;
    }
  } else if (data !== null && isRecord(data['message'])) {
    return data['message'];
  }
  if (typeof session.deriveEventMessage === 'function') {
    const derived = session.deriveEventMessage(ev);
    if (isRecord(derived)) return derived;
  }
  return data;
}

function hasNonBlankReasoning(message: Record<string, unknown> | null): boolean {
  if (message === null) return false;
  const content = message['content'];
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      isRecord(block)
      && block['type'] === 'reasoning'
      && typeof block['text'] === 'string'
      && block['text'].trim() !== '',
  );
}

function isPriorSummaryEvent(
  ev: Record<string, unknown>,
  message: Record<string, unknown> | null,
): boolean {
  if (ev['type'] !== 'user/message') return false;
  const data = isRecord(ev['data']) ? ev['data'] : null;
  const dataSource = data !== null && isRecord(data['source']) ? data['source'] : null;
  if (dataSource?.['kind'] === 'cremator-summary') return true;
  const msgSource = message !== null && isRecord(message['source']) ? message['source'] : null;
  return msgSource?.['kind'] === 'cremator-summary';
}

export function planTieredCut(
  session: TieredCutSession,
  keepReasoningTurns: number,
  copyOriginBySeq?: ReadonlyMap<number, number>,
): TieredCutPlan {
  const rawSurface = session.surface?.nodes ?? [];
  const surfaceSeqs: number[] = [];
  const nodes: CutNode[] = [];

  for (const seq of rawSurface) {
    const ev = session.eventAt?.(seq);
    if (!isRecord(ev) || !isCutNodeType(ev['type'])) continue;
    const type = ev['type'];
    const message = messageOfEvent(session, ev);
    const content = message !== null && Array.isArray(message['content'])
      ? message['content']
      : [];

    let hasReasoning = false;
    let advertisedCalls = 0;
    if (type === 'assistant/message') {
      hasReasoning = hasNonBlankReasoning(message);
      if (!hasReasoning) {
        const origin = resolvedOriginSeq(seq, copyOriginBySeq);
        if (origin !== seq) {
          const originEv = session.eventAt?.(origin);
          if (isRecord(originEv)) {
            hasReasoning = hasNonBlankReasoning(messageOfEvent(session, originEv));
          }
        }
      }
      for (const block of content) {
        if (isRecord(block) && block['type'] === 'tool-call') {
          advertisedCalls += 1;
        }
      }
    }

    const isPriorSummary = isPriorSummaryEvent(ev, message);
    surfaceSeqs.push(seq);
    nodes.push({
      seq,
      type,
      hasReasoning,
      contentBlocks: content.length,
      advertisedCalls,
      ...(isPriorSummary ? { isPriorSummary: true } : {}),
    });
  }

  const result = planEarlyCompactCut({ nodes, keepReasoningTurns });
  if (!result.ok) return result;

  const shadowedSeqs = surfaceSeqs.slice(result.startIdx, result.cutIdx);
  const startSeq = shadowedSeqs[0]!;
  const endSeq = shadowedSeqs[shadowedSeqs.length - 1]!;
  const prefixSeqs = surfaceSeqs.slice(0, result.cutIdx);
  const tailSeqs = surfaceSeqs.slice(result.cutIdx);
  const priorSummaryCount = result.startIdx - (nodes[0]?.type === 'system/message' ? 1 : 0);

  return {
    ok: true,
    startIdx: result.startIdx,
    cutIdx: result.cutIdx,
    cutBasis: result.cutBasis,
    keptTurns: result.keptTurns,
    startSeq,
    endSeq,
    shadowedSeqs,
    prefixSeqs,
    tailSeqs,
    priorSummaryCount,
  };
}
