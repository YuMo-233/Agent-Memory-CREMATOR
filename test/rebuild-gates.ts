
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadHostRebuildReaders } from '../src/rebuild-precheck.js';
import type { HostRebuildReaders, RebuildPrecheckOutcome } from '../src/rebuild-precheck.js';
import type { DshTree } from './dsh-tree.js';

export interface FixtureEvent {
  readonly type: string;
  readonly seq: number;
  readonly time?: unknown;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly unknown[];
}

export interface FixtureLog {
  readonly header: Record<string, unknown>;
  readonly events: FixtureEvent[];
}

export interface HostLogPieces {
  readonly readers: HostRebuildReaders;
  readonly fromRestore: (log: FixtureLog) => unknown;
  readonly pairingBefore: (session: unknown, seq: number) => boolean;
  readonly pairingAfter: (session: unknown, seq: number) => boolean;
}

export function parseFixtureLog(bytes: string): FixtureLog {
  const lines = bytes.split('\n').filter(line => line.length > 0);
  if (lines.length < 2) {
    throw new Error('the fixture log is empty: no header, no events');
  }
  const header = JSON.parse(lines[0]!) as Record<string, unknown>;
  const events = lines.slice(1).map((line, index) => {
    const event = JSON.parse(line) as FixtureEvent;
    if (typeof event.type !== 'string' || typeof event.seq !== 'number') {
      throw new Error(`the fixture line ${index + 1} is not a stored envelope`);
    }
    return event;
  });
  return { header, events };
}

export async function loadHostLogPieces(tree: DshTree): Promise<HostLogPieces | null> {
  const readers = loadHostRebuildReaders(tree.packages);
  if (readers === null) return null;
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const session = await load('dsh-session/lib/index.js') as {
    Session?: { fromRestore?: (id: string, events: unknown, header: unknown, inherited: number,
      mode: string, projections: unknown) => unknown };
  };
  const catalog = await load('dsh-session-format-catalog/lib/types/message-projections.js') as {
    currentSessionMessageProjections?: unknown;
  };
  const compaction = await load('dsh-compaction/lib/index.js') as {
    toolPairingBalancedBefore?: (session: unknown, seq: number) => boolean;
    toolPairingBalancedAfter?: (session: unknown, seq: number) => boolean;
  };
  const fromRestore = session.Session?.fromRestore;
  const projections = catalog.currentSessionMessageProjections;
  const pairingBefore = compaction.toolPairingBalancedBefore;
  const pairingAfter = compaction.toolPairingBalancedAfter;
  if (typeof fromRestore !== 'function' || !Array.isArray(projections) ||
    typeof pairingBefore !== 'function' || typeof pairingAfter !== 'function') {
    return null;
  }
  return {
    readers,
    fromRestore: (log: FixtureLog): unknown => fromRestore.call(session.Session,
      sessionIdOf(log), log.events, log.header, 0, 'detached', projections),
    pairingBefore, pairingAfter,
  };
}

function sessionIdOf(log: FixtureLog): string {
  const id = log.header['id'];
  if (typeof id !== 'string') throw new Error('the fixture header names no session id');
  return id;
}

function priceRowOf(log: FixtureLog): FixtureEvent {
  const price = log.events.find(event => event.type === 'compaction/prune');
  if (price === undefined) {
    throw new Error('the fixture log holds no compaction/prune: no block ever landed');
  }
  return price;
}

export function rebuildReloads(log: FixtureLog, host: HostLogPieces): void {
  for (const event of log.events) {
    host.readers.rowAdmission(event, host.readers.knownEventTypes);
  }
  host.readers.relationships(
    { header: log.header, inheritedEventCount: 0, events: log.events },
    host.readers.knownEventTypes);
  const session = host.fromRestore(log) as { surface: { nodes: readonly number[] } };
  const last = session.surface.nodes.at(-1);
  if (last === undefined) throw new Error('rebuild-reloads: the restored surface is empty');
  if (!host.pairingBefore(session, last) || !host.pairingAfter(session, last)) {
    throw new Error(`rebuild-reloads: the pairing predicates refuse the surface at ${String(last)}`);
  }
}

export function rebuildNoLockMarkers(log: FixtureLog): void {
  for (const event of log.events) {
    if (event.type === 'compaction/start' || event.type === 'compaction/end') {
      throw new Error(`rebuild-no-lock-markers: the stored log holds ${event.type} at seq ${String(event.seq)}`);
    }
  }
}

