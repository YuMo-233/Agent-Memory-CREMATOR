import type { UnitId } from "../types/identity.js";
import type {
  PathCoverageFact, SessionSnapshot, ToolResultNode, TranscriptNode,
} from "../types/transcript.js";
import type { ProcessingUnit } from "./types.js";
import type { PathWrite } from "./writes.js";
import { pathWrites, writePathSpellings } from "./writes.js";


export interface InvalidatedUnit {
  readonly unit: ProcessingUnit;
  readonly nodeIndex: number;
  readonly readSpellings: readonly string[];
  readonly write: PathWrite;
}

export interface StaleMap {
  readonly pathKey: string;
  readonly write: PathWrite;
}

export interface Invalidation {
  readonly units: readonly InvalidatedUnit[];
  readonly byUnit: ReadonlyMap<UnitId, InvalidatedUnit>;
  readonly invalidatedNodeIds: ReadonlySet<string>;
  readonly staleMaps: readonly StaleMap[];
  readonly staleCoverage: readonly PathCoverageFact[];
}

export interface InvalidationInput {
  readonly snapshot: SessionSnapshot;
  readonly units: readonly ProcessingUnit[];
}

export function samePath(left: readonly string[], right: readonly string[]): boolean {
  const names = new Set(left);
  return right.some(value => names.has(value));
}

export function holdsFileBytes(node: ToolResultNode): boolean {
  return node.evidence.kind === "read"
    && node.evidence.paths.some(path => path.outcome === "hit");
}

export function hitSpellings(node: ToolResultNode): readonly string[] {
  const seen = new Set<string>();
  const spellings: string[] = [];
  for (const path of node.evidence.paths) {
    if (path.outcome !== "hit") continue;
    for (const value of [path.pathKey, path.displayPath]) {
      if (value.length === 0 || seen.has(value)) continue;
      seen.add(value);
      spellings.push(value);
    }
  }
  return spellings;
}

export function writtenAfterRead(
  node: ToolResultNode, index: number, nodes: readonly TranscriptNode[],
): boolean {
  if (!holdsFileBytes(node)) return false;
  const read = new Set(hitSpellings(node));
  if (read.size === 0) return false;
  for (let at = index + 1; at < nodes.length; at += 1) {
    const later = nodes[at];
    if (later === undefined || later.kind !== "tool-result") continue;
    for (const key of writePathSpellings(later)) if (read.has(key)) return true;
  }
  return false;
}

export function computeInvalidation(input: InvalidationInput): Invalidation {
  const writes = pathWrites(input.snapshot);
  const indexOf = new Map<string, number>();
  input.snapshot.nodes.forEach((node, index) => indexOf.set(node.id, index));
  const units: InvalidatedUnit[] = [];
  const byUnit = new Map<UnitId, InvalidatedUnit>();
  const invalidatedNodeIds = new Set<string>();
  for (const unit of input.units) {
    const nodeIndex = indexOf.get(unit.nodeId);
    const node = nodeIndex === undefined ? undefined : input.snapshot.nodes[nodeIndex];
    if (nodeIndex === undefined || node === undefined || node.kind !== "tool-result") continue;
    if (!holdsFileBytes(node)) continue;
    const readSpellings = hitSpellings(node);
    if (readSpellings.length === 0) continue;
    const write = writes.find(row => row.atIndex > nodeIndex && samePath([row.pathKey], readSpellings));
    if (write === undefined) continue;
    const row: InvalidatedUnit = { unit, nodeIndex, readSpellings, write };
    units.push(row);
    byUnit.set(unit.id, row);
    invalidatedNodeIds.add(unit.nodeId);
  }
  return {
    units, byUnit, invalidatedNodeIds,
    staleMaps: staleMapsOf(writes),
    staleCoverage: staleCoverageOf(input.snapshot, writes),
  };
}

export function withoutStaleCoverage(
  snapshot: SessionSnapshot, invalidation: Invalidation,
): SessionSnapshot {
  const stale = invalidation.staleCoverage;
  const rows = snapshot.pathCoverage;
  if (stale.length === 0 || rows === undefined || rows.length === 0) return snapshot;
  const drop = new Set(stale.map(row => row.pathKey));
  return { ...snapshot, pathCoverage: rows.filter(row => !drop.has(row.pathKey)) };
}

function staleMapsOf(writes: readonly PathWrite[]): readonly StaleMap[] {
  const seen = new Set<string>();
  const maps: StaleMap[] = [];
  for (const write of writes) {
    if (seen.has(write.pathKey)) continue;
    seen.add(write.pathKey);
    maps.push({ pathKey: write.pathKey, write });
  }
  return maps;
}

function staleCoverageOf(
  snapshot: SessionSnapshot, writes: readonly PathWrite[],
): readonly PathCoverageFact[] {
  const rows = snapshot.pathCoverage ?? [];
  if (rows.length === 0 || writes.length === 0) return [];
  const written = new Set<string>();
  for (const write of writes) written.add(write.pathKey);
  return rows.filter(row => written.has(row.pathKey));
}
