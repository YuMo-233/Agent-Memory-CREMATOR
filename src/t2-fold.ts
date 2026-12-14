/**
 * Tier-2 (T2) context folder for dsh sessions: walks a shadowed surface span
 * chronologically, keeping reasoning, user messages, prior folded blocks,
 * unpruned skill outputs, content T1 kept whole (ADR-0101), and a one-line
 * action log of the rest (recovering ADR-0085 stripped arguments from copy
 * origins or log `tool/call` rows).
 */

import { renderFoldedContext } from '@cremator/core';
import type { FoldItem } from '@cremator/core';
import { resolvedOriginSeq } from './rebuild-plan.js';
import { isReceiptShapeText } from './receipt-shape.js';
import type { TieredCutSession } from './tiered-cut.js';

export interface TieredFoldSession extends TieredCutSession {
  readonly length?: number;
  readonly seq?: number;
  /**
   * The host session id. ADR-0101's keep lookup builds a node id from it
   * (`dsh:<sessionId>:result:<callId>`, `dsh:<sessionId>:arguments:<callId>`),
   * so a fake without one carries no kept content.
   */
  readonly id?: string;
}

export interface FoldCounts {
  readonly reasoning: number;
  readonly user: number;
  readonly skill: number;
  readonly folded: number;
  readonly kept: number;
  readonly action: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n\t\u2028\u2029]+/gu, ' ').trim();
}

function stringField(
  args: Record<string, unknown>,
  ...keys: readonly string[]
): string | null {
  for (const key of keys) {
    const raw = args[key];
    if (typeof raw === 'string') {
      const cleaned = oneLine(raw);
      if (cleaned.length > 0) return cleaned;
    }
  }
  return null;
}

function firstPatchPath(patchText: string): string | null {
  const codexMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/mu.exec(patchText);
  if (codexMatch?.[1] !== undefined) {
    const cleaned = oneLine(codexMatch[1]);
    if (cleaned.length > 0) return cleaned;
  }
  for (const line of patchText.split(/\r?\n/u)) {
    const plusMatch = /^\+\+\+\s+(?:b\/)?(.+)$/u.exec(line);
    if (plusMatch?.[1] !== undefined) {
      const candidate = oneLine(plusMatch[1]);
      if (candidate.length > 0 && candidate !== '/dev/null') return candidate;
    }
  }
  for (const line of patchText.split(/\r?\n/u)) {
    const minusMatch = /^---\s+(?:a\/)?(.+)$/u.exec(line);
    if (minusMatch?.[1] !== undefined) {
      const candidate = oneLine(minusMatch[1]);
      if (candidate.length > 0 && candidate !== '/dev/null') return candidate;
    }
  }
  return null;
}

/** Most PTC sub-calls named in one folded action line before truncating. */
const PTC_SUBCALLS_SHOWN = 8;
/** Longest one named PTC sub-call before clipping (code points, ellipsis kept). */
const PTC_SUBCALL_LINE_MAX = 160;
/** Longest whole PTC action line before clipping. */
const PTC_ACTION_LINE_MAX = 1200;

function clipLine(text: string, max: number): string {
  if (text.length <= max) return text;
  let count = 0;
  let index = 0;
  for (const ch of text) {
    if (count === max - 1) return `${text.slice(0, index)}…`;
    count += 1;
    index += ch.length;
  }
  return text;
}

