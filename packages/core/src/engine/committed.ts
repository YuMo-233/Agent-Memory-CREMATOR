import type { ApplyReceipt, LedgerEntry, LedgerEvent } from '../ledger/types.js';
import type {
  ApplicationPort, CommittedState, ReceiptConflict, ReceiptReadFailure,
} from './types.js';
import { metadata, receiptMatches } from './journal.js';

type PreparedEvent = Extract<LedgerEvent, { readonly kind: 'prepared' }>;

export async function committedState(
  entries: readonly LedgerEntry[], port: ApplicationPort,
): Promise<CommittedState> {
  const sealed = new Set<string>();
  const events = new Map<string, ApplyReceipt | null>();
  const conflicts: ReceiptConflict[] = [];
  const unread: ReceiptReadFailure[] = [];
  const journaled = new Set<string>();
  const journal = (intentId: string, host: ReceiptConflict['host']): void => {
    const key = `${intentId}\u0000${host}`;
    if (journaled.has(key)) return;
    journaled.add(key);
    conflicts.push({ intentId, host });
  };
  let blocked = false;
  const applied = new Map(entries.flatMap(({ event }) => event.kind === 'applied'
    ? [[event.receipt.intentId, event.receipt] as const] : []));
  const abandoned = new Set(entries.flatMap(({ event }) => event.kind === 'abandoned'
    ? [event.intentId] : []));
  const preparedByIntent = new Map<string, PreparedEvent>();
  for (const { event } of entries) {
    if (event.kind !== 'prepared') continue;
    const chosen = preparedByIntent.get(event.intentId);
    if (chosen === undefined || (metadata(chosen) === null && metadata(event) !== null)) {
      preparedByIntent.set(event.intentId, event);
    }
  }
  for (const { event } of entries) {
    if (event.kind !== 'prepared') continue;
    if (preparedByIntent.get(event.intentId) !== event) continue;
    const details = metadata(event);
    const receipt = applied.get(event.intentId);
    if (receipt === undefined) {
      if (details !== null && abandoned.has(event.intentId) && !events.has(details.intent.eventId)) {
        events.set(details.intent.eventId, null);
      }
      continue;
    }
    if (!receiptMatches(event, receipt)) {
      blocked = true;
      continue;
    }
    try {
      const lookup = await port.lookupReceipt(event.intentId);
      if (lookup.status === 'not-applied') {
        blocked = true;
        journal(event.intentId, 'not-applied');
        continue;
      }
      if (lookup.status === 'applied' && (!receiptMatches(event, lookup.receipt)
        || lookup.receipt.resultRevision !== receipt.resultRevision
        || lookup.receipt.appliedAtMs !== receipt.appliedAtMs)) {
        blocked = true;
        journal(event.intentId, 'applied');
        continue;
      }
      if (details === null) {
        blocked = true;
        continue;
      }
      const committed = lookup.status === 'applied' ? lookup.receipt : receipt;
      events.set(details.intent.eventId, committed);
      for (const id of details.sealedEpisodeIds) sealed.add(id);
    } catch (error: unknown) {
      blocked = true;
      unread.push({ intentId: event.intentId,
        message: error instanceof Error ? error.message : 'the applied record read failed' });
    }
  }
  return { sealedEpisodeIds: [...sealed], events, blocked, conflicts, unread };
}
