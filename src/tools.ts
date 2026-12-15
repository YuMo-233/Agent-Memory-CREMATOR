import type {
  Disposable, ForgetRequest, NodeId, RecallId, RecallRecord, ToolSpec,
} from '@cremator/core';
import {
  RECALL_TOOL_DESCRIPTION, canonicalManifestBytes, normalizeRecallId, sha256Sync,
} from '@cremator/core';
import { readForgetArgs } from './forget-tool.js';
import type { DshForgetValue } from './forget-tool.js';

const RECALL_TOOL_DESCRIPTION_DSH = RECALL_TOOL_DESCRIPTION
  + ' One part returns its exact bytes in `text`; several parts return one entry each in'
  + ' `parts`, and `text` is null. A part whose bytes are not UTF-8 text also leaves `text`'
  + ' null: its `encoding` says `base64` and its `text` is those exact stored bytes, base64.'
  + ' Call it as {"id":"<the id a tombstone or a removal marker names>"}. A removal'
  + ' marker\'s payload — {"cremator":"removed","v":1,"recall":"<id>"} — is accepted as'
  + ' it stands, and so is the bare 64-character hex id.';

export const DSH_RECALL_TOOL_NAME = 'necromancy';

export const RECALL_MISSING_LINE = 'no stored copy';

export interface DshRecallMissing {
  readonly recallId: null;
  readonly text: typeof RECALL_MISSING_LINE;
  readonly byteLength: 0;
  readonly parts: readonly [];
}

export function recallMissing(): DshRecallMissing {
  return { recallId: null, text: RECALL_MISSING_LINE, byteLength: 0, parts: [] };
}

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
      properties: {
        id: { type: 'string',
          description: 'the necromancy id a marker or tombstone names; a bare 64-character hex id is accepted too' },
        recall: { type: 'string',
          description: "the same id under the name a removal marker writes it" },
      },
      additionalProperties: true,
    } },
]);

export interface DshToolRegistration {
  readonly spec: ToolSpec;
  execute(args: unknown, context?: unknown):
    Promise<DshRecallOutput | DshRecallMissing | DshForgetValue>;
}

export interface DshToolHost {
  register(tool: DshToolRegistration): () => void;
}

export interface DshToolSources {
  readonly recall: (id: RecallId, context?: unknown) => Promise<RecallRecord>;
  readonly covering?: (id: RecallId, context?: unknown) => DshRecallCovering | null;
  readonly forget?: (request: ForgetRequest, context?: unknown) => Promise<DshForgetValue>;
}

export interface DshRecallPart {
  readonly nodeId: NodeId;
  readonly byteLength: number;
  readonly sha256: string;
  readonly encoding: DshRecallEncoding;
  readonly text: string;
}

export type DshRecallEncoding = 'utf-8' | 'base64';

export interface DshRecallOutput {
  readonly recallId: RecallId;
  readonly text: string | null;
  readonly byteLength: number;
  readonly parts: readonly DshRecallPart[];
  readonly covering?: DshRecallCovering;
}

export interface DshRecallCovering {
  readonly kind: 'tier-2 fold' | 'tier-3 summary';
  readonly recordId: string;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function restoredText(bytes: Uint8Array): { readonly encoding: DshRecallEncoding;
  readonly text: string } {
  try {
    return { encoding: 'utf-8', text: utf8.decode(bytes) };
  } catch {
    return { encoding: 'base64', text: Buffer.from(bytes).toString('base64') };
  }
}

export function recallText(record: RecallRecord, expected: RecallId,
  covering: DshRecallCovering | null = null): DshRecallOutput {
  const manifestSha = sha256Sync(canonicalManifestBytes(record.manifest));
  if (record.id !== expected || record.id !== `recall:sha256:${manifestSha}`
    || record.manifestSha256 !== manifestSha) {
    throw new Error('recall returned a record that is not the requested archive');
  }
  const parts = record.parts.map(part => ({ nodeId: part.source.nodeId,
    byteLength: part.bytes.length, sha256: part.source.sha256, ...restoredText(part.bytes) }));
  const single = parts.length === 1 ? parts[0] : undefined;
  const only = single !== undefined && single.encoding === 'utf-8' ? single.text : undefined;
  return { recallId: record.id, text: only ?? null,
    byteLength: parts.reduce((sum, part) => sum + part.byteLength, 0), parts,
    ...(covering === null ? {} : { covering }) };
}

function recallIdArg(args: unknown): RecallId {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('recall expects an object with an id');
  }
  const fields = args as Record<string, unknown>;
  const stated = fields['id'] ?? fields['recall'];
  if (typeof stated !== 'string' || stated.length === 0) {
    throw new Error('recall expects a non-empty id (or the marker key recall)');
  }
  return normalizeRecallId(stated);
}

export function createDshRecallTool(sources: DshToolSources): DshToolRegistration {
  const spec = DSH_TOOL_SPECS.find(candidate => candidate.name === DSH_RECALL_TOOL_NAME);
  if (spec === undefined) throw new Error('The recall spec left the inventory');
  return { spec,
    execute: async (args, context) => {
      try {
        const id = recallIdArg(args);
        const record = await sources.recall(id, context);
        let covering: DshRecallCovering | null = null;
        try {
          covering = sources.covering?.(id, context) ?? null;
        } catch {
          covering = null;
        }
        return recallText(record, id, covering);
      } catch {
        return recallMissing();
      }
    } };
}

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

export function dshToolSpecs(): readonly ToolSpec[] {
  return DSH_TOOL_SPECS.map(spec => ({ ...spec, parameters: structuredClone(spec.parameters) }));
}