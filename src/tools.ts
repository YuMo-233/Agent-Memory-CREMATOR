import type {
  Disposable, ForgetRequest, NodeId, RecallId, RecallRecord, ToolSpec,
} from '@cremator/core';
import {
  RECALL_TOOL_DESCRIPTION, canonicalManifestBytes, normalizeRecallId, sha256Sync,
} from '@cremator/core';
import { readForgetArgs } from './forget-tool.js';
import type { DshForgetValue } from './forget-tool.js';

/**
 * The core copy names what the tool does; the adapter appends how to read an
 * answer with one part and with several, and how a part whose bytes are not
 * UTF-8 text still hands back exactly those bytes (ISSUE-1240). The core
 * literal stays first so the model-facing inventory owns the sentence it pins.
 */
const RECALL_TOOL_DESCRIPTION_DSH = RECALL_TOOL_DESCRIPTION
  + ' One part returns its exact bytes in `text`; several parts return one entry each in'
  + ' `parts`, and `text` is null. A part whose bytes are not UTF-8 text also leaves `text`'
  + ' null: its `encoding` says `base64` and its `text` is those exact stored bytes, base64.'
  // ADR-0084 decision 5: the tool's own description is the only place the model
  // learns what the tool is for, so it is also the place the exact call is
  // spelled. A tombstone or a removal marker prints an id, never a call; a
  // model that copies the marker's payload here gets its bytes back instead of
  // a host refusal (ISSUE-1278, ISSUE-874).
  + ' Call it as {"id":"<the id a tombstone or a removal marker names>"}. A removal'
  + ' marker\'s payload — {"cremator":"removed","v":1,"recall":"<id>"} — is accepted as'
  + ' it stands, and so is the bare 64-character hex id.';

/**
 * The recall tool's inventory name. One spelling, read by the spec that
 * advertises it and by the retention rule that never removes its answer
 * (ISSUE-519).
 */
export const DSH_RECALL_TOOL_NAME = 'necromancy';

/**
 * The whole answer a recall gives when this version holds no copy for the
 * asked id (ADR-0084 decision 4). Old-version ledgers are abandoned, so an old
 * id, an unknown id, a missing blob, a missing session directory and a failed
 * ledger open are all this one line: the step continues, nothing throws and
 * nothing retries.
 */
export const RECALL_MISSING_LINE = 'no stored copy';

/** The recall answer when nothing is stored: one line, never bytes. */
export interface DshRecallMissing {
  readonly recallId: null;
  readonly text: typeof RECALL_MISSING_LINE;
  readonly byteLength: 0;
  readonly parts: readonly [];
}

/** The one missing answer, built fresh so no caller mutates a shared value. */
export function recallMissing(): DshRecallMissing {
  return { recallId: null, text: RECALL_MISSING_LINE, byteLength: 0, parts: [] };
}

/**
 * The two additive tools the contract names (`ToolSpec`). Nothing here
 * replaces a native read (ADR-0007): `forget`/`recall` sit beside the host's
 * own tools.
 *
 * Both have execution paths (ISSUE-045 chunk D2 added the manual forget handler
 * behind the spec PRD §6.2 requires).
 *
 * The `forget` argument surface is the one the spec declares and no more: the
 * path the content came from and, optionally, the 1-based line ranges within
 * that result. There is no label argument — the receipt ships its floor line —
 * and no unit or node id, because the caller names content the way the
 * transcript spells it (PRD §6.2, `units/lookup.ts`).
 */
