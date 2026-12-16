import { negativeFact, receiptLine } from "../rules/assets.js";
import type { Note } from "../rules/types.js";
import type {
  EventId, LineRange, NodeId, NoteId, RecallId, RuleId, SessionId,
} from "../types/identity.js";
import type { PathEvidence } from "../types/transcript.js";
import { digest } from "./bytes.js";
import type { RenderedRecord } from "./types.js";

export interface ReceiptAssets {
  readonly path: string;
  readonly ranges: readonly LineRange[];
  readonly label: string | null;
  readonly recallId: RecallId;
}
export interface ProofReceiptAssets {
  readonly path: string;
  readonly ranges: readonly LineRange[];
  readonly recallId: RecallId;
}
export interface RecordAssets {
  readonly negative: ReadonlyMap<string, {
    readonly target: string;
    readonly entries: readonly PathEvidence[];
  }>;
  readonly receipt: ReadonlyMap<string, ReceiptAssets>;
  readonly proof?: ReadonlyMap<string, ProofReceiptAssets>;
}
export function renderedNoteId(
  value: { readonly snapshot: { readonly sessionId: SessionId };
    readonly input: { readonly eventId: EventId } },
  ruleId: RuleId,
  noteId: NoteId,
): NodeId {
  return `racoons:${digest(new TextEncoder().encode(JSON.stringify([
    value.snapshot.sessionId, value.input.eventId, ruleId, noteId,
  ])))}`;
}
export function renderRecords(notes: readonly Note[], assets: RecordAssets): RenderedRecord[] {
  return notes.map(note => {
    let text: string;
    if (note.kind === "negative-fact") {
      const data = assets.negative.get(note.id);
      if (data === undefined) throw new Error(`Missing episode assets for ${note.id}`);
      text = negativeFact(data);
    } else if (note.kind === "receipt") {
      const data = assets.receipt.get(note.id);
      if (data === undefined) throw new Error(`The tombstone for ${note.id} is missing its assets`);
      if (data.path !== note.path || data.label !== note.label
        || !sameLineRanges(data.ranges, note.ranges)) {
        throw new Error(`The tombstone for ${note.id} disagrees with its note`);
      }
      text = receiptLine(data);
    } else if (note.kind === "proof-receipt") {
      const data = assets.proof?.get(note.id);
      if (data === undefined) throw new Error(`The proof tombstone for ${note.id} is missing its assets`);
      if (data.path !== note.path || !sameLineRanges(data.ranges, note.ranges)) {
        throw new Error(`The proof tombstone for ${note.id} disagrees with its note`);
      }
      text = receiptLine({ path: data.path, ranges: data.ranges, label: null,
        recallId: data.recallId });
    } else throw new Error(`Unsupported record kind: ${note.kind}`);
    const bytes = new TextEncoder().encode(text);
    return { recordId: note.id, bytes, sha256: digest(bytes) };
  });
}
function sameLineRanges(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  return a.length === b.length && a.every((range, i) => range.startLine === b[i]?.startLine
    && range.endLineInclusive === b[i]?.endLineInclusive);
}
