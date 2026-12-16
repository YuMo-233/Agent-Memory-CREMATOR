import type { UnitId } from "../types/identity.js";
import { appliedEntriesAt, isTurn, normalizeDecisions, stableCompare } from "./removal.js";
import type {
  AppliedRemoval, Epoch, EpochCall, EpochDecision, EpochSameTurnGroup,
} from "./types.js";


function validateCalls(calls: readonly unknown[]): readonly EpochCall[] {
  if (!Array.isArray(calls)) throw new TypeError("calls must be an array of {callId, turnIndex}");
  const seen = new Set<string>();
  const timeline: EpochCall[] = [];
  let previousTurn = -1;
  calls.forEach((call: unknown, index: number) => {
    if (call === null || typeof call !== "object") {
      throw new TypeError(`calls[${index}] must be an object`);
    }
    const { callId, turnIndex } = call as Partial<EpochCall>;
    if (typeof callId !== "string" || callId.length === 0) {
      throw new TypeError(`calls[${index}].callId must be a non-empty string`);
    }
    if (!isTurn(turnIndex)) {
      throw new TypeError(`calls[${index}].turnIndex must be a non-negative safe integer`);
    }
    if (turnIndex < previousTurn) {
      throw new RangeError(
        `calls must ascend by turnIndex: calls[${index}] turn ${turnIndex} follows ${previousTurn}`);
    }
    if (seen.has(callId)) throw new RangeError(`duplicate callId ${callId}`);
    seen.add(callId);
    previousTurn = turnIndex;
    timeline.push({ callId, turnIndex });
  });
  return Object.freeze(timeline);
}

function sameTurnGroups(calls: readonly EpochCall[]): readonly EpochSameTurnGroup[] {
  const groups: { turnIndex: number; callIds: string[] }[] = [];
  for (const call of calls) {
    const group = groups[groups.length - 1];
    if (group !== undefined && group.turnIndex === call.turnIndex) {
      group.callIds.push(call.callId);
    } else {
      groups.push({ turnIndex: call.turnIndex, callIds: [call.callId] });
    }
  }
  return Object.freeze(groups.map(group => Object.freeze({
    turnIndex: group.turnIndex,
    callIds: Object.freeze([...group.callIds]),
  })));
}

interface EpochDraft {
  readonly epochIndex: number;
  readonly calls: EpochCall[];
  readonly applied: readonly AppliedRemoval[];
  readonly appliedSet: string;
  readonly previousUnits: ReadonlySet<UnitId>;
}

function firstCallOf(draft: EpochDraft): EpochCall {
  const call = draft.calls[0];
  if (call === undefined) throw new Error("epoch has no calls");
  return call;
}

function lastCallOf(draft: EpochDraft): EpochCall {
  const call = draft.calls[draft.calls.length - 1];
  if (call === undefined) throw new Error("epoch has no calls");
  return call;
}

function finishEpoch(draft: EpochDraft): Epoch {
  const first = firstCallOf(draft);
  const last = lastCallOf(draft);
  return Object.freeze({
    epochIndex: draft.epochIndex,
    firstCallId: first.callId,
    lastCallId: last.callId,
    firstTurnIndex: first.turnIndex,
    lastTurnIndex: last.turnIndex,
    callCount: draft.calls.length,
    callIds: Object.freeze(draft.calls.map(call => call.callId)),
    appliedRemovalSet: draft.appliedSet,
    basePrefixRequired: true,
    sameTurnGroups: sameTurnGroups(draft.calls),
    activatedUnitIds: Object.freeze(
      draft.applied.map(entry => entry.unitId)
        .filter(unitId => !draft.previousUnits.has(unitId))
        .sort(stableCompare),
    ),
  });
}

export function epochsFor(
  calls: readonly EpochCall[],
  decisions: readonly EpochDecision[] = [],
): readonly Epoch[] {
  const active = normalizeDecisions(decisions).filter(decision => decision.ranges.length > 0);
  const timeline = validateCalls(calls);
  if (timeline.length === 0) return Object.freeze([]);

  const epochs: Epoch[] = [];
  let draft: EpochDraft | null = null;
  let last: {
    turnIndex: number; applied: readonly AppliedRemoval[]; serialized: string;
  } | null = null;

  for (const call of timeline) {
    if (last === null || last.turnIndex !== call.turnIndex) {
      const applied = appliedEntriesAt(active, call.turnIndex);
      last = { turnIndex: call.turnIndex, applied, serialized: JSON.stringify(applied) };
    }
    const { applied, serialized } = last;
    if (draft === null || serialized !== draft.appliedSet) {
      if (draft !== null) epochs.push(finishEpoch(draft));
      draft = {
        epochIndex: epochs.length,
        calls: [],
        applied,
        appliedSet: serialized,
        previousUnits: draft === null
          ? new Set()
          : new Set(draft.applied.map(entry => entry.unitId)),
      };
    }
    draft.calls.push(call);
  }
  if (draft !== null) epochs.push(finishEpoch(draft));
  return Object.freeze(epochs);
}
