
import { createRequire } from 'node:module';
import type { RebuildRow } from './rebuild-events.js';

export interface HostRebuildReaders {
  readonly knownEventTypes: ReadonlySet<string>;
  readonly rowAdmission: (row: unknown, knownEventTypes?: ReadonlySet<string>) => void;
  readonly relationships: (artifact: unknown, knownEventTypes: ReadonlySet<string>) => void;
}

export function readersOf(format: unknown, session: unknown): HostRebuildReaders | null {
  const rowAdmission = (format as { assertV4RowAdmission?: unknown } | undefined)?.assertV4RowAdmission;
  const relationships = (format as { assertReleasedV4Relationships?: unknown } | undefined)
    ?.assertReleasedV4Relationships;
  const knownEventTypes = (session as { KNOWN_SESSION_EVENT_TYPES?: unknown } | undefined)
    ?.KNOWN_SESSION_EVENT_TYPES;
  if (typeof rowAdmission !== 'function' || typeof relationships !== 'function' ||
    !(knownEventTypes instanceof Set)) {
    return null;
  }
  return {
    knownEventTypes: knownEventTypes as ReadonlySet<string>,
    rowAdmission: rowAdmission as HostRebuildReaders['rowAdmission'],
    relationships: relationships as HostRebuildReaders['relationships'],
  };
}

export function loadHostRebuildReaders(base: string = process.argv[1] ?? ''): HostRebuildReaders | null {
  try {
    const require = createRequire(base);
    return readersOf(
      require('@deepseek-ai/dsh-session-format-v3-to-v4'),
      require('@deepseek-ai/dsh-session'),
    );
  } catch {
    return null;
  }
}

export interface RebuildHeaderEvent {
  readonly data: unknown;
}

export interface RebuildStoredEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

export interface RebuildStoredLog {
  readonly eventAt: (seq: number) => RebuildStoredEvent | undefined;
  readonly length: number;
  readonly sessionId: string;
  readonly inheritedEventCount: number;
}

export interface RebuildPrecheckInput {
  readonly rows: readonly RebuildRow[];
  readonly turn: number;
  readonly step: number;
  readonly leadingSurfaceSeqs: readonly number[];
  readonly headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>;
  readonly readers?: HostRebuildReaders;
  readonly stored?: RebuildStoredLog;
  readonly landedSeqs?: readonly number[];
  readonly skippedRows?: readonly number[];
}

export type RebuildPrecheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string };

export const PRECHECK_UNAVAILABLE = 'precheck-unavailable';

export function unknownEventTypeCode(type: string): string {
  return `event type ${type} is not in the host's known event types`;
}

const UNKNOWN_EVENT_TYPE_REFUSAL = /^event type .+ is not in the host's known event types$/;

export const FINAL_PRECHECK_REFUSALS: ReadonlySet<string> = new Set<string>([
  PRECHECK_UNAVAILABLE,
]);

export function isFinalPrecheckRefusal(code: string): boolean {
  return FINAL_PRECHECK_REFUSALS.has(code) || UNKNOWN_EVENT_TYPE_REFUSAL.test(code);
}

interface RehearsalEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: unknown;
  readonly ignorable?: boolean;
}

export function precheckRebuild(input: RebuildPrecheckInput): RebuildPrecheckOutcome {
  const readers = input.readers;
  if (readers === undefined) {
    return { ok: false, code: PRECHECK_UNAVAILABLE };
  }
  for (const row of input.rows) {
    if (!readers.knownEventTypes.has(row.type)) {
      return { ok: false, code: unknownEventTypeCode(row.type) };
    }
  }
  try {
    const { events, rowSeqs } = input.stored === undefined
      ? rehearse(input) : rehearseStored(input.stored, input);
    for (const [index, seq] of rowSeqs.entries()) {
      const row = events[seq];
      if (row === undefined) throw new Error(`cremator: rehearsal lost row ${String(index)}`);
      readers.rowAdmission(row, readers.knownEventTypes);
    }
    readers.relationships({
      header: { id: input.stored?.sessionId ?? 'cremator-rebuild-rehearsal' },
      inheritedEventCount: input.stored?.inheritedEventCount ?? 0,
      events,
    }, readers.knownEventTypes);
  } catch (error) {
    return { ok: false, code: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true };
}

function rehearseStored(stored: RebuildStoredLog, input: RebuildPrecheckInput): {
  events: RehearsalEvent[];
  rowSeqs: readonly number[];
} {
  const events: RehearsalEvent[] = [];
  for (let seq = 0; seq < stored.length; seq += 1) {
    events.push(stored.eventAt(seq) ?? gapEvent(seq));
  }
  return landRows(events, input);
}

function rehearse(input: RebuildPrecheckInput): {
  events: RehearsalEvent[];
  rowSeqs: readonly number[];
} {
  const leading = input.leadingSurfaceSeqs;
  const node0 = leading[0];
  if (node0 === undefined || node0 < 2) {
    throw new Error('cremator: the surface must start at seq 2 or later');
  }
  const shadowed = shadowedSeqsOf(input.rows);
  const citedMax = Math.max(
    ...shadowed,
    ...leading,
    ...(input.headerEvents?.keys() ?? []),
  );

  const bySeq = new Map<number, RehearsalEvent>();
  const place = (seq: number, event: RehearsalEvent): void => {
    if (bySeq.has(seq)) throw new Error(`cremator: rehearsal collision at seq ${String(seq)}`);
    bySeq.set(seq, event);
  };

  place(0, { type: 'turn/start', seq: 0, data: { turn: 1 } });
  place(1, { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } });
  const fillers = leading.length + shadowed.length;
  const closers = closersFor(input.turn, input.step);
  closers.forEach((event, index) => {
    place(citedMax + 1 + index, { ...event, seq: citedMax + 1 + index });
  });

  place(node0, { type: 'system/message', seq: node0, data: {
    turn: 1, step: 1,
    message: { id: 'rehearsal-head', role: 'system',
      content: [{ type: 'text', text: 'rehearsal system prompt' }],
      source: { kind: 'system-prompt' } },
  }, surfaceOp: 'append' });
  let filler = 0;
  for (const seq of [...leading.slice(1), ...shadowed]) {
    if (bySeq.has(seq)) continue;
    filler += 1;
    place(seq, { type: 'user/message', seq, data: {
      id: `rehearsal-fill-${String(filler)}`, role: 'user',
      content: [{ type: 'text', text: 'rehearsal surface filler' }],
      source: { kind: 'user' },
    }, surfaceOp: 'append' });
  }
  for (const [seq, header] of input.headerEvents ?? []) {
    place(seq, { type: 'request/header', seq, data: header.data });
  }

  const landing = citedMax + 1 + closers.length;

  const events: RehearsalEvent[] = [];
  for (let seq = 0; seq < landing; seq += 1) {
    events.push(bySeq.get(seq) ?? gapEvent(seq));
  }
  return landRows(events, input);
}

