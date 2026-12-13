/**
 * The `/cremate` host command (ADR-0068, ISSUE-529, ISSUE-535).
 *
 * A command handler runs outside an agent turn, and the host's session format
 * rejects a `tool/result` surface replacement with no open turn
 * (`SessionFormatError: tool/result is outside an open turn`); a direct run on
 * 2026-11-23 corrupted session `0cc53aca`. The host offers no way to open a
 * turn from a handler, and its idle maintenance phase opens none either, so the
 * command takes the one legal route: it registers the pass request, queues a
 * CREMATOR-owned marker message with `agent.followup` (a real host turn, the
 * same seam dsh's goal-round driver uses), and returns the queued card at
 * once. The pass runs in the marker turn's `agent/pre-step`. The handler must
 * not await it: a marker queued behind an ongoing turn would then hold the
 * command open and the host would show "Running..." for a command that has
 * only queued (Defect A). The mount records the pass's own outcome.
 *
 * The marker message never reaches the model: the mount rejects the marker
 * step, which drops the claimed message and sends no request (dsh's own
 * `/compact` also opens no normal turn). Its `source.commandId` carries the
 * initiating command, the role `sourceCommandId` plays for native compaction.
 *
 * Structural only: this module imports no dsh package. The one host type it
 * names is the adapter's own session slice, imported type-only.
 */
import { messageOf } from './llm-ask.js';
import type { DshMountSession } from './plugin.js';

/** The host command name, without the leading slash. */
export const CREMATE_COMMAND_NAME = 'cremate';

/** One line the host command menu shows. */
export const CREMATE_COMMAND_DESCRIPTION = 'Remove memory trash now.';

/** The manual tier-2 fold's host command name, without the leading slash (ADR-0122). */
export const CREMATE_T2_COMMAND_NAME = 'cremate-t2';

/** One line the host command menu shows for the tier-2 fold. */
export const CREMATE_T2_COMMAND_DESCRIPTION = 'Fold early history now.';

/**
 * The source kind of the marker message that opens the command's turn. The
 * host's `MessageSourceMap` is merge-extensible, so a plugin-owned kind is a
 * supported attribution (dsh's goal-round driver uses its own `goal` kind).
 * It is never a `/cremate` user message, so the typed trigger cannot see it.
 */
export const CREMATE_MESSAGE_SOURCE = 'cremator';

/** The marker message's text; it never reaches the model-visible surface. */
export const CREMATE_TURN_TEXT = 'cremator: cremate';

/**
 * The tier-2 marker's text, the one field that names which rung the marker
 * turn asks for: the host keeps no plugin field on a message's source, so the
 * pre-step reads the text and every other marker stays a tier-1 one (ADR-0122).
 */
export const CREMATE_T2_TURN_TEXT = 'cremator: cremate t2';

/** The refusal when the host invocation names no live session. */
export const CREMATE_NO_SESSION =
  'Could not find this chat. Run /cremate from a live session.';

/** The refusal when the invocation carries any text after `/cremate`. */
const CREMATE_USAGE_TEXT = 'Use /cremate with no extra text.';

/**
 * The note when another cremate request is pending or its pass is running
 * (ADR-0132). A press is never silent and never reads as "the command did not
 * run": the pass that is already running reports when it finishes.
 */
export const CREMATE_BUSY_TEXT = 'A cremation is already running in this chat;'
  + ' it reports when it finishes.';

/**
 * The card a command returns once its marker turn is queued (Defect A). The
 * handler does not await the pass, so a marker queued behind an ongoing turn
 * never holds the command open. "Queued", not "started": the host hands the
 * handler no idle bit, so the marker may wait for the current turn to finish.
 */
export const CREMATE_QUEUED_TEXT =
  'Cremation queued; it will run when the current turn finishes.';

/** The failure when the host cannot queue the marker turn. */
export const CREMATE_NO_FOLLOWUP = 'this host cannot open the turn the pass needs';

/** The failure when the command's own request is cancelled. */
export const CREMATE_CANCELLED = 'the command was cancelled before the pass ran';

/** The card prefix every failure carries. */
export const CREMATE_FAILED_PREFIX = 'Cremation failed: ';

/** The two manual items' labels, the owner's exact words (ADR-0122). */
export const MANUAL_T1_LABEL = 'T1 cremate now';

export const MANUAL_T2_LABEL = 'T2 cremate now';

