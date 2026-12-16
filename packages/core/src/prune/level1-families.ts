
import type { Episode } from "../episodes/types.js";
import type { Sha256, UnitId } from "../types/identity.js";
import type { ToolResultNode } from "../types/transcript.js";
import { equalBytes } from "../util/bytes.js";
import type { ProcessingUnit } from "../units/types.js";
import type {
  ByteIdenticalDuplicatesProof,
  ClosedEpisodeProof,
  Level1Removal,
  StaleExactRereadProof,
} from "./types.js";

export interface LocatedUnit {
  readonly unit: ProcessingUnit;
  readonly node: ToolResultNode;
  readonly content: Uint8Array;
  readonly contentSha256: Sha256;
}

interface ClosedMissEpisode {
  readonly episode: Episode;
  readonly closeReason: NonNullable<Episode["closeReason"]>;
  readonly closedAtStep: number;
}

function closedMissEpisode(episode: Episode): ClosedMissEpisode | null {
  if (
    episode.status !== "closed" ||
    episode.hitNodeIds.length > 0 ||
    episode.paths.some(path => path.outcome === "hit") ||
    episode.missNodeIds.length === 0 ||
    episode.closedAtStep === null ||
    episode.closeReason === null
  ) {
    return null;
  }
  return { episode, closeReason: episode.closeReason, closedAtStep: episode.closedAtStep };
}

export function planClosedEpisodes(
  located: readonly LocatedUnit[],
  episodes: readonly Episode[],
  removed: Map<UnitId, Level1Removal>,
): void {
  const byNode = new Map<string, ClosedMissEpisode>();
  for (const episode of episodes) {
    const closed = closedMissEpisode(episode);
    if (closed === null) continue;
    for (const nodeId of episode.missNodeIds) {
      if (!byNode.has(nodeId)) byNode.set(nodeId, closed);
    }
  }
  if (byNode.size === 0) return;

  for (const entry of located) {
    if (removed.has(entry.unit.id)) continue;
    const closed = byNode.get(entry.node.id);
    if (closed === undefined) continue;
    const { episode } = closed;
    const proof: ClosedEpisodeProof = {
      rule: "closed-episode",
      episodeId: episode.id,
      targetKey: episode.target.key,
      closeReason: closed.closeReason,
      closedAtStep: closed.closedAtStep,
      missNodeIds: [...episode.missNodeIds],
      nodeId: entry.node.id,
    };
    removed.set(entry.unit.id, { unitId: entry.unit.id, rule: "closed-episode", proof });
  }
}

export function planStaleRereads(
  located: readonly LocatedUnit[],
  removed: Map<UnitId, Level1Removal>,
): void {
  const groups = new Map<string, LocatedUnit[]>();
  for (const entry of located) {
    if (removed.has(entry.unit.id)) continue;
    const target = entry.node.evidence.target;
    if (entry.node.evidence.kind !== "read") continue;
    if (target === null || target.key.length === 0) continue;
    const group = groups.get(target.key);
    if (group === undefined) groups.set(target.key, [entry]);
    else group.push(entry);
  }

  for (const [targetKey, group] of groups) {
    if (group.length < 2) continue;
    const newestByContent = new Map<string, LocatedUnit[]>();
    for (let index = group.length - 1; index >= 0; index -= 1) {
      const candidate = group[index];
      if (candidate === undefined) continue;
      const key = `${candidate.contentSha256}:${candidate.content.length}`;
      const bucket = newestByContent.get(key);
      const newest = bucket?.find(kept => equalBytes(kept.content, candidate.content));
      if (newest === undefined) {
        if (bucket === undefined) newestByContent.set(key, [candidate]);
        else bucket.push(candidate);
        continue;
      }
      const proof: StaleExactRereadProof = {
        rule: "stale-exact-reread",
        targetKey,
        contentSha256: candidate.contentSha256,
        byteLength: candidate.content.length,
        survivorUnitId: newest.unit.id,
        survivorNodeId: newest.node.id,
      };
      removed.set(candidate.unit.id, { unitId: candidate.unit.id, rule: "stale-exact-reread", proof });
    }
  }
}

export function planDuplicates(
  located: readonly LocatedUnit[],
  removed: Map<UnitId, Level1Removal>,
): void {
  const classes: LocatedUnit[][] = [];
  const byContent = new Map<string, LocatedUnit[][]>();
  for (const entry of located) {
    if (removed.has(entry.unit.id)) continue;
    const key = `${entry.contentSha256}:${entry.content.length}`;
    const bucket = byContent.get(key);
    const match = bucket?.find(members => {
      const head = members[0];
      return head !== undefined && equalBytes(head.content, entry.content);
    });
    if (match === undefined) {
      const fresh = [entry];
      classes.push(fresh);
      if (bucket === undefined) byContent.set(key, [fresh]);
      else bucket.push(fresh);
    } else match.push(entry);
  }

  for (const members of classes) {
    const head = members[0];
    if (head === undefined || members.length < 2) continue;
    const classProof = {
      contentSha256: head.contentSha256,
      byteLength: head.content.length,
      keptUnitId: head.unit.id,
      removedUnitIds: members.slice(1).map(member => member.unit.id),
    };
    for (const member of members.slice(1)) {
      const proof: ByteIdenticalDuplicatesProof = {
        rule: "byte-identical-duplicates",
        ...classProof,
      };
      removed.set(member.unit.id, { unitId: member.unit.id, rule: "byte-identical-duplicates", proof });
    }
  }
}
