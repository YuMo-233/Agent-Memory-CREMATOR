import type { DshTranscriptItem, DshToolResultItem } from './envelope.js';
import { isDshToolResultItem } from './envelope.js';
import { isReceiptShapeText } from './receipt-shape.js';

export type DshRetentionCode = 'contained-in-live-result' | 'receipt-text-retained';

export interface DshRetentionVerdict {
  readonly code: DshRetentionCode;
  readonly containedInNodeId: string | null;
}

const textCache = new WeakMap<DshToolResultItem, string>();

function textOf(item: DshToolResultItem): string {
  const cached = textCache.get(item);
  if (cached !== undefined) return cached;
  const text = new TextDecoder().decode(item.bytes);
  textCache.set(item, text);
  return text;
}

export function dshRetentionOf(
  nodeId: string, live: readonly DshTranscriptItem[],
): DshRetentionVerdict | null {
  const self = live.find((item): item is DshToolResultItem =>
    item.id === nodeId && isDshToolResultItem(item));
  if (self === undefined) return null;
  const text = textOf(self);
  if (isReceiptShapeText(text)) {
    return { code: 'receipt-text-retained', containedInNodeId: null };
  }
  if (text.length === 0) return null;
  const container = live.find((item): item is DshToolResultItem =>
    isDshToolResultItem(item) && item.id !== self.id
      && textOf(item).length > text.length && textOf(item).includes(text));
  return container === undefined
    ? null
    : { code: 'contained-in-live-result', containedInNodeId: container.id };
}
