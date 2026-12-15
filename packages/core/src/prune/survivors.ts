
import type { NoteId, Sha256, UnitId } from "../types/identity.js";
import type { ToolResultNode } from "../types/transcript.js";
import { equalBytes, sliceBytes } from "../util/bytes.js";
import { sha256Sync } from "../util/hash.js";
import type { DedupeClass, DedupePlan } from "./dedupe/types.js";
import type { Level1Removal, Level1Rule } from "./types.js";

export interface UnitContent {
  readonly unitId: UnitId;
  readonly contentSha256: Sha256;
  readonly byteLength: number;
  readonly content?: Uint8Array;
}

export type CancellationReason =
  | "last-live-copy"
  | "survivor-removed";

export interface RemovalClaim<R extends string = string> {
  readonly unitId: UnitId;
  readonly rule: R;
  readonly survivorUnitId: UnitId | null;
  readonly cancelsOnContentLoss: boolean;
  readonly origin: RemovalOrigin;
}

export interface RemovalCancellation<R extends string = string> {
  readonly unitId: UnitId;
  readonly rule: R;
  readonly origin: RemovalOrigin;
  readonly reason: CancellationReason;
  readonly contentSha256: Sha256;
  readonly byteLength: number;
  readonly conflictsWithUnitId: UnitId | null;
}

export type RemovalOrigin = "l1" | "dedupe" | "l2";

export type PlanCancellation<R extends string = string> = RemovalCancellation<R>;

export function locateContents(
  units: readonly {
    readonly id: UnitId;
    readonly nodeId: string;
    readonly source: { readonly sha256: string; readonly byteLength: number };
    readonly span: { readonly byteRange: {
      readonly startByte: number; readonly endByteExclusive: number } };
  }[],
  nodes: readonly ToolResultNode[],
): readonly UnitContent[] {
  const byId = new Map<string, ToolResultNode>();
  for (const node of nodes) if (!byId.has(node.id)) byId.set(node.id, node);
  const located: UnitContent[] = [];
  for (const unit of units) {
    const node = byId.get(unit.nodeId);
    if (node === undefined) continue;
    if (unit.source.sha256 !== node.sha256 || unit.source.byteLength !== node.bytes.length) continue;
    const { startByte, endByteExclusive } = unit.span.byteRange;
    if (!Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByteExclusive)) continue;
    if (startByte < 0 || endByteExclusive <= startByte || endByteExclusive > node.bytes.length) continue;
    const content = sliceBytes(node.bytes, startByte, endByteExclusive);
    located.push({ unitId: unit.id, contentSha256: sha256Sync(content),
      byteLength: content.length, content });
  }
  return located;
}

export function contentIdentities(copies: readonly UnitContent[]): readonly UnitContent[] {
  return copies.map(copy => ({
    unitId: copy.unitId, contentSha256: copy.contentSha256, byteLength: copy.byteLength,
  }));
}

export function unlocatedIdentities(
  units: readonly {
    readonly id: UnitId;
    readonly byteLength: number;
    readonly source: { readonly sha256: string };
  }[],
  located: readonly UnitContent[],
): readonly UnitContent[] {
  const locatedIds = new Set(located.map(copy => copy.unitId));
  const identities: UnitContent[] = [];
  for (const unit of units) {
    if (locatedIds.has(unit.id)) continue;
    identities.push({ unitId: unit.id, contentSha256: unit.source.sha256,
      byteLength: unit.byteLength });
  }
  return identities;
}

export function l1Claims(
  removals: readonly Level1Removal[],
): readonly RemovalClaim<Level1Rule>[] {
  return removals.map(removal => {
    if (removal.rule === "stale-exact-reread") {
      return { unitId: removal.unitId, rule: removal.rule, origin: "l1" as const,
        survivorUnitId: removal.proof.survivorUnitId, cancelsOnContentLoss: true };
    }
    if (removal.rule === "byte-identical-duplicates") {
      return { unitId: removal.unitId, rule: removal.rule, origin: "l1" as const,
        survivorUnitId: removal.proof.keptUnitId, cancelsOnContentLoss: true };
    }
    return { unitId: removal.unitId, rule: removal.rule, origin: "l1" as const,
      survivorUnitId: null, cancelsOnContentLoss: false };
  });
}

