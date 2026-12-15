import { equalBytes } from "../util/bytes.js";
import { planProofs } from "./proofs.js";
import type { ProofSubject } from "./proofs.js";
import type { Rule, RuleContext, RulePlan } from "./types.js";

export class SupersededReadRule implements Rule {
  readonly id = "superseded-read" as const;

  plan(context: RuleContext): RulePlan | null {
    return planProofs(context, this.id, subject => rereadLater(context, subject));
  }
}

function rereadLater(context: RuleContext, subject: ProofSubject): boolean {
  const target = subject.node.evidence.target;
  if (target === null || target.key.length === 0) return false;
  const { startByte, endByteExclusive } = subject.unit.span.byteRange;
  const removed = subject.node.bytes.slice(startByte, endByteExclusive);
  if (removed.length === 0) return false;
  const reserved = new Set(context.reservedNodeIds);
  const nodes = context.snapshot.nodes;
  for (let at = subject.index + 1; at < nodes.length; at += 1) {
    const later = nodes[at];
    if (later === undefined || later.kind !== "tool-result" || later.evidence.kind !== "read") {
      continue;
    }
    if (reserved.has(later.id)) continue;
    const other = later.evidence.target;
    if (other === null || other.key !== target.key) continue;
    if (endByteExclusive > later.bytes.length) continue;
    if (equalBytes(later.bytes.slice(startByte, endByteExclusive), removed)) return true;
  }
  return false;
}
