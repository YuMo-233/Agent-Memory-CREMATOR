import type { RecallId } from '@cremator/core';
import { RECEIPT_LINE_PREFIX } from './receipt-shape.js';
import type { DshMountEvent, DshMountSession } from './plugin.js';
import type { DshRecallCovering } from './tools.js';

interface CoveringRow {
  readonly kind: DshRecallCovering['kind'];
  readonly seq: number;
  readonly shadowedSeqs: readonly number[];
  readonly range: { readonly start: number; readonly end: number } | null;
  readonly compactionId: string | null;
}

function visibleTextOf(data: unknown): string {
  const pieces: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof value === 'string') { pieces.push(value); return; }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const row = value as Record<string, unknown>;
    if (typeof row['text'] === 'string') pieces.push(row['text']);
    collect(row['content'], depth + 1);
    collect(row['message'], depth + 1);
  };
  collect(data, 0);
  return pieces.join('\n');
}

function namesIdOf(event: DshMountEvent, id: RecallId): boolean {
  const text = visibleTextOf(event.data);
  if (text.includes(RECEIPT_LINE_PREFIX) && text.includes(`necromancy ${id}`)) return true;
  return text.includes('"cremator":"removed"') && text.includes(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function seqsOf(value: unknown): readonly number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.every(seq => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)
    ? value as number[] : null;
}

function rangeOf(value: unknown): CoveringRow['range'] {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as { readonly start?: unknown; readonly end?: unknown };
  return typeof row.start === 'number' && Number.isSafeInteger(row.start)
    && typeof row.end === 'number' && Number.isSafeInteger(row.end)
    ? { start: row.start, end: row.end } : null;
}

function coveringRowOf(event: DshMountEvent): CoveringRow | null {
  const data = typeof event.data === 'object' && event.data !== null
    ? event.data as Record<string, unknown> : {};
  const kind: DshRecallCovering['kind'] | null =
    event.type === 'compaction/summary' && data['provider'] === 'cremator'
      ? 'tier-2 fold'
      : event.type === 'compaction/prune' && isRecord(data['racoonsBytes'])
        && data['racoonsBytes']['action'] === 'summary' ? 'tier-3 summary' : null;
  if (kind === null) return null;
  const shadowedSeqs = seqsOf(data['shadowedSeqs']);
  if (shadowedSeqs === null) return null;
  const compactionId = data['compactionId'];
  return { kind, seq: event.seq, shadowedSeqs, range: rangeOf(data['shadowedRange']),
    compactionId: typeof compactionId === 'string' && compactionId.length > 0
      ? compactionId : null };
}

function spanSeqsOf(row: CoveringRow): readonly number[] {
  const seqs = new Set<number>(row.shadowedSeqs);
  if (row.range !== null) {
    for (let seq = row.range.start; seq <= row.range.end; seq += 1) seqs.add(seq);
  }
  return [...seqs];
}

function summaryPartOf(session: DshMountSession, length: number,
  rowSeq: number): number | null {
  for (let seq = rowSeq + 1; seq < length; seq += 1) {
    const event = session.eventAt?.(seq);
    if (event === undefined || event.type !== 'user/message') continue;
    const match = /<cremator-summary\s+part="(\d+)">/u.exec(visibleTextOf(event.data));
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

export function recallCoveringOf(session: DshMountSession, id: RecallId): DshRecallCovering | null {
  try {
    const length = typeof session.seq === 'number' && Number.isSafeInteger(session.seq)
      && session.seq > 0 ? session.seq : 0;
    if (length === 0) return null;
    const rows: CoveringRow[] = [];
    for (let seq = 0; seq < length; seq += 1) {
      const event = session.eventAt?.(seq);
      if (event === undefined) continue;
      const row = coveringRowOf(event);
      if (row !== null) rows.push(row);
    }
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row === undefined) continue;
      const holdsUnit = spanSeqsOf(row).some(seq => {
        const event = session.eventAt?.(seq);
        return event !== undefined && namesIdOf(event, id);
      });
      if (!holdsUnit) continue;
      if (row.kind === 'tier-2 fold') {
        return { kind: row.kind,
          recordId: row.compactionId ?? `compaction/summary@${String(row.seq)}` };
      }
      const part = summaryPartOf(session, length, row.seq);
      return { kind: row.kind, recordId: part === null
        ? `compaction/prune@${String(row.seq)}` : `cremator-summary:part:${String(part)}` };
    }
    return null;
  } catch {
    return null;
  }
}