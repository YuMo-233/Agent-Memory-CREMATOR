import type { TranscriptNode } from "../../types/transcript.js";


export function readPathKey(node: TranscriptNode): string | null {
  if (node.kind !== "tool-result" || node.evidence.kind !== "read") return null;
  const target = node.evidence.target;
  if (target === null) return null;
  return target.key.length === 0 ? null : target.key;
}
