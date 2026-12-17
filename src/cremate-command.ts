import { messageOf } from './llm-ask.js';
import type { DshMountSession } from './plugin.js';

export const CREMATE_COMMAND_NAME = 'cremate';

export const CREMATE_COMMAND_DESCRIPTION = 'Remove memory trash now.';

export const CREMATE_T2_COMMAND_NAME = 'cremate-t2';

export const CREMATE_T2_COMMAND_DESCRIPTION = 'Fold early history now.';

export const CREMATE_MESSAGE_SOURCE = 'cremator';

export const CREMATE_TURN_TEXT = 'cremator: cremate';

export const CREMATE_T2_TURN_TEXT = 'cremator: cremate t2';

export const CREMATE_NO_SESSION =
  'Could not find this chat. Run /cremate from a live session.';

const CREMATE_USAGE_TEXT = 'Use /cremate with no extra text.';

export const CREMATE_BUSY_TEXT = 'A cremation is already running in this chat;'
  + ' it reports when it finishes.';

export const CREMATE_QUEUED_TEXT =
  'Cremation queued; it will run when the current turn finishes.';

export const CREMATE_NO_FOLLOWUP = 'this host cannot open the turn the pass needs';

export const CREMATE_CANCELLED = 'the command was cancelled before the pass ran';

export const CREMATE_FAILED_PREFIX = 'Cremation failed: ';

export const MANUAL_T1_LABEL = 'T1 cremate now';

export const MANUAL_T2_LABEL = 'T2 cremate now';

export function manualFoldSkipText(fold: {
  readonly postFoldTokens: number | null;
  readonly softLine: number | null;
  readonly t3SoftLine?: number | null;
  readonly reason?: string;
  readonly tier3?: 'written' | 'refused' | null;
}): string {
  if (fold.softLine === null) {
    return 'Cremation folded nothing: this chat has no context window yet,'
      + ' so there is no line to fold to.';
  }
  if (fold.postFoldTokens === null) {
    return 'Cremation folded nothing: this chat has no early history to fold yet.';
  }
  const dry = fold.reason === 't3-line'
    ? 'Cremation folded nothing: the fold would leave the chat at '
      + String(fold.postFoldTokens) + ' tokens, at or over the '
      + String(fold.t3SoftLine ?? fold.softLine) + ' token tier-3 line, so tier 3 ran instead.'
    : 'Cremation folded nothing: the fold was priced at '
      + String(fold.postFoldTokens) + ' tokens and its write was refused, so nothing was written.';
  return fold.tier3 === 'refused'
    ? dry + ' The tier-3 summary did not land either.' : dry;
}

export type CremateFailureCode =
  | 'busy' | 'cancelled' | 'no-window' | 'changed' | 'ask-refused' | 'failed';

export type CrematePassResult =
  | { readonly status: 'finished'; readonly removed: number; readonly bytesRemoved: number }
  | { readonly status: 'folded'; readonly postTokens: number; readonly savedTokens: number;
    readonly countSource: 'host-meter' | 'chars-over-four' }
  | { readonly status: 'summarized'; readonly postTokens: number; readonly savedTokens: number;
    readonly countSource: 'host-meter' | 'chars-over-four';
    readonly deferredHostReading: boolean }
  | { readonly status: 'fold-skipped'; readonly text: string }
  | { readonly status: 'failed'; readonly code: CremateFailureCode; readonly message: string };

export interface CremateWait {
  readonly result: Promise<CrematePassResult>;
  abandon(message: string): void;
}

export interface DshCommandRegistry {
  register(command: DshCommand): () => void;
  list?(agent?: unknown): readonly DshCommand[];
}

export interface DshCommand {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint?: string };
  handler(invocation: DshCommandInvocation): DshCommandResult | Promise<DshCommandResult>;
}

export interface DshCommandInvocation {
  readonly rawInput?: string;
  readonly commandId?: string;
  readonly signal?: AbortSignal;
  readonly agent?: {
    readonly session?: DshMountSession;
    followup?(message: unknown): unknown;
  };
}

export interface DshCommandResult {
  readonly kind: 'success' | 'error';
  readonly text: string;
}

export interface CremateMarker {
  readonly id: string;
  readonly commandId?: string;
  readonly tier: 't1' | 't2';
}

export interface CremateCommandOptions {
  readonly tier?: 't1' | 't2';
  begin(sessionId: string, messageId: string, commandId: string | undefined):
    CremateWait | null;
  cancel(sessionId: string, messageId: string, message: string): void;
}

let turnOrdinal = 0;

export function cremationRemovalText(removed: number, bytesRemoved: number): string {
  if (removed === 0) return 'nothing removed';
  return `${String(removed)} result${removed === 1 ? '' : 's'} removed, `
    + `${String(bytesRemoved)} bytes removed`;
}

