import type { NodeId } from "../types/identity.js";
import type { SessionSnapshot, ToolResultNode } from "../types/transcript.js";

export interface PathWrite {
  readonly pathKey: string;
  readonly atIndex: number;
  readonly atStep: number;
  readonly nodeId: NodeId;
}

export function writePathSpellings(node: ToolResultNode): readonly string[] {
  if (node.evidence.kind !== "write" || node.evidence.failed === true) return [];
  const seen = new Set<string>();
  const spellings: string[] = [];
  const add = (value: string): void => {
    if (value.length === 0 || seen.has(value)) return;
    seen.add(value);
    spellings.push(value);
  };
  for (const path of node.evidence.paths) {
    add(path.pathKey);
    add(path.displayPath);
  }
  const target = node.evidence.target;
  if (target !== null) add(target.key);
  return spellings;
}

export function pathWrites(snapshot: SessionSnapshot): readonly PathWrite[] {
  const writes: PathWrite[] = [];
  for (const [atIndex, node] of snapshot.nodes.entries()) {
    if (node.kind !== "tool-result" || node.evidence.kind !== "write") continue;
    for (const pathKey of writePathSpellings(node)) {
      writes.push({ pathKey, atIndex, atStep: node.stepOrdinal, nodeId: node.id });
    }
  }
  return writes;
}
