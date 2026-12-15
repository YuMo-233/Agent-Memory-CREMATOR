
import type { UnitId } from '@cremator/core';
import { receiptLine, sha256Sync, toBytes } from '@cremator/core';
import type {
  OpencodeContentPart, OpencodeMessage, OpencodeToolCallPart,
} from './host.js';
import { opencodeMessageKey, opencodeReasoningNodeId } from './snapshot.js';
import type { PendingWindowUnit, WindowUnitAddress } from './window-state.js';

export const OPENCODE_ARGUMENTS_RECEIPT_FIELD = 'racoonsReceipt';

export interface WindowUnitRemoval {
  readonly unit: PendingWindowUnit;
  readonly label: string | null;
}

export interface WindowUnitRemovalOptions {
  readonly sessionId: string;
  readonly reasoningRouteRefused?: boolean;
}

export type WindowUnitRemovalOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'no-longer-visible' }
  | { readonly kind: 'unit-changed' }
  | { readonly kind: 'reasoning-route-required' };

export interface WindowUnitRemovalResult {
  readonly messages: readonly OpencodeMessage[];
  readonly outcomes: ReadonlyMap<UnitId, WindowUnitRemovalOutcome>;
}

type ArgumentsUnit = PendingWindowUnit & {
  readonly kind: 'tool-call-arguments';
  readonly address: Extract<WindowUnitAddress, { kind: 'tool-call-arguments' }>;
};

type ReasoningUnit = PendingWindowUnit & {
  readonly kind: 'assistant-reasoning';
  readonly address: Extract<WindowUnitAddress, { kind: 'assistant-reasoning' }>;
};

function isArgumentsUnit(unit: PendingWindowUnit): unit is ArgumentsUnit {
  return unit.kind === 'tool-call-arguments' && unit.address.kind === 'tool-call-arguments';
}

function isReasoningUnit(unit: PendingWindowUnit): unit is ReasoningUnit {
  return unit.kind === 'assistant-reasoning' && unit.address.kind === 'assistant-reasoning';
}

function isToolCallPart(part: OpencodeContentPart): part is OpencodeToolCallPart {
  return part.type === 'tool-call' && typeof part['id'] === 'string' && part['id'].length > 0;
}

function argumentsBytes(call: OpencodeToolCallPart): Uint8Array {
  return toBytes(JSON.stringify(call['input']) ?? '');
}

function withPartReplaced(
  messages: readonly OpencodeMessage[], messageIndex: number, partIndex: number,
  part: OpencodeContentPart,
): readonly OpencodeMessage[] {
  return messages.map((message, index) => index !== messageIndex ? message : {
    ...message,
    content: message.content.map((item, at) => at === partIndex ? part : item),
  });
}

function applyArgumentsRemoval(
  messages: readonly OpencodeMessage[], unit: ArgumentsUnit, label: string | null,
): { messages: readonly OpencodeMessage[]; outcome: WindowUnitRemovalOutcome } {
  const callId = unit.address.callId;
  let site: { messageIndex: number; partIndex: number; call: OpencodeToolCallPart } | null = null;
  outer:
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const content = messages[messageIndex]?.content ?? [];
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex];
      if (part !== undefined && isToolCallPart(part) && part.id === callId) {
        site = { messageIndex, partIndex, call: part };
        break outer;
      }
    }
  }
  if (site === null) return { messages, outcome: { kind: 'no-longer-visible' } };
  if (sha256Sync(argumentsBytes(site.call)) !== unit.sha256) {
    return { messages, outcome: { kind: 'unit-changed' } };
  }
  const line = receiptLine({
    path: site.call.name, ranges: [], label, recallId: unit.recallId,
  });
  const marker: Record<string, unknown> = { [OPENCODE_ARGUMENTS_RECEIPT_FIELD]: line };
  return {
    messages: withPartReplaced(messages, site.messageIndex, site.partIndex,
      { ...site.call, input: marker }),
    outcome: { kind: 'applied' },
  };
}

function applyReasoningRemoval(
  messages: readonly OpencodeMessage[], unit: ReasoningUnit, sessionId: string,
): { messages: readonly OpencodeMessage[]; outcome: WindowUnitRemovalOutcome } {
  let messageIndex = -1;
  let message: OpencodeMessage | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const candidate = messages[index];
    if (candidate === undefined || candidate.role !== 'assistant') continue;
    if (opencodeReasoningNodeId(sessionId, opencodeMessageKey(candidate, index)) === unit.nodeId) {
      messageIndex = index;
      message = candidate;
      break;
    }
  }
  if (message === undefined) return { messages, outcome: { kind: 'no-longer-visible' } };
  const content = message.content;
  const ordinals = unit.address.blockOrdinals;
  const texts: string[] = [];
  for (const ordinal of ordinals) {
    const part = content[ordinal];
    if (part === undefined || part.type !== 'reasoning' || typeof part['text'] !== 'string') {
      return { messages, outcome: { kind: 'no-longer-visible' } };
    }
    texts.push(part['text']);
  }
  if (sha256Sync(toBytes(texts.join('\n'))) !== unit.sha256) {
    return { messages, outcome: { kind: 'unit-changed' } };
  }
  const dropped = new Set(ordinals);
  return {
    messages: messages.map((entry, index) => index !== messageIndex ? entry : {
      ...message,
      content: content.filter((_, at) => !dropped.has(at)),
    }),
    outcome: { kind: 'applied' },
  };
}

export function applyWindowUnitRemovals(
  messages: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  options: WindowUnitRemovalOptions,
): WindowUnitRemovalResult {
  let current = messages;
  const outcomes = new Map<UnitId, WindowUnitRemovalOutcome>();
  for (const removal of removals) {
    const unit = removal.unit;
    let applied: { messages: readonly OpencodeMessage[]; outcome: WindowUnitRemovalOutcome };
    if (options.reasoningRouteRefused === true && unit.kind === 'assistant-reasoning') {
      applied = { messages: current, outcome: { kind: 'reasoning-route-required' } };
    } else if (isArgumentsUnit(unit)) {
      applied = applyArgumentsRemoval(current, unit, removal.label);
    } else if (isReasoningUnit(unit)) {
      applied = applyReasoningRemoval(current, unit, options.sessionId);
    } else {
      applied = { messages: current, outcome: { kind: 'unit-changed' } };
    }
    current = applied.messages;
    outcomes.set(unit.unitId, applied.outcome);
  }
  return { messages: current, outcomes };
}
