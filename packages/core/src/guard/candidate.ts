import { negativeFact, receiptLine } from "../rules/assets.js";
import type { Note } from "../rules/types.js";
import { freedBytesOf, revertCost } from "../revert/cost.js";
import type { RevertAppend, RevertNodeAppend } from "../revert/types.js";
import type { NodeId, NoteId, UnitId } from "../types/identity.js";
import type { CheckContext } from "./context.js";
import type { RevertApplication } from "./checks-revert.js";
import { makeRecall } from "./recall.js";
import { renderRecords, renderedNoteId } from "./render.js";
import type { ProofReceiptAssets, ReceiptAssets, RecordAssets } from "./render.js";
import type { ArchiveRecord, RenderedRecord, Replacement } from "./types.js";
import type { RecallRecord } from "../ledger/manifest.js";

type NegativeAssets = RecordAssets["negative"] extends ReadonlyMap<string, infer V> ? V : never;

interface ForgottenReceipt {
  readonly unitId: UnitId;
  readonly nodeId: NodeId;
  readonly record: RenderedRecord;
  readonly freedBytes: number;
}

export interface Candidate {
  readonly replacements: Replacement[];
  readonly appendRecords: RenderedRecord[];
  readonly archives: ArchiveRecord[];
  readonly sealedEpisodeIds: string[];
  readonly expectedGenerated: ReadonlyMap<string, Uint8Array>;
  readonly expectedRecords: ReadonlyMap<string, Uint8Array>;
  readonly revert: RevertApplication | null;
}
export async function buildCandidate(c: CheckContext): Promise<Candidate> {
  const replacements: Replacement[] = [], appendRecords: RenderedRecord[] = [], archives: ArchiveRecord[] = [];
  const sealedEpisodeIds: string[] = [];
  const expectedGenerated = new Map<string, Uint8Array>(), expectedRecords = new Map<string, Uint8Array>();
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const forgotten = new Map<NoteId, ForgottenReceipt>();
  for (const plan of c.value.plans) for (const op of plan.operations) {
    const originalNote = plan.notes.find(n => n.id === op.noteId);
    if (originalNote === undefined) throw new Error("Missing checked note");
    const note: Note = { ...originalNote, id: renderedNoteId(c.value, plan.ruleId, originalNote.id) };
    const negative = new Map<string, NegativeAssets>();
    if (op.kind === "seal" && op.mode === "append") {
      const episode = c.episodes.find(e => e.id === op.episodeId);
      if (episode === undefined) throw new Error("Missing checked episode");
      const data = { target: episode.target.label, entries: episode.paths.filter(p => p.outcome === "miss") };
      negative.set(note.id, data);
      const rendered = renderRecords([note], { negative, receipt: new Map() })[0];
      if (rendered === undefined) throw new Error("Missing negative fact");
      appendRecords.push(rendered);
      expectedRecords.set(note.id, encode(negativeFact(data)));
      sealedEpisodeIds.push(episode.id);
    } else if (op.kind === "verdict" || op.kind === "proof") {
      const removal = plan.removals.find(r => r.id === op.removalId), source = removal?.sources[0];
      const node = source === undefined ? undefined : c.nodes.get(source.source.nodeId);
      if (removal === undefined || source === undefined || node === undefined || node.kind !== "tool-result") {
        throw new Error("Missing checked decision source");
      }
      if (forgotten.has(node.id)) throw new Error("Two reverted removals share one node");
      const recall = await makeRecall(c, removal);
      archives.push({ ruleId: plan.ruleId, removalId: removal.id, operationKind: op.kind,
        episodeId: null, title: removal.title, recall });
      const { record: rendered, expected } = op.kind === "verdict"
        ? renderVerdictReceipt(note, recall)
        : renderProofReceipt(note, recall);
      appendRecords.push(rendered);
      expectedRecords.set(rendered.recordId, expected);
      forgotten.set(node.id, { unitId: op.unitId, nodeId: node.id, record: rendered,
        freedBytes: freedBytesOf(source.ranges) });
    } else throw new Error("Unsupported operation reached the renderer");
  }
  return { replacements, appendRecords, archives, sealedEpisodeIds, expectedGenerated, expectedRecords,
    revert: planRevert(c, forgotten) };
}

