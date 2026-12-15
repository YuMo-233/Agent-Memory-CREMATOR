
import type { ToolEvidence } from '@cremator/core';

export type OpencodeToolClass = ToolEvidence['kind'];

export const OPENCODE_TOOL_CLASSES: readonly OpencodeToolClass[] = Object.freeze([
  'read', 'search', 'glob', 'write', 'other',
]);

export type OpencodeToolTable = Readonly<Record<string, OpencodeToolClass>>;

export const DEFAULT_OPENCODE_TOOL_TABLE: OpencodeToolTable = Object.freeze({
  read: 'read',
  grep: 'search',
  glob: 'glob',
  write: 'write',
  list: 'other',
  bash: 'other',
  edit: 'other',
  patch: 'other',
  webfetch: 'other',
  task: 'other',
  todowrite: 'other',
  todoread: 'other',
});

export interface OpencodeClassifierOptions {
  readonly table?: OpencodeToolTable;
}

export type OpencodeToolClassifier = (toolName: string) => OpencodeToolClass;

function kindOf(name: string, kind: unknown): OpencodeToolClass {
  if (typeof kind !== 'string' || !(OPENCODE_TOOL_CLASSES as readonly string[]).includes(kind)) {
    throw new TypeError(
      `classifier table entry "${name}" names "${String(kind)}", which is not one of ${OPENCODE_TOOL_CLASSES.join(', ')}`,
    );
  }
  return kind as OpencodeToolClass;
}

export function createOpencodeToolClassifier(
  options: OpencodeClassifierOptions = {},
): OpencodeToolClassifier {
  const table = options.table ?? DEFAULT_OPENCODE_TOOL_TABLE;
  const kinds = new Map<string, OpencodeToolClass>();
  for (const [name, raw] of Object.entries(table)) {
    const key = name.toLowerCase();
    if (key.length === 0) throw new TypeError('classifier table entry has an empty tool id');
    const kind = kindOf(name, raw);
    const previous = kinds.get(key);
    if (previous !== undefined && previous !== kind) {
      throw new TypeError(
        `classifier table names "${key}" twice with different kinds: ${previous} and ${kind}`,
      );
    }
    kinds.set(key, kind);
  }
  return (toolName: string): OpencodeToolClass => {
    if (typeof toolName !== 'string') return 'other';
    return kinds.get(toolName.toLowerCase()) ?? 'other';
  };
}

export function classifyOpencodeTool(
  toolName: string,
  options: OpencodeClassifierOptions = {},
): OpencodeToolClass {
  return createOpencodeToolClassifier(options)(toolName);
}