export function rebuildEmptyStream(log: FixtureLog): void {
  const price = priceRowOf(log);
  for (const event of log.events) {
    if (event.seq <= price.seq || event.type !== 'assistant/message') continue;
    const data = (event.data ?? {}) as { stream?: unknown; usage?: unknown };
    const stream = data.stream;
    if (!Array.isArray(stream) || stream.length !== 0 || data.usage !== undefined) {
      const what = !Array.isArray(stream) ? 'no stream array'
        : stream.length !== 0 ? `a stream of ${String(stream.length)} records` : 'no stream problem';
      throw new Error(`rebuild-empty-stream: the copy at seq ${String(event.seq)} carries ${what}${
        data.usage !== undefined ? ' and a usage' : ''}`);
    }
  }
}

export function perturbOriginalTurnStep(log: FixtureLog):
  { readonly copySeq: number; readonly originalSeq: number } {
  const price = priceRowOf(log);
  const copy = log.events.find(event =>
    event.seq > price.seq && event.type === 'assistant/message');
  if (copy === undefined) throw new Error('the perturb found no copied assistant row');
  const original = log.events.find(event =>
    event.seq < price.seq && event.type === 'assistant/message');
  if (original === undefined) throw new Error('the perturb found no original assistant row');
  const copyData = copy.data as { turn: number; step: number };
  const originalData = original.data as { turn: number; step: number };
  copyData.turn = originalData.turn;
  copyData.step = originalData.step;
  return { copySeq: copy.seq, originalSeq: original.seq };
}

export function perturbAppendLockMarkers(log: FixtureLog):
  { readonly startSeq: number; readonly endSeq: number } {
  const open = [...log.events].reverse().find(event => event.type === 'step/start');
  const turn = (open?.data as { turn?: unknown } | undefined)?.['turn'];
  if (typeof turn !== 'number') throw new Error('the perturb found no open turn in the fixture');
  const next = (log.events.at(-1)?.seq ?? -1) + 1;
  log.events.push(
    { type: 'compaction/start', seq: next, data: { turn, compactionId: 'gate-lock' } },
    { type: 'compaction/end', seq: next + 1, data: { turn, compactionId: 'gate-lock' } },
  );
  return { startSeq: next, endSeq: next + 1 };
}

export function perturbCopyOriginalStream(log: FixtureLog):
  { readonly copySeq: number; readonly originalSeq: number } {
  const price = priceRowOf(log);
  const originals = log.events
    .filter(event => event.seq < price.seq && event.type === 'assistant/message')
    .filter(event => {
      const stream = (event.data as { stream?: unknown } | undefined)?.stream;
      return Array.isArray(stream) && stream.length !== 0;
    });
  if (originals.length === 0) {
    throw new Error('no shadowed assistant row carries a non-empty stream to copy');
  }
  const original = originals[0]!;
  const contentOf = (event: FixtureEvent): unknown =>
    (event.data as { message?: { content: unknown } } | undefined)?.message?.content;
  const copy = log.events.find(event => event.seq > price.seq && event.type === 'assistant/message'
    && JSON.stringify(contentOf(event)) === JSON.stringify(contentOf(original)));
  if (copy === undefined) throw new Error('no copy holds the original\'s content to seed');
  (copy.data as { stream: unknown }).stream = (original.data as { stream: unknown }).stream;
  return { copySeq: copy.seq, originalSeq: original.seq };
}

export function pairingBalanced(log: FixtureLog, host: HostLogPieces): void {
  const session = host.fromRestore(log) as { surface: { nodes: readonly number[] } };
  const nodes = session.surface.nodes;
  if (nodes.length === 0) {
    throw new Error('pairing-balanced: the restored surface is empty');
  }
  let openFrom: number | null = null;
  for (const seq of nodes) {
    if (!host.pairingAfter(session, seq)) {
      if (openFrom === null) openFrom = seq;
    } else {
      openFrom = null;
    }
  }
  if (openFrom !== null) {
    throw new Error(`pairing-balanced: the tool call opened at ${String(openFrom)} has no result on the surface`);
  }
}

