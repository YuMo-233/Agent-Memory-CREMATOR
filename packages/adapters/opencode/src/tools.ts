
import type { NodeId, RecallId, RecallRecord, ToolSpec } from '@cremator/core';
import {
  RECALL_TOOL_DESCRIPTION, canonicalManifestBytes, normalizeRecallId, sha256Sync,
} from '@cremator/core';
import type {
  OpencodeToolContent, OpencodeToolContext, OpencodeToolDefinition,
} from './host.js';

const RECALL_TOOL_DESCRIPTION_OPENCODE = RECALL_TOOL_DESCRIPTION
  + ' One part returns the bytes the ledger archived for it, verbatim: for a tool-result unit'
  + ' that is the decoded tool-result text the unit was recorded under, and for a text or'
  + ' reasoning part it is that part\'s exact text. Several'
  + ' parts return one entry each in `parts`, and no field holds a joined body (`text` is null).';

export const OPENCODE_RECALL_MISSING_LINE = 'no stored copy';

export const OPENCODE_RECALL_TOOL_NAME = 'necromancy';

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value) as T;
}

export const OPENCODE_TOOL_SPECS: readonly ToolSpec[] = deepFreeze<readonly ToolSpec[]>([
  { name: 'necromancy',
    description: RECALL_TOOL_DESCRIPTION_OPENCODE,
    parameters: {
      type: 'object',
      properties: { id: { type: 'string',
        description: 'the necromancy id a marker or receipt names; a bare 64-character hex id is accepted too' } },
      required: ['id'], additionalProperties: false,
    } },
]);

export type OpencodeRecallEncoding = 'utf-8' | 'base64';

export interface OpencodeRecallPart {
  readonly nodeId: NodeId;
  readonly byteLength: number;
  readonly sha256: string;
  readonly encoding: OpencodeRecallEncoding;
  readonly text: string;
}

export interface OpencodeRecallOutput {
  readonly recallId: RecallId;
  readonly text: string | null;
  readonly byteLength: number;
  readonly parts: readonly OpencodeRecallPart[];
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function partAnswerText(
  bytes: Uint8Array,
): { readonly encoding: OpencodeRecallEncoding; readonly text: string } {
  try {
    return { encoding: 'utf-8', text: strictUtf8.decode(bytes) };
  } catch {
    return { encoding: 'base64', text: Buffer.from(bytes).toString('base64') };
  }
}

export function recallText(record: RecallRecord, expected: RecallId): OpencodeRecallOutput {
  const manifestSha = sha256Sync(canonicalManifestBytes(record.manifest));
  if (record.id !== expected || record.id !== `recall:sha256:${manifestSha}`
    || record.manifestSha256 !== manifestSha) {
    throw new Error('recall returned a record that is not the requested archive');
  }
  const parts = record.parts.map((part) => {
    const sha256 = sha256Sync(part.bytes);
    if (sha256 !== part.source.sha256 || part.bytes.length !== part.source.byteLength) {
      throw new Error('recall returned a part whose bytes do not match its archived source');
    }
    return { nodeId: part.source.nodeId,
      byteLength: part.bytes.length, sha256, ...partAnswerText(part.bytes) };
  });
  const single = parts.length === 1 ? parts[0] : undefined;
  const only = single !== undefined && single.encoding === 'utf-8' ? single.text : undefined;
  return { recallId: record.id, text: only ?? null,
    byteLength: parts.reduce((sum, part) => sum + part.byteLength, 0), parts };
}

export function recallOutputText(output: OpencodeRecallOutput): string {
  return output.text ?? JSON.stringify({ recallId: output.recallId, text: null,
    byteLength: output.byteLength, parts: output.parts });
}

export function recallCoverageNotice(
  kind: 'tier-2 fold' | 'tier-3 summary', recordId: string,
): string {
  return `[cremator-coverage v1] the unit this recall id names is inside the span a durable `
    + `${kind} covers (record ${recordId}). The archived bytes are returned unchanged; coverage `
    + `narrows the restorability guarantee, never the recall path.`;
}

export function recallAnswerContent(
  output: OpencodeRecallOutput, notice: string | null,
): string | readonly OpencodeToolContent[] {
  const body = recallOutputText(output);
  return notice === null ? body : [{ type: 'text', text: body }, { type: 'text', text: notice }];
}

export interface OpencodeToolSources {
  readonly recall: (id: RecallId, sessionId: string | null) => Promise<RecallRecord>;
  readonly coverageNotice?: (id: RecallId, sessionId: string | null) => string | null;
}

function contextSessionId(context: OpencodeToolContext | undefined): string | null {
  const id = context?.sessionID;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function recallIdArg(input: unknown): RecallId {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('recall expects an object with an id');
  }
  const id = (input as Record<string, unknown>)['id'];
  if (typeof id !== 'string' || id.length === 0) throw new Error('recall expects a non-empty id');
  return normalizeRecallId(id);
}

export function createOpencodeTool(sources: OpencodeToolSources): OpencodeToolDefinition {
  const recallSpec = OPENCODE_TOOL_SPECS.find(spec => spec.name === OPENCODE_RECALL_TOOL_NAME);
  if (recallSpec === undefined) throw new Error('The recall spec left the inventory');
  return Object.freeze({
    name: OPENCODE_RECALL_TOOL_NAME,
    description: recallSpec.description,
    input: deepFreeze(structuredClone(recallSpec.parameters)),
    options: Object.freeze({ codemode: false }),
    execute: async (input: unknown, context: OpencodeToolContext) => {
      const id = recallIdArg(input);
      const sessionId = contextSessionId(context);
      let record: RecallRecord;
      try {
        record = await sources.recall(id, sessionId);
      } catch {
        return { content: OPENCODE_RECALL_MISSING_LINE };
      }
      const output = recallText(record, id);
      const notice = sources.coverageNotice?.(id, sessionId) ?? null;
      return { content: recallAnswerContent(output, notice) };
    },
  });
}

export function opencodeToolSpecs(): readonly ToolSpec[] {
  return OPENCODE_TOOL_SPECS.map(spec => deepFreeze<ToolSpec>({
    ...spec, parameters: structuredClone(spec.parameters),
  }));
}
