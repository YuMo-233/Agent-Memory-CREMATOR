import type { PathEvidence, SearchTarget, SourceRef, ToolEvidence } from '@cremator/core';

export interface DshPathObservation {
  readonly path: string;
  readonly pathKey?: string;
  readonly displayPath?: string;
  readonly title?: string | null;
  readonly lineCount?: number | null;
  readonly byteLength?: number | null;
  readonly matchCount?: number;
}

export interface DshResultFacts {
  readonly complete?: boolean;
  readonly failed?: boolean;
  readonly truncated?: boolean;
  readonly paths?: readonly DshPathObservation[];
}

export interface DshEvidenceInput {
  readonly toolName: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly target?: SearchTarget | null;
  readonly result?: DshResultFacts;
}

export type DshToolKind = ToolEvidence['kind'];

export function classifyDshTool(toolName: string): DshToolKind {
  switch (toolName.toLowerCase()) {
    case 'read': case 'read_file': case 'read-file': return 'read';
    case 'search': case 'grep': case 'rg': return 'search';
    case 'glob': return 'glob';
    case 'write': case 'edit': case 'apply_patch': case 'patch': return 'write';
    default: return 'other';
  }
}

function nonempty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function targetFor(item: DshEvidenceInput, kind: DshToolKind): SearchTarget | null {
  if (item.target !== undefined) {
    return item.target === null || nonempty(item.target.key) === null
      ? null : { ...item.target };
  }
  const label = nonempty(item.input?.['target'])
    ?? (kind === 'search' || kind === 'glob' ? nonempty(item.input?.['pattern']) : null)
    ?? (kind === 'write' ? nonempty(item.input?.['file_path'])
      ?? nonempty(item.input?.['filePath']) ?? nonempty(item.input?.['path']) : null);
  return label === null ? null : { key: label, label };
}

function count(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readCoverage(
  item: DshEvidenceInput, kind: DshToolKind,
): PathEvidence['coverage'] | undefined {
  if (kind !== 'read') return undefined;
  if (item.input?.['offset'] !== undefined || item.input?.['limit'] !== undefined) return 'partial';
  if (item.result?.truncated === true) return undefined;
  return 'full';
}

export function deriveToolEvidence(
  item: DshEvidenceInput, source: SourceRef, sourceRecallId: string | null = null,
): ToolEvidence {
  const kind = classifyDshTool(item.toolName);
  const target = targetFor(item, kind);
  const coverage = readCoverage(item, kind);
  const observed = new Map<string, DshPathObservation[]>();
  for (const path of item.result?.paths ?? []) {
    if (path.path.length === 0) continue;
    const key = nonempty(path.pathKey) ?? path.path;
    const group = observed.get(key) ?? [];
    group.push(path);
    observed.set(key, group);
  }
  const explicitPaths = item.input?.['paths'];
  const inputPaths: unknown[] = Array.isArray(explicitPaths) ? explicitPaths : [];
  const named = kind === 'write' ? [item.input?.['file_path']] : [];
  for (const path of [...named, item.input?.['path'], item.input?.['filePath'], ...inputPaths]) {
    const name = nonempty(path);
    if (name !== null && ![...observed.values()].some(group => group.some(value => value.path === name))) {
      observed.set(name, [{ path: name }]);
    }
  }
  const paths: PathEvidence[] = [...observed.entries()].map(([pathKey, group]) => {
    const path = group[0];
    if (path === undefined) throw new Error('Empty path observation group');
    const counts = group.map(value => count(value.matchCount));
    const lines = group.map(value => count(value.lineCount));
    let outcome: PathEvidence['outcome'] = 'unknown';
    if (kind !== 'other' && kind !== 'write' && item.result?.failed !== true) {
      const covered = kind === 'read' && lines.some(value => value !== null && value >= 1);
      if (covered || (target !== null && counts.some(value => value !== null && value > 0))) {
        outcome = 'hit';
      }
      if (kind !== 'read' && target !== null
        && counts.every(value => value === 0)
        && item.result?.complete === true && item.result.failed === false) outcome = 'miss';
    }
    return { pathKey, displayPath: nonempty(path.displayPath) ?? path.path,
      title: path.title ?? null, lineCount: count(path.lineCount),
      byteLength: count(path.byteLength), outcome,
      ...(outcome === 'hit' && coverage !== undefined ? { coverage } : {}) };
  });
  return { kind, target, paths, source: { ...source }, sourceRecallId,
    ...(item.result?.failed === true ? { failed: true } : {}) };
}