export function perturbDropCopiedResult(log: FixtureLog): { readonly droppedSeq: number } {
  const price = priceRowOf(log);
  const dropped = log.events.find(event => event.seq > price.seq && event.type === 'tool/result');
  if (dropped === undefined) {
    throw new Error('the perturb found no copied tool result to drop');
  }
  log.events.splice(log.events.indexOf(dropped), 1);
  for (const event of log.events) {
    if (event.seq > dropped.seq) (event as { seq: number }).seq -= 1;
  }
  return { droppedSeq: dropped.seq };
}

export function rebuildSurvivesThrow(log: FixtureLog, host: HostLogPieces): void {
  for (const event of log.events) {
    host.readers.rowAdmission(event, host.readers.knownEventTypes);
  }
  host.readers.relationships(
    { header: log.header, inheritedEventCount: 0, events: log.events },
    host.readers.knownEventTypes);
  const session = host.fromRestore(log) as { surface: { nodes: readonly number[] } };
  const last = session.surface.nodes.at(-1);
  if (last === undefined) throw new Error('rebuild-survives-throw: the restored surface is empty');
  if (!host.pairingAfter(session, last)) {
    throw new Error(`rebuild-survives-throw: a copied call still has no result at the surface tail ${String(last)}`);
  }
  const closing = log.events.at(-1);
  const reason = (closing?.data as { reason?: Record<string, unknown> } | undefined)?.reason;
  if (closing?.type !== 'turn/end' || reason?.['kind'] !== 'interrupted') {
    throw new Error('rebuild-survives-throw: the closers do not end the open turn as interrupted');
  }
}

export function perturbSwallowThrow(log: FixtureLog):
  { readonly stepEndSeq: number; readonly turn: number; readonly step: number } {
  const open = [...log.events].reverse().find(event => event.type === 'step/start');
  const openData = (open?.data ?? {}) as { turn?: unknown; step?: unknown };
  if (typeof openData.turn !== 'number' || typeof openData.step !== 'number') {
    throw new Error('the perturb found no open step to close');
  }
  const next = (log.events.at(-1)?.seq ?? -1) + 1;
  log.events.push({
    type: 'step/end', seq: next,
    time: Number(log.events.at(-1)?.time ?? 0) + 1,
    data: { turn: openData.turn, step: openData.step },
  });
  return { stepEndSeq: next, turn: openData.turn, step: openData.step };
}

export function rebuildPressureAfter(before: number, after: number, threshold: number): void {
  if (!(after < before)) {
    throw new Error(`rebuild-pressure-after: the reading after the block (${
      String(after)}) is not lower than the reading before (${String(before)})`);
  }
  if (!(threshold > after && threshold < before)) {
    throw new Error(`rebuild-pressure-after: the threshold (${String(threshold)}) is not between the two readings (${
      String(after)}, ${String(before)})`);
  }
}

export interface BarReading {
  readonly bar: number;
  readonly measured: number;
}

export interface BarScalarMovement {
  readonly before: number;
  readonly after: number;
  readonly added: number;
  readonly claimed: number;
}

export function rebuildBarReflected(reading: BarReading, movement?: BarScalarMovement): void {
  if (movement !== undefined &&
    movement.after - movement.before !== movement.added - movement.claimed) {
    throw new Error(`rebuild-bar-reflected: the bar's number moved ${
      String(movement.after - movement.before)} across the block while the meter prices the nodes the block added at ${
      String(movement.added)} and the log's price row claims ${String(movement.claimed)}: the shadowed price never left the bar's number — it still prices the shadowed nodes`);
  }
  if (reading.bar !== reading.measured) {
    throw new Error(`rebuild-bar-reflected: the bar reads ${String(reading.bar)} tokens while the host's measure prices ${
      String(reading.measured)}: the shadowed nodes are still in the bar`);
  }
}