export const DSH_TOOL_SPECS: readonly ToolSpec[] = Object.freeze([
  { name: 'forget',
    description: 'marks listed content as not retained; give the path and line ranges. '
      + 'A necromancy id restores the exact original bytes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'the path the content came from' },
        ranges: { type: 'array', items: {
          type: 'object',
          properties: { startLine: { type: 'integer' }, endLine: { type: 'integer' } },
          required: ['startLine', 'endLine'], additionalProperties: false,
        } },
      },
      required: ['path'], additionalProperties: false,
    } },
  { name: DSH_RECALL_TOOL_NAME,
    description: RECALL_TOOL_DESCRIPTION_DSH,
    parameters: {
      type: 'object',
      // ISSUE-1278: the id is read under either name the product's own text
      // uses. A tombstone prints `necromancy <id>`, so `id` is the shipped
      // spelling; a removal marker writes the same id under `recall`. Neither
      // key is required and unknown keys are allowed, because the exception is
      // a model copying the marker wholesale: with `required: ['id']` and
      // `additionalProperties: false` the host refuses that payload before
      // `execute` ever sees it, which is the failure this leg measured six
      // times (ISSUE-874). A payload that names no id at all still answers the
      // one line `no stored copy` (ADR-0084 decision 4).
      properties: {
        id: { type: 'string',
          description: 'the necromancy id a marker or tombstone names; a bare 64-character hex id is accepted too' },
        recall: { type: 'string',
          description: "the same id under the name a removal marker writes it" },
      },
      additionalProperties: true,
    } },
]);

/**
 * One tool as the host receives it: the spec plus the function behind it. The
 * host's call context (its session identity, ISSUE-415) rides the optional
 * second argument and is passed through untouched; a host that supplies none
 * leaves the resolver to its own single-session fallback.
 */
export interface DshToolRegistration {
  readonly spec: ToolSpec;
  execute(args: unknown, context?: unknown):
    Promise<DshRecallOutput | DshRecallMissing | DshForgetValue>;
}

/** The host's additive registration seam: `ctx.tools.register` returns an unregister. */
export interface DshToolHost {
  register(tool: DshToolRegistration): () => void;
}

/**
 * What the adapter can already answer. Absent handlers mean an unregistered
 * tool. `forget` returns the request's outcome — a scheduled request or the
 * lookup's own refusal — and never applies a removal itself: a tool call runs
 * with its own assistant message still unanswered on the surface, where no
 * revert can be built (`forget-tool.ts` states the probe that proved it).
 */
export interface DshToolSources {
  readonly recall: (id: RecallId, context?: unknown) => Promise<RecallRecord>;
  /**
   * The durable record that proves this id's span is covered, or null when no
   * record does (ISSUE-1315, ADR-0095 decision 7). Read after the recall
   * resolved, and fail-open: a source that cannot answer leaves the recall
   * answer as it always was, because a coverage annotation must never turn a
   * stored copy into the one `no stored copy` line.
   */
  readonly covering?: (id: RecallId, context?: unknown) => DshRecallCovering | null;
  readonly forget?: (request: ForgetRequest, context?: unknown) => Promise<DshForgetValue>;
}

export interface DshRecallPart {
  readonly nodeId: NodeId;
  readonly byteLength: number;
  readonly sha256: string;
  /**
   * How `text` carries this part's stored bytes: `utf-8` is the bytes
   * themselves as text, `base64` is the bytes exactly, encoded, for a part
   * whose bytes are not UTF-8 text (a binary result, a UTF-16 file). Every
   * stored byte survives either way (ISSUE-1240).
   */
  readonly encoding: DshRecallEncoding;
  readonly text: string;
}

/** The two lossless readings a recall part's `text` can carry (ISSUE-1240). */
export type DshRecallEncoding = 'utf-8' | 'base64';

/**
 * The restored record, one part at a time. `parts` is the restore: each entry
 * carries that part's `nodeId`, `sha256`, `byteLength` and its exact bytes
 * (`encoding: 'utf-8'` when they are UTF-8 text, otherwise `encoding: 'base64'`
 * with the same bytes encoded), and no entry spans two parts. `text` repeats the
 * body when the record has exactly one part that is UTF-8 text and is `null`
 * otherwise, so nothing returned ever claims bytes no single part held
 * (ADR-0003), and no decoding ever spends a stored copy (ISSUE-1240).
 * `covering` names the durable fold or summary that has since shadowed the
 * unit's span (ISSUE-1315). It is absent when no record proves coverage, so an
 * uncovered answer is the same object it always was, and it is an annotation
 * beside the bytes, never a replacement for them.
 */
