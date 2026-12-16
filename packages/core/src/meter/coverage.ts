import type { NodeId } from "../types/identity.js";
import type { PathEvidence, ToolResultNode } from "../types/transcript.js";


export interface PathCoverage {
  readonly pathKey: string;
  readonly bytes: number;
  readonly hitBytes: number;
  readonly missBytes: number;
  readonly unknownBytes: number;
  readonly observations: number;
}

interface Tally {
  bytes: number;
  hitBytes: number;
  missBytes: number;
  unknownBytes: number;
  observations: number;
}

interface Claim {
  readonly outcome: PathEvidence["outcome"];
  readonly reported: number | null;
}

function emptyTally(): Tally {
  return { bytes: 0, hitBytes: 0, missBytes: 0, unknownBytes: 0, observations: 0 };
}

function observedBytes(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export class CoverageMeter {
  readonly #recorded = new Set<NodeId>();
  readonly #paths = new Map<string, Tally>();
  #unattributedBytes = 0;

  record(node: ToolResultNode): boolean {
    if (this.#recorded.has(node.id)) return false;
    this.#recorded.add(node.id);

    const resultBytes = node.bytes.length;
    const claims = new Map<string, Claim>();
    for (const path of node.evidence.paths) {
      if (path.pathKey.trim() === "") continue;
      if (claims.has(path.pathKey)) continue;
      claims.set(path.pathKey, { outcome: path.outcome, reported: observedBytes(path.byteLength) });
    }

    const singlePathShare = claims.size === 1 ? resultBytes : 0;
    let attributed = 0;
    for (const [pathKey, claim] of claims) {
      const bytes = claim.reported ?? singlePathShare;
      attributed += bytes;
      const tally = this.#paths.get(pathKey) ?? emptyTally();
      tally.bytes += bytes;
      tally.observations += 1;
      if (claim.outcome === "hit") tally.hitBytes += bytes;
      else if (claim.outcome === "miss") tally.missBytes += bytes;
      else tally.unknownBytes += bytes;
      this.#paths.set(pathKey, tally);
    }
    this.#unattributedBytes += Math.max(0, resultBytes - attributed);
    return true;
  }

  bytesByPath(): readonly PathCoverage[] {
    return Object.freeze([...this.#paths.entries()]
      .sort(([left], [right]) => compareKeys(left, right))
      .map(([pathKey, tally]) => Object.freeze({
        pathKey, bytes: tally.bytes, hitBytes: tally.hitBytes,
        missBytes: tally.missBytes, unknownBytes: tally.unknownBytes,
        observations: tally.observations,
      })));
  }

  total(): number {
    let bytes = 0;
    for (const tally of this.#paths.values()) bytes += tally.bytes;
    return bytes;
  }

  unattributedBytes(): number {
    return this.#unattributedBytes;
  }
}
