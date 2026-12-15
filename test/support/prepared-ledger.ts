import { canonicalManifestBytes, sha256Sync } from '@cremator/core';
import type { Ledger, LedgerEntry } from '@cremator/core';

export function preparableApplication(sessionId: string, nodeId: string, bodyText: string,
  baseRevision: string): {
    readonly application: Record<string, unknown>;
    readonly recallId: string;
    readonly body: Uint8Array;
    readonly applicationSha256: string;
  } {
  const body = new TextEncoder().encode(bodyText);
  const shas = sha256Sync(body);
  const manifest = { version: 1 as const, sessionId,
    parts: [{ source: { nodeId, sha256: shas, byteLength: body.byteLength },
      blobSha256: shas,
      removedRanges: [{ range: { startByte: 0, endByteExclusive: body.byteLength },
        sha256: shas }] }] };
  const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
  const recallId = `recall:sha256:${manifestSha256}`;
  const applicationSha256 = sha256Sync(new TextEncoder().encode(`application-${nodeId}`));
  return {
    application: { sessionId, eventId: `event-${nodeId}`, baseRevision, phase: 'entry',
      applicationSha256,
      archives: [{ ruleId: 'cap', removalId: `removal-${nodeId}`, operationKind: 'cap',
        episodeId: null, title: 'Original body',
        recall: { id: recallId as never, manifestSha256: manifestSha256 as never,
          manifest,
          parts: [{ source: { nodeId, sha256: shas, byteLength: body.byteLength },
            bytes: body, removedRanges: [{ range: { startByte: 0, endByteExclusive: body.byteLength },
              sha256: shas }] }] } }],
      appendRecords: [], sealedEpisodeIds: [] },
    recallId, body, applicationSha256,
  };
}

export async function ledgerRows(ledger: Ledger, sessionId: string): Promise<LedgerEntry[]> {
  const rows: LedgerEntry[] = [];
  for await (const row of ledger.events(sessionId)) rows.push(row);
  return rows;
}

