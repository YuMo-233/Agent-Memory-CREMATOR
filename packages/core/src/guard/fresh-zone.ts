import type { RacoonsConfig } from "../config.js";
import type { FreshZone, SessionSnapshot } from "../types/transcript.js";


export function verifiedCold(snapshot: SessionSnapshot, nowMs?: number): boolean {
  if (snapshot.cache.kind !== "cold") return false;
  const boundary = snapshot.cache.boundary;
  return ["resume", "idle-past-ttl", "model-switch"].includes(boundary.kind)
    && Number.isFinite(boundary.observedAtMs) && boundary.observedAtMs >= 0
    && (nowMs === undefined || boundary.observedAtMs <= nowMs);
}
export function computeFreshZone(snapshot: SessionSnapshot, config: RacoonsConfig): FreshZone {
  const n = snapshot.nodes.length;
  let start = snapshot.cache.kind === "unknown" ? 0 : n;
  if (snapshot.cache.kind === "warm") {
    const watermark = snapshot.cache.watermarkNodeIndex;
    if (Number.isSafeInteger(watermark) && watermark >= 0 && watermark <= n) start = watermark;
  } else if (verifiedCold(snapshot)) start = 0;
  const maxNodes = config.freshZone.maxNodes;
  if (maxNodes !== null) start = Number.isSafeInteger(maxNodes) && maxNodes >= 0
    ? Math.max(start, n - maxNodes) : n;
  const maxBytes = config.freshZone.maxBytes;
  if (maxBytes !== null) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) start = n;
    else {
      let bytes = 0, suffixStart = n;
      while (suffixStart > start) {
        const node = snapshot.nodes[suffixStart - 1];
        if (node === undefined || bytes + node.bytes.length > maxBytes) break;
        bytes += node.bytes.length; suffixStart--;
      }
      start = Math.max(start, suffixStart);
    }
  }
  return { startNodeIndex: start, endNodeIndexExclusive: n };
}