export function perturbDropPriceEvent(log: FixtureLog): { readonly droppedSeq: number } {
  const price = priceRowOf(log);
  log.events.splice(log.events.indexOf(price), 1);
  for (const event of log.events) {
    if (event.seq > price.seq) (event as { seq: number }).seq -= 1;
    const sources = event.sourceEventSeqs;
    if (Array.isArray(sources)) {
      (event as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs = sources
        .filter(seq => seq !== price.seq).map(seq => seq > price.seq ? seq - 1 : seq);
    }
  }
  return { droppedSeq: price.seq };
}

export function rebuildPrecheckRefusesBadPlan(outcome: RebuildPrecheckOutcome,
  readerMessage: string): void {
  if (outcome.ok) {
    throw new Error(`rebuild-precheck-refuses-bad-plan: the pre-check took the bad plan; session.append takes the bad row and the next load refuses it: ${
      readerMessage}`);
  }
  if (readerMessage.length === 0 || !outcome.code.includes(readerMessage)) {
    throw new Error(`rebuild-precheck-refuses-bad-plan: the pre-check refused with "${
      outcome.code}", not the reader's own message "${readerMessage}"`);
  }
}

export interface WireBody {
  readonly system?: string;
  readonly tools?: readonly unknown[];
  readonly messages: readonly {
    readonly role?: string;
    readonly content?: unknown;
  }[];
}

function wirePieces(body: WireBody): string[] {
  const pieces = [canonicalPiece(body.system ?? '')];
  for (const tool of body.tools ?? []) pieces.push(canonicalPiece(tool));
  for (const message of body.messages) {
    const content = message.content;
    if (Array.isArray(content)) {
      for (const block of content) pieces.push(canonicalPiece(block));
    } else {
      pieces.push(canonicalPiece(content ?? null));
    }
  }
  return pieces;
}

function canonicalPiece(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalPiece).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key =>
      `${JSON.stringify(key)}:${canonicalPiece(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function prefixCache(before: WireBody, after: WireBody, receiptMarker: string):
{ readonly boundary: number; readonly bytes: number } {
  const beforePieces = wirePieces(before);
  const afterPieces = wirePieces(after);
  const boundary = afterPieces.findIndex(piece => piece.includes(receiptMarker));
  if (boundary === -1) {
    throw new Error(`prefix-cache: the after request carries no receipt marker ${JSON.stringify(receiptMarker)}`);
  }
  const floor = 1 + (after.tools?.length ?? 0);
  if (boundary < floor) {
    throw new Error(`prefix-cache: the boundary at piece ${String(boundary)} stands before the system prompt and the ${
      String(floor - 1)} tools`);
  }
  if (boundary >= beforePieces.length || beforePieces[boundary] === afterPieces[boundary]) {
    throw new Error(`prefix-cache: the receipt stands at piece ${String(boundary)} in the after request but the before request carries the same piece`);
  }
  let bytes = 0;
  for (let index = 0; index < boundary; index += 1) {
    const left = beforePieces[index];
    const right = afterPieces[index];
    if (left !== right) {
      let at = 0;
      while (at < left!.length && at < right!.length && left![at] === right![at]) at += 1;
      throw new Error(`prefix-cache: piece ${String(index)} parts at byte ${String(bytes + at)} of the prefix (before ${JSON.stringify(
        left!.slice(at, at + 40))} after ${JSON.stringify(right!.slice(at, at + 40))})`);
    }
    bytes += left!.length;
  }
  return { boundary, bytes };
}

export function perturbPrefixByte(after: WireBody, pieceIndex: number): { readonly from: string; readonly to: string } {
  const block = (after.messages[0]?.content as unknown[] | undefined)?.[pieceIndex];
  if (block === null || typeof block !== 'object') {
    throw new Error('the perturb found no object block to edit in the after request');
  }
  const text = (block as { text?: unknown }).text;
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('the perturb found no text block to edit in the after request');
  }
  const from = text[0]!;
  const to = from === 'x' ? 'y' : 'x';
  (block as { text: string }).text = `${to}${text.slice(1)}`;
  return { from, to };
}

export function requestBytesOf(messages: readonly unknown[]): string {
  return `[${messages.map(canonicalPiece).join(',')}]`;
}

export function coldOnce(build: () => string): { readonly bytes: number } {
  const first = build();
  const second = build();
  if (first !== second) {
    let at = 0;
    while (at < first.length && at < second.length && first[at] === second[at]) at += 1;
    throw new Error(`cold-once: the request built twice from the same stored log parts at byte ${
      String(at)} (first ${JSON.stringify(first.slice(at, at + 40))} second ${
      JSON.stringify(second.slice(at, at + 40))})`);
  }
  return { bytes: first.length };
}

export function perturbRequestByte(body: string): {
  readonly at: number;
  readonly from: string;
  readonly to: string;
  readonly body: string;
} {
  const start = body.indexOf('"text":"');
  if (start === -1) throw new Error('the perturb found no text block in the built request');
  const at = start + 8;
  const from = body[at]!;
  const to = from === 'x' ? 'y' : 'x';
  return { at, from, to, body: `${body.slice(0, at)}${to}${body.slice(at + 1)}` };
}