export function actionLineFor(
  name: string,
  args: Record<string, unknown> | null,
): string {
  const cleanName = oneLine(name);
  if (args === null) return `called tool: ${cleanName}`;

  switch (cleanName) {
    case 'read': {
      const path = stringField(args, 'file_path', 'filePath', 'path');
      return path !== null ? `read file: ${path}` : 'called tool: read';
    }
    case 'edit': {
      const path = stringField(args, 'file_path', 'filePath', 'path');
      return path !== null ? `edited file: ${path}` : 'called tool: edit';
    }
    case 'write': {
      const path = stringField(args, 'file_path', 'filePath', 'path');
      return path !== null ? `wrote file: ${path}` : 'called tool: write';
    }
    case 'str_replace_editor': {
      const command = stringField(args, 'command');
      const path = stringField(args, 'path', 'file_path');
      if (path !== null) {
        if (command === 'view') return `read file: ${path}`;
        if (command === 'create') return `wrote file: ${path}`;
        if (command === 'str_replace' || command === 'insert') return `edited file: ${path}`;
      }
      return 'called tool: str_replace_editor';
    }
    case 'apply_patch': {
      const rawInput = typeof args['input'] === 'string'
        ? args['input']
        : typeof args['patch'] === 'string'
          ? args['patch']
          : null;
      const path = rawInput !== null ? firstPatchPath(rawInput) : null;
      return path !== null ? `applypatch: ${path}` : 'applypatch: (patch)';
    }
    case 'grep': {
      const path = stringField(args, 'path') ?? '(workspace)';
      const pattern = stringField(args, 'pattern');
      return pattern !== null ? `grepped path: ${path} (${pattern})` : `grepped path: ${path}`;
    }
    case 'web_fetch': {
      const url = stringField(args, 'url');
      return url !== null ? `webfetched: ${url}` : 'called tool: web_fetch';
    }
    case 'pwsh': {
      const description = stringField(args, 'description');
      if (description !== null) return `ran pwsh: ${description}`;
      const command = stringField(args, 'command');
      if (command !== null) return `ran pwsh: ${command}`;
      return 'called tool: pwsh';
    }
    default:
      return `called tool: ${cleanName}`;
  }
}

function isRemovedArgsMarker(obj: Record<string, unknown>): boolean {
  return obj['cremator'] === 'removed' || '__cremator_removed' in obj;
}

function parseValidArgs(raw: unknown): Record<string, unknown> | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  if (isRemovedArgsMarker(parsed)) return null;
  return parsed;
}

function messageOfEvent(
  session: TieredFoldSession,
  ev: Record<string, unknown>,
): Record<string, unknown> | null {
  const data = isRecord(ev['data']) ? ev['data'] : null;
  if (ev['type'] === 'user/message') {
    if (data !== null) {
      if (Array.isArray(data['content']) || isRecord(data['source'])) return data;
      if (isRecord(data['message'])) return data['message'];
      return data;
    }
  } else if (data !== null && isRecord(data['message'])) {
    return data['message'];
  }
  if (typeof session.deriveEventMessage === 'function') {
    const derived = session.deriveEventMessage(ev);
    if (isRecord(derived)) return derived;
  }
  return data;
}

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      out += block['text'];
    }
  }
  return out;
}

function callIdOfToolResult(
  ev: Record<string, unknown>,
  message: Record<string, unknown> | null,
): string | null {
  if (message !== null) {
    const source = isRecord(message['source']) ? message['source'] : null;
    if (typeof source?.['callId'] === 'string') return source['callId'];
    if (typeof message['toolCallId'] === 'string') return message['toolCallId'];
  }
  const data = isRecord(ev['data']) ? ev['data'] : null;
  if (typeof data?.['callId'] === 'string') return data['callId'];
  if (typeof data?.['toolCallId'] === 'string') return data['toolCallId'];
  return null;
}

/**
 * Whether a result event's whole visible text is the product's receipt rather
 * than content the model wrote (ADR-0101 decision 4; ISSUE-1323).
 *
 * The tombstone text decides: the whole text must be one receipt line
 * (`./receipt-shape.ts`). A body that merely opens with `[not retained]` is the
 * owner's file and is carried like any other, and a partial keep is the kept
 * lines plus the marker, which never matches this shape.
 *
 * The event's `surfaceOp` is not read. The host states an append as the string
 * `'append'` and a replacement as an object, so a check on it would decide
 * nothing the text does not: a receipt the host appended is still the product's
 * tombstone, and a replacement that carries content is still content.
 */
function isReceiptResultText(text: string): boolean {
  return isReceiptShapeText(text);
}

