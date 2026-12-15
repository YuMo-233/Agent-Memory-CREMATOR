import type {
  EventId, ForgetRequest, LineRange, SessionId, SessionSnapshot, UnitId,
} from '@cremator/core';
import { canonicalBytesWithByteArrays, resolveForget, sha256Sync } from '@cremator/core';
import type { DshTranscriptItem } from './envelope.js';
import { dshRetentionOf } from './retention.js';
import type { DshRetentionCode, DshRetentionVerdict } from './retention.js';

export interface DshForgetScheduled {
  readonly status: 'scheduled';
  readonly eventId: EventId;
  readonly unitId: UnitId;
  readonly request: ForgetRequest;
  readonly ranges: readonly LineRange[];
}

export interface DshForgetRefusal {
  readonly status: 'refused';
  readonly code: 'unresolved-request' | 'unsupported-capability' | DshRetentionCode;
  readonly reason: 'malformed-request' | 'absent' | 'ambiguous' | 'no-revert-seam'
    | 'not-durable' | 'retained';
  readonly detail: string;
}

export type DshForgetDecision = DshForgetScheduled | DshForgetRefusal;

export function readForgetArgs(args: unknown): ForgetRequest {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('forget expects an object with a path');
  }
  const record = args as Record<string, unknown>;
  const path = record['path'];
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new Error('forget expects a non-empty path');
  }
  const raw = record['ranges'];
  if (raw === undefined) return { source: path, ranges: [], label: null };
  if (!Array.isArray(raw)) throw new Error('forget expects ranges to be a list of line ranges');
  const ranges: LineRange[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('forget expects each range to be an object with startLine and endLine');
    }
    const range = entry as Record<string, unknown>;
    const startLine = range['startLine'], endLine = range['endLine'];
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) {
      throw new Error('forget expects integer startLine and endLine');
    }
    if ((startLine as number) < 1 || (endLine as number) < (startLine as number)) {
      throw new Error('forget expects 1-based ranges with endLine at or after startLine');
    }
    ranges.push({ startLine: startLine as number, endLineInclusive: endLine as number });
  }
  return { source: path, ranges, label: null };
}

export function decideForget(input: {
  readonly snapshot: SessionSnapshot;
  readonly sessionId: SessionId;
  readonly request: ForgetRequest;
  readonly live: readonly DshTranscriptItem[];
}): DshForgetDecision {
  const resolution = resolveForget({
    snapshot: input.snapshot, sessionId: input.sessionId, request: input.request,
  });
  if (resolution.status === 'refused') {
    return { status: 'refused', code: 'unresolved-request',
      reason: resolution.reason, detail: resolution.detail };
  }
  const retention = dshRetentionOf(resolution.unit.nodeId, input.live);
  if (retention !== null) return retentionRefusal(retention);
  return { status: 'scheduled', unitId: resolution.unit.id,
    eventId: forgetEventId(input.sessionId, resolution.unit.id, input.request),
    request: { ...input.request,
      ranges: input.request.ranges.map(range => ({ ...range })) },
    ranges: input.request.ranges.map(range => ({ ...range })) };
}

export function retentionRefusal(verdict: DshRetentionVerdict): DshForgetRefusal {
  return { status: 'refused', code: verdict.code, reason: 'retained',
    detail: verdict.code === 'receipt-text-retained'
      ? 'the unit is the tombstone the product wrote for an earlier removal; a tombstone is the'
        + " product's own record, not content"
      : "the unit's exact result text is contained in the live result "
        + `${String(verdict.containedInNodeId)}` };
}
export function forgetEventId(
  sessionId: SessionId, unitId: UnitId, request: ForgetRequest,
): EventId {
  const digest = sha256Sync(canonicalBytesWithByteArrays({
    sessionId, unitId, source: request.source, ranges: request.ranges,
  }));
  return `dsh:${sessionId}:forget:${digest}`;
}

export function forgetUnavailable(): DshForgetRefusal {
  return { status: 'refused', code: 'unsupported-capability', reason: 'no-revert-seam',
    detail: 'A manual forget requires the programmatic revert seam' };
}

export function forgetNotDurable(): DshForgetRefusal {
  return { status: 'refused', code: 'unsupported-capability', reason: 'not-durable',
    detail: 'the removal could not be made durable, so nothing was scheduled' };
}

export type DshForgetValue =
  | {
      readonly status: 'scheduled';
      readonly path: string;
      readonly ranges: readonly { readonly startLine: number; readonly endLine: number }[];
    }
  | {
      readonly status: 'refused';
      readonly code: 'unresolved-request' | 'unsupported-capability' | DshRetentionCode;
      readonly reason: 'malformed-request' | 'absent' | 'ambiguous' | 'no-revert-seam'
        | 'not-durable' | 'retained';
      readonly detail: string;
    };

export function forgetAnswer(decision: DshForgetDecision): DshForgetValue {
  if (decision.status === 'refused') {
    return { status: 'refused', code: decision.code, reason: decision.reason,
      detail: decision.detail };
  }
  return { status: 'scheduled', path: decision.request.source,
    ranges: decision.ranges.map(range => ({ startLine: range.startLine,
      endLine: range.endLineInclusive })) };
}

export function forgetAnswerText(value: unknown): string {
  if (typeof value !== 'object' || value === null) return 'forget answered no outcome';
  const record = value as Record<string, unknown>;
  if (record['status'] === 'refused') {
    const code = typeof record['code'] === 'string' ? record['code'] : 'unresolved-request';
    const reason = typeof record['reason'] === 'string' ? record['reason'] : 'refused';
    const detail = typeof record['detail'] === 'string' ? record['detail'] : '';
    return `forget refused (${code}: ${reason}): ${detail}`;
  }
  if (record['status'] !== 'scheduled') return 'forget answered no outcome';
  const path = typeof record['path'] === 'string' ? record['path'] : '';
  const ranges = Array.isArray(record['ranges']) ? record['ranges'] : [];
  const span = ranges.length === 0 ? '' : ` lines ${ranges.map(range => {
    const item = range as { startLine?: unknown; endLine?: unknown };
    return `${String(item.startLine)}–${String(item.endLine)}`;
  }).join(', ')}`;
  return `forget scheduled for ${path}${span}: the removal applies at the next step boundary`
    + ' if the guard approves it, and its tombstone then names the recall id.';
}