export interface DshRecallOutput {
  readonly recallId: RecallId;
  readonly text: string | null;
  readonly byteLength: number;
  readonly parts: readonly DshRecallPart[];
  readonly covering?: DshRecallCovering;
}

/**
 * The durable record that proves a recalled unit's span is covered, or the
 * answer that no record does (ADR-0095 decision 7). The kind names which rung
 * of the ladder shadowed the span, and `recordId` is the id the covering record
 * itself carries: a tier-2 fold's compaction id, or the part of the
 * `cremator-summary` replacement a tier-3 summary wrote. A covered recall still
 * answers its archived bytes byte-exact; coverage only narrows the
 * restorability guarantee, so the notice is an annotation and never replaces
 * the bytes (ADR-0012 decision 2).
 */
export interface DshRecallCovering {
  readonly kind: 'tier-2 fold' | 'tier-3 summary';
  readonly recordId: string;
}

/** The one strict UTF-8 reader: it throws instead of substituting a character. */
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * One part's bytes as the answer carries them, byte-exact either way. UTF-8
 * text rides as itself; anything else rides as base64, so a binary part, a
 * UTF-16 file or a broken sequence is restored instead of being answered as a
 * missing copy (ISSUE-1240). `ignoreBOM` keeps a leading U+FEFF in the text, so
 * the UTF-8 reading re-encodes to the same bytes.
 */
function restoredText(bytes: Uint8Array): { readonly encoding: DshRecallEncoding;
  readonly text: string } {
  try {
    return { encoding: 'utf-8', text: utf8.decode(bytes) };
  } catch {
    return { encoding: 'base64', text: Buffer.from(bytes).toString('base64') };
  }
}

/**
 * Delegates verification to the core recall API (`ledger.recall` proves the
 * manifest hash, every body and every removed range) and only checks that the
 * record it received is the one asked for. Nothing here throws on the bytes:
 * UTF-8 is read strictly and any other bytes are carried as base64, so a model
 * never reads a replacement character and never loses a stored copy
 * (ISSUE-1240).
 *
 * `covering` is the caller's durable proof, or null for an uncovered recall
 * (ISSUE-1315, ADR-0095 decision 7). It rides the answer as a field and never
 * changes the restored bytes or their encoding, and a null proof adds no field
 * at all, so an uncovered recall answers exactly what it answered before.
 */
export function recallText(record: RecallRecord, expected: RecallId,
  covering: DshRecallCovering | null = null): DshRecallOutput {
  const manifestSha = sha256Sync(canonicalManifestBytes(record.manifest));
  if (record.id !== expected || record.id !== `recall:sha256:${manifestSha}`
    || record.manifestSha256 !== manifestSha) {
    throw new Error('recall returned a record that is not the requested archive');
  }
  const parts = record.parts.map(part => ({ nodeId: part.source.nodeId,
    byteLength: part.bytes.length, sha256: part.source.sha256, ...restoredText(part.bytes) }));
  // Restore per part: each entry's text is one part's archived bytes. A join
  // would hand back bytes that belong to no single part, so `text` is only
  // populated when there is exactly one body to name, and that body is text.
  const single = parts.length === 1 ? parts[0] : undefined;
  const only = single !== undefined && single.encoding === 'utf-8' ? single.text : undefined;
  return { recallId: record.id, text: only ?? null,
    byteLength: parts.reduce((sum, part) => sum + part.byteLength, 0), parts,
    ...(covering === null ? {} : { covering }) };
}

/**
 * The stated id in its one canonical spelling. The model may write the receipt
 * form, `sha256:<hex>`, or the bare hex; core's reader accepts exactly those
 * three and refuses every other spelling with the ledger's own `not-found`.
 */