function renderVerdictReceipt(note: Note, recall: RecallRecord): { record: RenderedRecord; expected: Uint8Array } {
  if (note.kind !== "receipt") throw new Error("A decision operation requires a tombstone");
  const receipt: ReceiptAssets = { path: note.path, ranges: note.ranges, label: note.label,
    recallId: recall.id };
  const rendered = renderRecords([note], {
    negative: new Map(), receipt: new Map<string, ReceiptAssets>([[note.id, receipt]]),
  })[0];
  if (rendered === undefined) throw new Error("Missing decision tombstone");
  return { record: rendered, expected: new TextEncoder().encode(receiptLine(receipt)) };
}

function renderProofReceipt(note: Note, recall: RecallRecord): { record: RenderedRecord; expected: Uint8Array } {
  if (note.kind !== "proof-receipt") throw new Error("A proof operation requires a proof tombstone");
  const receipt: ProofReceiptAssets = { path: note.path, ranges: note.ranges, recallId: recall.id };
  const rendered = renderRecords([note], {
    negative: new Map(), receipt: new Map(),
    proof: new Map<string, ProofReceiptAssets>([[note.id, receipt]]),
  })[0];
  if (rendered === undefined) throw new Error("Missing proof tombstone");
  return { record: rendered, expected: new TextEncoder().encode(receiptLine({
    path: receipt.path, ranges: receipt.ranges, label: null, recallId: receipt.recallId })) };
}

function planRevert(c: CheckContext, forgotten: ReadonlyMap<NoteId, ForgottenReceipt>): RevertApplication | null {
  if (forgotten.size === 0) return null;
  const nodes = c.value.snapshot.nodes;
  const ordered: { readonly index: number; readonly entry: ForgottenReceipt }[] = [];
  for (const [nodeId, entry] of forgotten) {
    const index = nodes.findIndex(node => node.id === nodeId);
    if (index < 0) throw new Error("A reverted removal's source left the snapshot");
    ordered.push({ index, entry });
  }
  ordered.sort((a, b) => a.index - b.index);
  const forgottenIndices = new Set(ordered.map(item => item.index));
  const cutIndex = ordered[0]?.index ?? 0;
  const byNode = new Map(ordered.map(item => [nodes[item.index]?.id ?? "", item.entry]));
  const freedByIndex = new Map(ordered.map(item => [item.index, item.entry.freedBytes]));
  const survivors: NodeId[] = [], appends: RevertAppend[] = [], perNode: RevertNodeAppend[] = [];
  let anchor: NodeId | null = cutIndex > 0 ? (nodes[cutIndex - 1]?.id ?? null) : null;
  for (let index = cutIndex; index < nodes.length; index++) {
    const node = nodes[index];
    if (node === undefined) break;
    const receipt = byNode.get(node.id);
    if (receipt === undefined) { survivors.push(node.id); anchor = node.id; continue; }
    appends.push({ afterNodeId: anchor, noteId: receipt.record.recordId });
    perNode.push({ nodeId: node.id, noteId: receipt.record.recordId });
  }
  const cost = revertCost({
    nodes: nodes.map((node, index) => {
      const freed = freedByIndex.get(index);
      return { id: node.id, nodeId: node.id, byteLength: node.bytes.length,
        ...(freed === undefined ? {} : { freedByteLength: freed }) };
    }),
    forgotten: forgottenIndices,
    cutIndex,
    receiptBytes: index => {
      const node = nodes[index];
      return node === undefined ? 0 : (byNode.get(node.id)?.record.bytes.length ?? 0);
    },
  });
  return {
    plan: { cutIndex, survivors, appends, perNode, cost, baseRevision: c.value.snapshot.revision },
    unitIds: ordered.map(item => item.entry.unitId),
    receipts: ordered.map(item => item.entry.record),
  };
}
