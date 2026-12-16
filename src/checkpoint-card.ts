/**
 * The one definition of a surface checkpoint card, shared by the harvest that
 * tables it and the rebuild log that resolves it (Issue #19).
 *
 * A checkpoint card is a `user/message` that REPLACED a surface range (or a
 * stored rebuild's append copy of one, marked `source.crematorCopy`) and
 * declares its own non-`user` `source.kind`. Nothing here names a producer:
 * the shape is the contract. CREMATOR's own receipts, folds and summaries are
 * excluded by their own source markers, so the product never tables or burns
 * its own bookkeeping.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** CREMATOR's own message kinds: never checkpoint cards. */
const OWN_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'cremator-receipt', 'cremator-folded', 'cremator-summary',
]);

/**
 * The card's declared source kind, or null when the message is not a card:
 * an ordinary user message, an append-origin message, a message with no
 * declared source, or one of CREMATOR's own replacements.
 */
export function checkpointCardSourceOf(message: unknown, surfaceOp: unknown): string | null {
  if (!isRecord(message)) return null;
  const source = isRecord(message['source']) ? message['source'] : null;
  if (source === null) return null;
  const kind = source['kind'];
  if (typeof kind !== 'string' || kind.length === 0 || kind === 'user') return null;
  if (OWN_SOURCE_KINDS.has(kind) || source['plugin'] === 'cremator') return null;
  const replacement = surfaceOp !== undefined && surfaceOp !== 'append';
  const copy = source['crematorCopy'] === true;
  return replacement || copy ? kind : null;
}

/**
 * The source kind as one line of ask/receipt text: printable letters, digits
 * and the punctuation the product itself uses, capped so a pathological
 * declaration cannot break the row or the receipt format. Falls back to the
 * caller's word when nothing readable remains.
 */
export function checkpointKindLabel(sourceKind: string, fallback: string): string {
  const cleaned = sourceKind
    .replace(/[^\p{L}\p{N}_.:-]+/gu, ' ')
    .trim()
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}