export function cremateCardFor(result: CrematePassResult): DshCommandResult {
  if (result.status === 'finished') {
    return {
      kind: 'success',
      text: `Cremation finished; ${cremationRemovalText(result.removed, result.bytesRemoved)}.`,
    };
  }
  if (result.status === 'folded') {
    return {
      kind: 'success',
      text: `Cremation folded; early history replaced with its fold, `
        + `${String(result.postTokens)} tokens now in the whole chat `
        + `(the fold text plus everything kept after it, the preserved tail included), `
        + `counted by CREMATOR itself when the fold was written, `
        + `${String(result.savedTokens)} tokens saved by the fold itself `
        + `(the early history it replaced, less the fold text).`,
    };
  }
  if (result.status === 'summarized') {
    return {
      kind: 'success',
      text: `Cremation folded nothing; tier 3 replaced the early history with its summary, `
        + `${String(result.postTokens)} tokens now in the whole chat `
        + `(the summary plus everything kept after it, the preserved tail included), `
        + `counted by CREMATOR itself when the summary was written`
        + (result.deferredHostReading
          ? `, with no host reading standing before the press `
            + `(the host's own count arrives with the next turn)`
          : '')
        + `, ${String(result.savedTokens)} tokens saved by tier 3 `
        + `(the early history it replaced, less the summary text).`,
    };
  }
  if (result.status === 'fold-skipped') return { kind: 'error', text: result.text };
  return { kind: 'error', text: cremateFailureText(result.code, result.message) };
}

function cremateFailureText(code: CremateFailureCode, message: string): string {
  switch (code) {
    case 'busy':
      return CREMATE_BUSY_TEXT;
    case 'cancelled':
      return 'Cremation cancelled.';
    case 'no-window':
      return "Cremation could not apply because the model's context window is unknown.";
    case 'changed':
      return 'The conversation changed during the pass; nothing was removed. Try again.';
    case 'ask-refused':
      return 'Cremation could not get a usable answer; nothing was removed.';
    case 'failed':
      return `${CREMATE_FAILED_PREFIX}${message}`;
  }
}

export function cremateMarkerOf(messages: readonly unknown[] | undefined): CremateMarker | undefined {
  for (const message of messages ?? []) {
    if (!isRecord(message)) continue;
    const source = message['source'];
    if (!isRecord(source) || source['kind'] !== CREMATE_MESSAGE_SOURCE) continue;
    const id = message['id'];
    if (typeof id !== 'string' || id.length === 0) continue;
    const commandId = source['commandId'];
    return { id, tier: markerTierOf(message),
      ...(typeof commandId === 'string' ? { commandId } : {}) };
  }
  return undefined;
}

function markerTierOf(message: Record<string, unknown>): 't1' | 't2' {
  const content = message['content'];
  if (!Array.isArray(content)) return 't1';
  for (const part of content) {
    if (isRecord(part) && part['type'] === 'text' && part['text'] === CREMATE_T2_TURN_TEXT) {
      return 't2';
    }
  }
  return 't1';
}

export function createCremateCommand(options: CremateCommandOptions): DshCommand {
  const tier: 't1' | 't2' = options.tier ?? 't1';
  const name = tier === 't2' ? CREMATE_T2_COMMAND_NAME : CREMATE_COMMAND_NAME;
  const usageText = tier === 't2' ? `Use /${name} with no extra text.` : CREMATE_USAGE_TEXT;
  return {
    name,
    description: tier === 't2' ? CREMATE_T2_COMMAND_DESCRIPTION : CREMATE_COMMAND_DESCRIPTION,
    async handler(invocation) {
      if ((invocation.rawInput ?? '').trim().length > 0) {
        return { kind: 'error', text: usageText };
      }
      const session = invocation.agent?.session;
      if (session === undefined) {
        return { kind: 'error', text: CREMATE_NO_SESSION };
      }
      const agent = invocation.agent;
      const followup = agent?.followup;
      if (agent === undefined || typeof followup !== 'function') {
        return { kind: 'error', text: `${CREMATE_FAILED_PREFIX}${CREMATE_NO_FOLLOWUP}.` };
      }
      const sessionId = String(session.id);
      const commandId = typeof invocation.commandId === 'string'
        ? invocation.commandId : undefined;
      turnOrdinal += 1;
      const message: {
        id: string; role: 'user'; content: { type: 'text'; text: string }[];
        source: { kind: string; commandId?: string };
      } = {
        id: `cremator-cremate-${String(Date.now())}-${String(turnOrdinal)}`,
        role: 'user',
        content: [{ type: 'text', text: tier === 't2' ? CREMATE_T2_TURN_TEXT : CREMATE_TURN_TEXT }],
        source: { kind: CREMATE_MESSAGE_SOURCE,
          ...(commandId === undefined ? {} : { commandId }) },
      };
      const wait = options.begin(sessionId, message.id, commandId);
      if (wait === null) {
        return { kind: 'error', text: CREMATE_BUSY_TEXT };
      }
      try {
        await followup.call(agent, message);
      } catch (error) {
        const failure = `could not open the cremation turn: ${messageOf(error)}`;
        options.cancel(sessionId, message.id, failure);
        return { kind: 'error', text: `${CREMATE_FAILED_PREFIX}${failure}` };
      }
      void wait.result.catch(() => {});
      return { kind: 'success', text: CREMATE_QUEUED_TEXT };
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