function gapEvent(seq: number): RehearsalEvent {
  return { type: 'cremator/rehearsal-gap', seq, data: {} };
}

function landRows(events: RehearsalEvent[], input: RebuildPrecheckInput): {
  events: RehearsalEvent[];
  rowSeqs: readonly number[];
} {
  const landing = events.length;
  const landed = input.landedSeqs ?? [];
  const skipped = new Set(input.skippedRows ?? []);
  const tail = new Map<number, number>();
  let next = landing;
  for (const index of input.rows.keys()) {
    if (index < landed.length || skipped.has(index)) continue;
    tail.set(index, next);
    next += 1;
  }
  const seqOf = (rowId: number): number => {
    const seq = landed[rowId] ?? tail.get(rowId);
    if (seq === undefined) {
      throw new Error(`cremator: the rehearsal cites row ${String(rowId)} that lands nothing`);
    }
    return seq;
  };
  const rowSeqs: number[] = [];
  for (const [index, row] of input.rows.entries()) {
    if (skipped.has(index)) continue;
    const seq = seqOf(index);
    rowSeqs.push(seq);
    if (index < landed.length) continue;
    events.push(rowEvent(row, seq, seqOf));
  }
  const afterRows = next;
  events.push({ type: 'step/end', seq: afterRows,
    data: { turn: input.turn, step: input.step } });
  events.push({ type: 'turn/end', seq: afterRows + 1,
    data: { turn: input.turn } });
  return { events, rowSeqs };
}

function closersFor(turn: number, step: number): readonly RehearsalEvent[] {
  const closers: RehearsalEvent[] = [];
  if (turn === 1) {
    for (let s = 1; s < step; s += 1) {
      closers.push({ type: 'step/end', seq: -1, data: { turn: 1, step: s } });
      closers.push({ type: 'step/start', seq: -1, data: { turn: 1, step: s + 1 } });
    }
    return closers;
  }
  closers.push({ type: 'step/end', seq: -1, data: { turn: 1, step: 1 } });
  closers.push({ type: 'turn/end', seq: -1, data: { turn: 1 } });
  for (let t = 2; t <= turn; t += 1) {
    closers.push({ type: 'turn/start', seq: -1, data: { turn: t } });
    const last = t === turn ? step : 1;
    for (let s = 1; s <= last; s += 1) {
      closers.push({ type: 'step/start', seq: -1, data: { turn: t, step: s } });
      if (s < last || t < turn) {
        closers.push({ type: 'step/end', seq: -1, data: { turn: t, step: s } });
      }
    }
    if (t < turn) closers.push({ type: 'turn/end', seq: -1, data: { turn: t } });
  }
  return closers;
}

function shadowedSeqsOf(rows: readonly RebuildRow[]): readonly number[] {
  const price = rows.find(row => row.kind === 'price');
  if (price === undefined) {
    throw new Error('cremator: the block holds no price row');
  }
  return price.data.shadowedSeqs;
}

function rowEvent(row: RebuildRow, seq: number, seqOf: (rowId: number) => number): RehearsalEvent {
  const surfaceOp = row.surfaceOp === null ? undefined
    : row.surfaceOp === 'append' ? 'append' : row.surfaceOp;
  const ownSeqs = row.ownSources.map(seqOf);
  const sourceEventSeqs = row.sourceEventSeqs.length + ownSeqs.length === 0
    ? undefined
    : [...row.sourceEventSeqs, ...ownSeqs];
  return { type: row.type, seq, data: row.data, surfaceOp, sourceEventSeqs };
}