function sourceKindOfUser(
  ev: Record<string, unknown>,
  message: Record<string, unknown> | null,
): string | null {
  const data = isRecord(ev['data']) ? ev['data'] : null;
  const dataSource = data !== null && isRecord(data['source']) ? data['source'] : null;
  if (typeof dataSource?.['kind'] === 'string') return dataSource['kind'];
  const msgSource = message !== null && isRecord(message['source']) ? message['source'] : null;
  return typeof msgSource?.['kind'] === 'string' ? msgSource['kind'] : null;
}

/**
 * A T2 fold written under the host's compaction boundary (ISSUE-1435): the
 * checkpoint marker alone is the host's, so CREMATOR's own fold marker says
 * this replacement is a folded history that must ride into the next fold.
 */
function isCrematorFoldSourceOf(
  ev: Record<string, unknown>,
  message: Record<string, unknown> | null,
): boolean {
  const data = isRecord(ev['data']) ? ev['data'] : null;
  const dataSource = data !== null && isRecord(data['source']) ? data['source'] : null;
  const msgSource = message !== null && isRecord(message['source']) ? message['source'] : null;
  const source = dataSource ?? msgSource;
  return source?.['kind'] === 'compact-checkpoint'
    && source['plugin'] === 'cremator' && source['form'] === 'fold';
}
export function foldItemsOf(
  session: TieredFoldSession,
  shadowedSeqs: readonly number[],
  copyOriginBySeq?: ReadonlyMap<number, number>,
  keptNodeIds?: ReadonlySet<string>,
): FoldItem[] {
  const toolResultTextByCallId = new Map<string, string>();
  // The calls whose live result is the product's receipt, not content.
  const receiptedCallIds = new Set<string>();
  for (const seq of shadowedSeqs) {
    const ev = session.eventAt?.(seq);
    if (!isRecord(ev) || ev['type'] !== 'tool/result') continue;
    const message = messageOfEvent(session, ev);
    const callId = callIdOfToolResult(ev, message);
    if (callId !== null) {
      const text = textOfContent(message?.['content']);
      toolResultTextByCallId.set(callId, text);
      if (isReceiptResultText(text)) receiptedCallIds.add(callId);
    }
  }

  /** A recovered call payload: the verbatim argument string and its parse. */
  interface CallPayload {
    readonly raw: string;
    readonly parsed: Record<string, unknown>;
  }

  function payloadOf(raw: unknown): CallPayload | null {
    if (typeof raw !== 'string') return null;
    const parsed = parseValidArgs(raw);
    return parsed === null ? null : { raw, parsed };
  }

  /** Sub-calls a PTC parent dispatched, read from log-only dispatch rows. */
  interface PtcSubCall {
    readonly name: string;
    args: Record<string, unknown> | null;
  }

  function logLengthOf(): number {
    return typeof session.length === 'number'
      ? session.length
      : typeof session.seq === 'number'
        ? session.seq
        : 0;
  }

  let ptcSubCallsByParent: Map<string, PtcSubCall[]> | null = null;
  /**
   * PTC children of one parent call. dsh writes each bridged sub-call as
   * log-only `tool/ptc-dispatch-start` + `tool/ptc-dispatch` rows keyed by
   * `parentCallId`, so the fold can name them without touching the surface or
   * any rebuild rule. A sub-call with only a start row (never settled) is
   * still named; the settled row updates its arguments when they parse.
   */
  function ptcSubCallsOf(parentCallId: string): readonly PtcSubCall[] | null {
    if (ptcSubCallsByParent === null) {
      ptcSubCallsByParent = new Map();
      const logLen = logLengthOf();
      if (typeof session.eventAt === 'function' && logLen > 0) {
        // Pair ids are scoped to their parent. A parent whose sub-call ids
        // repeat (a replayed block or a reused call id) cannot be attributed
        // safely, so it falls back to the plain action line.
        const seenByParent = new Map<string, Map<string, { subCall: PtcSubCall; settled: boolean }>>();
        const ambiguousParents = new Set<string>();
        for (let s = 0; s < logLen; s += 1) {
          const ev = session.eventAt(s);
          if (!isRecord(ev)) continue;
          const type = ev['type'];
          if (type !== 'tool/ptc-dispatch' && type !== 'tool/ptc-dispatch-start') continue;
          const data = isRecord(ev['data']) ? ev['data'] : null;
          if (data === null) continue;
          const rowParent = data['parentCallId'];
          const name = data['name'];
          if (typeof rowParent !== 'string' || typeof name !== 'string') continue;
          if (ambiguousParents.has(rowParent)) continue;
          let seen = seenByParent.get(rowParent);
          const subCallId = data['subCallId'];
          if (typeof subCallId === 'string' && seen !== undefined) {
            const prior = seen.get(subCallId);
            if (prior !== undefined) {
              if (type === 'tool/ptc-dispatch-start' || prior.settled) {
                ambiguousParents.add(rowParent);
                continue;
              }
              prior.settled = true;
              const settledArgs = parseValidArgs(data['arguments']);
              if (settledArgs !== null) prior.subCall.args = settledArgs;
              continue;
            }
          }
          const subCall: PtcSubCall = { name, args: parseValidArgs(data['arguments']) };
          if (seen === undefined) {
            seen = new Map();
            seenByParent.set(rowParent, seen);
          }
          if (typeof subCallId === 'string') {
            seen.set(subCallId, { subCall, settled: type === 'tool/ptc-dispatch' });
          }
          let list = ptcSubCallsByParent.get(rowParent);
          if (list === undefined) {
            list = [];
            ptcSubCallsByParent.set(rowParent, list);
          }
          list.push(subCall);
        }
        for (const parent of ambiguousParents) ptcSubCallsByParent.delete(parent);
      }
    }
    return ptcSubCallsByParent.get(parentCallId) ?? null;
  }

  /**
   * The action line for a call, naming PTC sub-calls after the parent's own
   * line when the log carries them. Bounded per sub-call and overall so a long
   * `run_code` program does not flood the folded context; non-PTC calls and
   * parent-less logs keep the plain line.
   */
  function actionLineForCall(
    name: string,
    callId: string | null,
    args: Record<string, unknown> | null,
  ): string {
    const base = actionLineFor(name, args);
    if (callId === null) return base;
    const subCalls = ptcSubCallsOf(callId);
    if (subCalls === null || subCalls.length === 0) return base;
    const prefix = `${base} (`;
    // Reserve room for the trailing `; +N more)` marker so the total is
    // bounded without silently dropping the truncation notice.
    const budget = PTC_ACTION_LINE_MAX - Array.from(prefix).length - 16;
    const shown: string[] = [];
    let used = 0;
    for (const subCall of subCalls.slice(0, PTC_SUBCALLS_SHOWN)) {
      const line = clipLine(actionLineFor(subCall.name, subCall.args), PTC_SUBCALL_LINE_MAX);
      const cost = Array.from(line).length + (shown.length > 0 ? 2 : 0);
      if (used + cost > budget) break;
      shown.push(line);
      used += cost;
    }
    if (shown.length === 0) return clipLine(base, PTC_ACTION_LINE_MAX);
    const hidden = subCalls.length - shown.length;
    const more = hidden > 0 ? `; +${hidden} more` : '';
    return clipLine(`${prefix}${shown.join('; ')}${more})`, PTC_ACTION_LINE_MAX);
  }

  let earliestToolCalls: Map<string, CallPayload> | null = null;
  function recoverFromLog(callId: string): CallPayload | null {
    if (earliestToolCalls === null) {
      earliestToolCalls = new Map();
      const logLen = logLengthOf();
      if (typeof session.eventAt === 'function' && logLen > 0) {
        for (let s = 0; s < logLen; s += 1) {
          const ev = session.eventAt(s);
          if (!isRecord(ev) || ev['type'] !== 'tool/call') continue;
          const data = isRecord(ev['data']) ? ev['data'] : null;
          if (data === null) continue;
          const evCallId = data['callId'];
          if (typeof evCallId !== 'string' || earliestToolCalls.has(evCallId)) continue;
          const payload = payloadOf(data['arguments']);
          if (payload !== null) earliestToolCalls.set(evCallId, payload);
        }
      }
    }
    return earliestToolCalls.get(callId) ?? null;
  }

  /**
   * The call's arguments as the context held them (ADR-0101). The verbatim
   * string rides beside the parse: a kept arguments block is carried as text,
   * never re-rendered from the parsed object. Recovery order is the fold's
   * existing one — the block's own arguments, the copy origin's block, then the
   * earliest `tool/call` log row.
   */
  function recoverCall(
    seq: number,
    callId: string | null,
    rawArgs: unknown,
  ): CallPayload | null {
    const direct = payloadOf(rawArgs);
    if (direct !== null) return direct;

    if (callId !== null) {
      const origin = resolvedOriginSeq(seq, copyOriginBySeq);
      if (origin !== seq) {
        const originEv = session.eventAt?.(origin);
        if (isRecord(originEv)) {
          const originMsg = messageOfEvent(session, originEv);
          const originContent = originMsg !== null && Array.isArray(originMsg['content'])
            ? originMsg['content']
            : [];
          for (const block of originContent) {
            if (isRecord(block) && block['type'] === 'tool-call' && block['id'] === callId) {
              const recovered = payloadOf(block['arguments']);
              if (recovered !== null) return recovered;
            }
          }
        }
      }
      return recoverFromLog(callId);
    }

    return null;
  }

  /** The parsed form of the same recovery, for the action line. */
  function recoverArgs(
    seq: number,
    callId: string | null,
    rawArgs: unknown,
  ): Record<string, unknown> | null {
    return recoverCall(seq, callId, rawArgs)?.parsed ?? null;
  }

  /** The live node id a T1 keep names, or null when the fake has no session id. */
  function keptNodeId(kind: 'result' | 'arguments', callId: string): string | null {
    return typeof session.id === 'string' && session.id.length > 0
      ? `dsh:${session.id}:${kind}:${callId}`
      : null;
  }

  function isKept(kind: 'result' | 'arguments', callId: string): boolean {
    if (keptNodeIds === undefined) return false;
    const nodeId = keptNodeId(kind, callId);
    return nodeId !== null && keptNodeIds.has(nodeId);
  }

  /**
   * The live text of a kept result, or null when no keep names it or its live
   * form is a receipt (ADR-0101 decision 4). The same read decides both the
   * call site's stub suppression and the result event's carried block, so the
   * two can never disagree.
   */
  function keptResultTextOf(callId: string): string | null {
    if (!isKept('result', callId)) return null;
    const text = toolResultTextByCallId.get(callId) ?? '';
    return text.trim() !== '' && !receiptedCallIds.has(callId) ? text : null;
  }

  const items: FoldItem[] = [];
  // Every call the span advertises, so a result event that follows can name
  // its own call (ADR-0101's kept-result label).
  const callInfoByCallId = new Map<string, { readonly name: string;
    readonly payload: CallPayload | null }>();
  // A skill step carries its body or its receipt at the call site; its result
  // row must not also become a kept result.
  const skillCallIds = new Set<string>();
  for (const seq of shadowedSeqs) {
    const ev = session.eventAt?.(seq);
    if (!isRecord(ev)) continue;

    if (ev['type'] === 'assistant/message') {
      const message = messageOfEvent(session, ev);
      const content = message !== null && Array.isArray(message['content'])
        ? message['content']
        : [];
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block['type'] === 'reasoning' && typeof block['text'] === 'string') {
          if (block['text'].trim() !== '') {
            items.push({ kind: 'reasoning', text: block['text'] });
          }
          continue;
        }
        if (block['type'] === 'tool-call' && typeof block['name'] === 'string') {
          const callId = typeof block['id'] === 'string' ? block['id'] : null;
          const recovered = recoverCall(seq, callId, block['arguments']);
          const recoveredArgs = recovered?.parsed ?? null;
          if (callId !== null) {
            callInfoByCallId.set(callId, { name: block['name'], payload: recovered });
          }
          if (block['name'] === 'skill' && callId !== null) {
            // ADR-0102: a skill whose body is still in the context is carried
            // whole; a skill T1 pruned is not brought back.
            skillCallIds.add(callId);
            const resultText = toolResultTextByCallId.get(callId);
            if (
              resultText !== undefined
              && resultText.trim() !== ''
              && !receiptedCallIds.has(callId)
            ) {
              const skillName = (recoveredArgs !== null
                ? stringField(recoveredArgs, 'name', 'skill')
                : null) ?? 'skill';
              items.push({ kind: 'skill', name: skillName, text: resultText });
              continue;
            }
            // ISSUE-995 / ADR-0102 decision 2: a skill whose body is not live
            // emits its action stub and nothing else. The kept-arguments branch
            // below must not bring the forgotten skill name back through the
            // call's payload.
            items.push({ kind: 'action', line: actionLineFor(block['name'], recoveredArgs) });
            continue;
          }
          // ADR-0101: a kept arguments unit is carried verbatim, never reduced
          // to an action stub.
          if (callId !== null && recovered !== null && isKept('arguments', callId)) {
            items.push({ kind: 'kept',
              label: `arguments of ${actionLineFor(block['name'], recovered.parsed)}`,
              text: recovered.raw });
            continue;
          }
          // A kept result is carried at its own event; the call site emits no
          // duplicate stub. A receipted result keeps the stub (decision 4).
          if (callId !== null && keptResultTextOf(callId) !== null) continue;
          items.push({
            kind: 'action',
            line: actionLineForCall(block['name'], callId, recoveredArgs),
          });
        }
      }
      continue;
    }

    if (ev['type'] === 'tool/result') {
      const message = messageOfEvent(session, ev);
      const callId = callIdOfToolResult(ev, message);
      if (callId === null || skillCallIds.has(callId)) continue;
      // A receipt is the dropped unit's live form; it follows the receipt path
      // and is never carried as content (ADR-0101 decision 4).
      const resultText = keptResultTextOf(callId);
      if (resultText === null) continue;
      const info = callInfoByCallId.get(callId);
      const label = info === undefined
        ? 'tool result'
        : actionLineFor(info.name, info.payload?.parsed ?? null);
      items.push({ kind: 'kept', label, text: resultText });
      continue;
    }

    if (ev['type'] === 'user/message') {
      const message = messageOfEvent(session, ev);
      const sourceKind = sourceKindOfUser(ev, message);
      if (sourceKind === 'user') {
        const text = textOfContent(message?.['content']);
        if (text.trim() !== '') items.push({ kind: 'user', text });
      } else if (sourceKind === 'cremator-folded' || isCrematorFoldSourceOf(ev, message)) {
        const text = textOfContent(message?.['content']);
        if (text.trim() !== '') items.push({ kind: 'folded', text });
      }
    }
  }

  return items;
}

export function foldTextOf(
  session: TieredFoldSession,
  shadowedSeqs: readonly number[],
  copyOriginBySeq?: ReadonlyMap<number, number>,
  keptNodeIds?: ReadonlySet<string>,
): { readonly text: string; readonly counts: FoldCounts } {
  const items = foldItemsOf(session, shadowedSeqs, copyOriginBySeq, keptNodeIds);
  let reasoning = 0;
  let user = 0;
  let skill = 0;
  let folded = 0;
  let kept = 0;
  let action = 0;
  for (const item of items) {
    switch (item.kind) {
      case 'reasoning': reasoning += 1; break;
      case 'user': user += 1; break;
      case 'skill': skill += 1; break;
      case 'folded': folded += 1; break;
      case 'kept': kept += 1; break;
      case 'action': action += 1; break;
    }
  }
  return {
    text: renderFoldedContext(items),
    counts: { reasoning, user, skill, folded, kept, action },
  };
}
