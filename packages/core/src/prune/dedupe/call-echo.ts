import type { NodeId } from "../../types/identity.js";
import type {
  MessageNode, ToolResultNode, TranscriptNode,
} from "../../types/transcript.js";
import type { ProcessingUnit } from "../../units/types.js";
import { canonicalManifestBytes, equalBytes, fromBytes } from "../../util/bytes.js";
import type {
  CallEchoFact, DedupeRefusal, DedupeRefusalReason, DedupeRemoval,
} from "./types.js";


export type CallEchoCheck =
  | { readonly kind: "not-subject" }
  | { readonly kind: "ok" }
  | { readonly kind: "refused"; readonly reason: DedupeRefusalReason };

export function readCallEcho(
  argumentsBytes: Uint8Array, resultBytes: Uint8Array,
): CallEchoCheck {
  const request = objectOf(argumentsBytes);
  const result = objectOf(resultBytes);
  const requestList = request === null ? undefined : request["todos"];
  const resultList = result === null ? undefined : result["todos"];
  const requestSubject = Array.isArray(requestList);
  const resultSubject = Array.isArray(resultList);
  if (!requestSubject && !resultSubject) return { kind: "not-subject" };
  if (request === null) return refused("call-echo-arguments-invalid");
  if (result === null) return refused("call-echo-result-invalid");
  if (!requestSubject) return refused("call-echo-request-list-absent");
  if (!resultSubject) return refused("call-echo-result-list-absent");
  if (!jsonEqual(requestList, resultList)) return refused("call-echo-list-differs");

  if (Object.hasOwn(result, "oldTodos")) {
    const oldTodos = result["oldTodos"];
    const empty = Array.isArray(oldTodos) && oldTodos.length === 0;
    if (!empty && !jsonEqual(oldTodos, requestList)) {
      return refused("call-echo-previous-state");
    }
  }

  for (const key of Object.keys(request)) {
    if (!Object.hasOwn(result, key)) return refused("call-echo-result-omits-arguments");
    if (!jsonEqual(request[key], result[key])) return refused("call-echo-result-differs");
  }
  for (const key of Object.keys(result)) {
    if (key === "oldTodos") continue;
    if (!Object.hasOwn(request, key)) return refused("call-echo-result-adds-state");
  }
  return { kind: "ok" };
}

export function planCallEcho(
  units: readonly ProcessingUnit[], nodes: readonly TranscriptNode[],
  removedNodeIds: ReadonlySet<NodeId> = new Set(),
): { readonly removals: readonly DedupeRemoval[]; readonly refusals: readonly DedupeRefusal[] } {
  const positions = nodePositions(nodes);
  const claimed = new Set<NodeId>();
  const removals: DedupeRemoval[] = [];
  const refusals: DedupeRefusal[] = [];
  for (const unit of units) {
    const index = positions.get(unit.nodeId);
    if (index === undefined) continue;
    const node = nodes[index];
    if (node === undefined || node.kind !== "tool-result") continue;
    if (claimed.has(node.id)) continue;

    const check = checkSubject(node);
    if (check.kind === "not-subject") continue;
    claimed.add(node.id);
    if (check.kind === "refused") {
      refusals.push({ unitId: unit.id, rule: "call-echo", reason: check.reason });
      continue;
    }
    if (!isWholeResult(unit, node)) {
      refusals.push({ unitId: unit.id, rule: "call-echo", reason: "call-echo-not-whole-result" });
      continue;
    }
    const request = liveRequest(nodes, index, node.callId, removedNodeIds);
    if (request === null) {
      refusals.push({ unitId: unit.id, rule: "call-echo", reason: "call-echo-request-not-live" });
      continue;
    }
    const fact: CallEchoFact = {
      kind: "call-echo", callId: node.callId, witnessIndex: request.index,
    };
    removals.push({
      unitId: unit.id,
      rule: "call-echo",
      proof: {
        rule: "call-echo",
        identityKey: node.callId,
        witnessNodeId: request.node.id,
        witnessUnitId: null,
        fact,
      },
    });
  }
  return { removals, refusals };
}

function checkSubject(node: ToolResultNode): CallEchoCheck {
  const argumentsBytes = node.callArguments;
  if (argumentsBytes === undefined) {
    return resultNamesTodos(node) ? refused("call-echo-arguments-absent") : { kind: "not-subject" };
  }
  return readCallEcho(argumentsBytes, node.bytes);
}

function resultNamesTodos(node: ToolResultNode): boolean {
  const result = objectOf(node.bytes);
  return result !== null && Array.isArray(result["todos"]);
}

function isWholeResult(unit: ProcessingUnit, node: ToolResultNode): boolean {
  return unit.span.byteRange.startByte === 0
    && unit.span.byteRange.endByteExclusive === node.bytes.length
    && unit.source.sha256 === node.sha256
    && unit.source.byteLength === node.byteLength;
}

function liveRequest(
  nodes: readonly TranscriptNode[], before: number, callId: string,
  removedNodeIds: ReadonlySet<NodeId>,
): { readonly node: MessageNode; readonly index: number } | null {
  for (let at = before - 1; at >= 0; at -= 1) {
    const node = nodes[at];
    if (node === undefined || node.kind !== "message" || node.role !== "assistant") continue;
    if (!node.toolCallIds.includes(callId)) continue;
    if (removedNodeIds.has(node.id)) continue;
    return { node, index: at };
  }
  return null;
}

function nodePositions(nodes: readonly TranscriptNode[]): ReadonlyMap<NodeId, number> {
  const positions = new Map<NodeId, number>();
  nodes.forEach((node, index) => {
    if (!positions.has(node.id)) positions.set(node.id, index);
  });
  return positions;
}

function refused(reason: DedupeRefusalReason): CallEchoCheck {
  return { kind: "refused", reason };
}

function objectOf(bytes: Uint8Array): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(fromBytes(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Readonly<Record<string, unknown>>) : null;
  } catch {
    return null;
  }
}

function jsonEqual(left: unknown, right: unknown): boolean {
  try {
    return equalBytes(canonicalManifestBytes(left), canonicalManifestBytes(right));
  } catch {
    return false;
  }
}