/**
 * ADR-0122 / ADR-0132: the tier-2 item's answer when nothing was written. A
 * press folds whatever the fold can fold, so the reasons left are that the
 * chat has no early history to cut, that the fold's write was refused, or that
 * the tier-3 share escalated it. Every sentence names its reason in numbers;
 * the machine word for it is in the `cremate-command` row.
 */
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
  // ADR-0112 decision 2: the tier-3 share still decides, so a fold that would
  // leave the chat over that line is abandoned for the summary instead.
  const dry = fold.reason === 't3-line'
    ? 'Cremation folded nothing: the fold would leave the chat at '
      + String(fold.postFoldTokens) + ' tokens, at or over the '
      + String(fold.t3SoftLine ?? fold.softLine) + ' token tier-3 line, so tier 3 ran instead.'
    : 'Cremation folded nothing: the fold was priced at '
      + String(fold.postFoldTokens) + ' tokens and its write was refused, so nothing was written.';
  return fold.tier3 === 'refused'
    ? dry + ' The tier-3 summary did not land either.' : dry;
}

/**
 * The closed failure vocabulary one pass reports (ISSUE-545). Every code but
 * `failed` has one fixed card sentence; `failed` keeps the unexpected error's
 * detail after the shared prefix.
 */
export type CremateFailureCode =
  | 'busy' | 'cancelled' | 'no-window' | 'changed' | 'ask-refused' | 'failed';

/** One pass's outcome as the command card reports it. */
export type CrematePassResult =
  | { readonly status: 'finished'; readonly removed: number; readonly bytesRemoved: number }
  /**
   * ADR-0122: one tier-2 fold, written at the popover's `T2 cremate now` item.
   * ADR-0132 / ISSUE-1310: `postTokens` is the depth of the whole chat after
   * the fold, counted when the fold is written: the fold text plus every row
   * kept after it, on the meter that priced the fold. It never waits for a
   * host reading. `savedTokens` is the fold's own price: what it removed.
   * `countSource` names the counter: `host-meter` or `chars-over-four`.
   */
  | { readonly status: 'folded'; readonly postTokens: number; readonly savedTokens: number;
    readonly countSource: 'host-meter' | 'chars-over-four' }
  /**
   * ADR-0122 / ISSUE-1301: the press's fold missed and its tier 3 wrote the
   * early-history summary, exactly as the automatic ladder's miss does.
   */
  | { readonly status: 'summarized'; readonly postTokens: number; readonly savedTokens: number;
    /** ISSUE-1447: the counter behind `postTokens`, as on the fold card. */
    readonly countSource: 'host-meter' | 'chars-over-four';
    /**
     * ISSUE-1447: no host reading stood before the press, so the card states
     * that the host's own count arrives with the next turn instead of pricing
     * the saving off the local estimate.
     */
    readonly deferredHostReading: boolean }
  /** A fold that was priced and not written; `text` is the item's whole answer. */
  | { readonly status: 'fold-skipped'; readonly text: string }
  | { readonly status: 'failed'; readonly code: CremateFailureCode; readonly message: string };

/** The command's one-shot wait for its pass. */
export interface CremateWait {
  readonly result: Promise<CrematePassResult>;
  /** Stop waiting; the pass may still run, it just has no card. */
  abandon(message: string): void;
}

/** The host command registry's registration shape. */
export interface DshCommandRegistry {
  register(command: DshCommand): () => void;
  /**
   * The commands the host will offer an agent (ISSUE-603). The host keys the
   * surface by scope and rebuilds it when a permission change recreates an
   * agent's scope, so a registration made under the old scope drops out.
   * Optional: an older host has no such seam, and the first registration is
   * then never re-read.
   */
  list?(agent?: unknown): readonly DshCommand[];
}

/** One command definition as the host registry accepts it. */
export interface DshCommand {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint?: string };
  handler(invocation: DshCommandInvocation): DshCommandResult | Promise<DshCommandResult>;
}

/** What the host hands a command handler. */
export interface DshCommandInvocation {
  readonly rawInput?: string;
  /** The pairing id the host minted for this invocation's lifecycle events. */
  readonly commandId?: string;
  /** Cancellation signal owned by the dispatching UI request. */
  readonly signal?: AbortSignal;
  readonly agent?: {
    readonly session?: DshMountSession;
    followup?(message: unknown): unknown;
  };
}

/** What a command handler returns. */
export interface DshCommandResult {
  readonly kind: 'success' | 'error';
  readonly text: string;
}