function recallIdArg(args: unknown): RecallId {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('recall expects an object with an id');
  }
  const fields = args as Record<string, unknown>;
  // ISSUE-1278: two names for one thing. A tombstone prints the id after the
  // tool's name, so the shipped key is `id`; a removal marker writes the same
  // id under `recall`. Reading both costs nothing and stops a copied marker
  // from being answered as if the model had asked for something else.
  const stated = fields['id'] ?? fields['recall'];
  if (typeof stated !== 'string' || stated.length === 0) {
    throw new Error('recall expects a non-empty id (or the marker key recall)');
  }
  return normalizeRecallId(stated);
}

/**
 * The recall registration on its own, so a mount can register it apart from
 * `forget`; the inventory carries both from mount in every session (ADR-0084
 * decision 5, owner ruling 2026-12-07). `execute`
 * never throws: every failure of the read — an invalid id, an unknown id, a
 * missing blob, a missing ledger directory, a failed open, a closing mount —
 * is the one `no stored copy` answer, and the step continues. That list is the
 * record's own and stays closed (ADR-0084 decision 4); bytes that cannot be
 * read as UTF-8 are not on it, because such a copy is stored intact and is
 * answered exactly (ISSUE-1240).
 */
export function createDshRecallTool(sources: DshToolSources): DshToolRegistration {
  const spec = DSH_TOOL_SPECS.find(candidate => candidate.name === DSH_RECALL_TOOL_NAME);
  if (spec === undefined) throw new Error('The recall spec left the inventory');
  return { spec,
    execute: async (args, context) => {
      try {
        const id = recallIdArg(args);
        const record = await sources.recall(id, context);
        // ISSUE-1315: coverage is an annotation, so its read is fail-open. A
        // source that throws or names no record leaves the answer exactly as it
        // was before this leg existed (ADR-0095 decision 7).
        let covering: DshRecallCovering | null = null;
        try {
          covering = sources.covering?.(id, context) ?? null;
        } catch {
          covering = null;
        }
        return recallText(record, id, covering);
      } catch {
        // ADR-0084 decision 4: every failure of the read — an invalid id, an
        // unknown id, a missing blob, a missing ledger directory, a failed
        // open, a closing mount, no live session, an ambiguous call — is the
        // one line, so the step continues and nothing throws, retries or blocks.
        return recallMissing();
      }
    } };
}

/**
 * The registrations the supplied sources can honour, in spec order. `recall` is
 * always present; `forget` joins it only when a handler was supplied, so a host
 * that wires no manual-forget path never offers the tool.
 */
export function createDshTools(sources: DshToolSources): readonly DshToolRegistration[] {
  const forget = sources.forget;
  const forgetSpec = DSH_TOOL_SPECS.find(spec => spec.name === 'forget');
  if (forget !== undefined && forgetSpec === undefined) {
    throw new Error('The forget spec left the inventory');
  }
  return [
    ...(forget === undefined || forgetSpec === undefined ? [] : [{ spec: forgetSpec,
      execute: async (args: unknown, context?: unknown): Promise<DshForgetValue> =>
        forget(readForgetArgs(args), context) }]),
    createDshRecallTool(sources),
  ];
}

function unregisterAll(undo: (() => void)[]): void {
  let failed = false;
  let firstError: unknown;
  for (const unregister of undo.reverse()) {
    try {
      unregister();
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  if (failed) throw firstError;
}

/**
 * Register additively and return one disposable for the whole set. Registration
 * order follows `createDshTools`; disposal unregisters in reverse.
 */
export function registerDshTools(
  host: DshToolHost, tools: readonly DshToolRegistration[],
): Disposable {
  const undo: (() => void)[] = [];
  try {
    for (const tool of tools) undo.push(host.register(tool));
  } catch (error) {
    try {
      unregisterAll(undo);
    } catch {
      // The registration error is the cause of this rollback and remains primary.
    }
    throw error;
  }
  let disposed = false;
  return { dispose: () => {
    if (disposed) return;
    disposed = true;
    unregisterAll(undo);
  } };
}

/** The specs the contract declares, in a stable order, for adapters to advertise. */
export function dshToolSpecs(): readonly ToolSpec[] {
  return DSH_TOOL_SPECS.map(spec => ({ ...spec, parameters: structuredClone(spec.parameters) }));
}