export function dedupeClaims(plan: DedupePlan): readonly RemovalClaim<DedupeClass>[] {
  return plan.removals.map(removal => ({
    unitId: removal.unitId, rule: removal.rule, origin: "dedupe" as const,
    survivorUnitId: removal.proof.witnessUnitId,
    cancelsOnContentLoss: removal.rule !== "call-echo",
  }));
}

export function gateRemovals<R extends string>(
  copies: readonly UnitContent[],
  claims: readonly RemovalClaim<R>[],
  unlocated: readonly UnitContent[] = [],
): readonly RemovalCancellation<R>[] {
  const byUnit = new Map<UnitId, UnitContent>();
  for (const copy of copies) if (!byUnit.has(copy.unitId)) byUnit.set(copy.unitId, copy);
  const byClaim = new Map<UnitId, RemovalClaim<R>>();
  for (const claim of claims) if (!byClaim.has(claim.unitId)) byClaim.set(claim.unitId, claim);

  const planned = new Set(claims.map(claim => claim.unitId));
  const cancellations: RemovalCancellation<R>[] = [];
  const cancel = (
    claim: RemovalClaim<R>, reason: CancellationReason, conflictsWithUnitId: UnitId | null,
  ): void => {
    planned.delete(claim.unitId);
    const copy = byUnit.get(claim.unitId);
    cancellations.push({
      unitId: claim.unitId, rule: claim.rule, reason, origin: claim.origin,
      contentSha256: copy?.contentSha256 ?? "",
      byteLength: copy?.byteLength ?? 0,
      conflictsWithUnitId,
    });
  };

  for (let changed = true; changed;) {
    changed = false;
    for (const claim of claims) {
      if (!planned.has(claim.unitId)) continue;
      const survivor = claim.survivorUnitId;
      if (survivor === null || survivor === claim.unitId) continue;
      if (!planned.has(survivor)) continue;
      cancel(claim, "survivor-removed", survivor);
      changed = true;
    }
  }

  for (const members of contentClasses(copies)) {
    const head = members[0];
    if (head === undefined) continue;
    const hasUnlocatedTwin = unlocated.some(copy => sameContent(head, copy));
    if (members.length < 2 && !hasUnlocatedTwin) continue;
    const classClaims: RemovalClaim<R>[] = [];
    let everyMemberPlanned = true;
    for (const member of members) {
      const claim = byClaim.get(member.unitId);
      if (claim === undefined || !planned.has(member.unitId)) { everyMemberPlanned = false; break; }
      classClaims.push(claim);
    }
    if (!everyMemberPlanned) continue;
    const newest = [...classClaims].reverse().find(claim => claim.cancelsOnContentLoss);
    if (newest !== undefined) cancel(newest, "last-live-copy", null);
  }
  return cancellations;
}

export function planCancellations<R extends string>(
  cancellations: readonly RemovalCancellation<R>[],
): readonly PlanCancellation[] {
  return cancellations.map(cancellation => ({ ...cancellation }));
}

function contentClasses(copies: readonly UnitContent[]): readonly (readonly UnitContent[])[] {
  const classes: UnitContent[][] = [];
  const byContent = new Map<string, UnitContent[][]>();
  for (const copy of copies) {
    const key = `${copy.contentSha256}:${copy.byteLength}`;
    const bucket = byContent.get(key);
    const match = bucket?.find(members => {
      const head = members[0];
      return head !== undefined && sameContent(head, copy);
    });
    if (match === undefined) {
      const fresh = [copy];
      classes.push(fresh);
      if (bucket === undefined) byContent.set(key, [fresh]);
      else bucket.push(fresh);
    } else match.push(copy);
  }
  return classes;
}

function sameContent(left: UnitContent, right: UnitContent): boolean {
  if (left.contentSha256 !== right.contentSha256) return false;
  if (left.byteLength !== right.byteLength) return false;
  if (left.content !== undefined && right.content !== undefined) {
    return equalBytes(left.content, right.content);
  }
  return true;
}

export type CancellationNoteId = NoteId;