/** One command invocation's marker message, recognised at the turn's pre-step. */
export interface CremateMarker {
  readonly id: string;
  readonly commandId?: string;
  /** Which rung the marker turn asks for: one tier-1 pass, or one fold (ADR-0122). */
  readonly tier: 't1' | 't2';
}

export interface CremateCommandOptions {
  /**
   * Which rung this command runs: `t1` is `/cremate` (one table pass), `t2` is
   * `/cremate-t2` (one tier-2 fold). Absent is `t1`, the shipped command.
   */
  readonly tier?: 't1' | 't2';
  /**
   * Register this command invocation's pass request and return its waiter.
   * The request runs only in the turn that claims `messageId`, so the command
   * card reports that pass and no other. `null` means another cremate request
   * is already pending or a pass is running for this session.
   */
  begin(sessionId: string, messageId: string, commandId: string | undefined):
    CremateWait | null;
  /** Drop the request when the turn could not be opened or was cancelled. */
  cancel(sessionId: string, messageId: string, message: string): void;
}

/** A unique-enough message id for the turn the command opens. */
let turnOrdinal = 0;

/** The card one settled pass produces. */
export function cremateCardFor(result: CrematePassResult): DshCommandResult {
  if (result.status === 'finished') {
    if (result.removed === 0) {
      return { kind: 'success', text: 'Cremation finished; nothing removed.' };
    }
    return {
      kind: 'success',
      text: `Cremation finished; ${String(result.removed)} result`
        + `${result.removed === 1 ? '' : 's'} removed, `
        + `${String(result.bytesRemoved)} bytes removed.`,
    };
  }
  if (result.status === 'folded') {
    // ADR-0132: the depth is the whole chat after the fold — the fold text
    // plus everything kept after it, the preserved tail included — and the
    // saving is the fold's own: the early history it replaced, less its text.
    // ISSUE-1310 (owner ruling, 2026-12-09): the depth is counted when the
    // fold is written, with the counter that priced the fold. The card waits
    // for no host reading, and a priced projection is never printed here.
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
      // ISSUE-1447: the same population and meter as the fold card. The depth
      // is the whole chat the summary left - the summary text plus everything
      // kept after it - counted when the summary was written; the saving is the
      // summary's own price, never the billed row less a local estimate.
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

/** One fixed sentence per expected failure; `failed` keeps the detail. */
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

/** Whether one value names a CREMATOR command marker, and its identity. */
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

/** Which rung a marker names: its own text, the one field the host keeps. */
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

/**
 * Build the `/cremate` command. The handler records its request, opens the
 * marker turn, and returns the queued card; the pass runs in that marker turn.
 */
export function createCremateCommand(options: CremateCommandOptions): DshCommand {
  const tier: 't1' | 't2' = options.tier ?? 't1';
  const name = tier === 't2' ? CREMATE_T2_COMMAND_NAME : CREMATE_COMMAND_NAME;
  const usageText = tier === 't2' ? `Use /${name} with no extra text.` : CREMATE_USAGE_TEXT;
  return {
    name,
    description: tier === 't2' ? CREMATE_T2_COMMAND_DESCRIPTION : CREMATE_COMMAND_DESCRIPTION,
    async handler(invocation) {
      // `/cremate` takes no arguments (ISSUE-545): any text after it is a
      // usage mistake, rejected before a session lookup, a request or a turn.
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
        // The marker's attribution is the command identity, the same
        // correlation native compaction records as `sourceCommandId`.
        source: { kind: CREMATE_MESSAGE_SOURCE,
          ...(commandId === undefined ? {} : { commandId }) },
      };
      const wait = options.begin(sessionId, message.id, commandId);
      if (wait === null) {
        // Another request is pending or its pass is running: report busy and
        // open no turn, the way native `/compact` refuses without queueing.
        return { kind: 'error', text: CREMATE_BUSY_TEXT };
      }
      try {
        // Call on the agent: the host method uses `this.send`.
        await followup.call(agent, message);
      } catch (error) {
        const failure = `could not open the cremation turn: ${messageOf(error)}`;
        options.cancel(sessionId, message.id, failure);
        return { kind: 'error', text: `${CREMATE_FAILED_PREFIX}${failure}` };
      }
      // The marker turn owns the pass now. Return as soon as the host has
      // queued it: awaiting the pass would keep this command open for as long
      // as the marker waits behind the current turn (Defect A). The waiter is
      // settled by the mount and reports the pass's own outcome there.
      void wait.result.catch(() => {});
      return { kind: 'success', text: CREMATE_QUEUED_TEXT };
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
