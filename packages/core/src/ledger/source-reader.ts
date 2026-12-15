import { readFile } from "node:fs/promises";
import type { Bytes, RecallId } from "../types/identity.js";
import { sha256 } from "../util/hash.js";
import { hasCode, storageError } from "./integrity.js";
import type { RecallManifest } from "./manifest.js";
import type { LedgerSourceReader, SourceFallbackRequest } from "./types.js";
import { LedgerError } from "./types.js";

export interface IndexedRecall {
  readonly recallId: RecallId;
  readonly manifest: RecallManifest;
  readonly paths: readonly string[];
}

export interface IndexedSourceReader extends LedgerSourceReader {
  locate(id: RecallId): IndexedRecall | null;
}

export function asIndexedSourceReader(reader: LedgerSourceReader): IndexedSourceReader | null {
  const candidate = reader as Partial<IndexedSourceReader>;
  return typeof candidate.locate === "function" ? reader as IndexedSourceReader : null;
}

export class FileSourceReader implements IndexedSourceReader {
  readonly #recalls: ReadonlyMap<RecallId, IndexedRecall>;

  constructor(recalls: readonly IndexedRecall[]) {
    const index = new Map<RecallId, IndexedRecall>();
    for (const recall of recalls) {
      if (index.has(recall.recallId)) {
        throw new LedgerError("hash-mismatch", `Two source records for ${recall.recallId}`);
      }
      index.set(recall.recallId, recall);
    }
    this.#recalls = index;
  }

  locate(id: RecallId): IndexedRecall | null {
    return this.#recalls.get(id) ?? null;
  }

  async read(request: SourceFallbackRequest): Promise<Bytes> {
    let bytes: Bytes;
    try {
      bytes = new Uint8Array(await readFile(request.path));
    } catch (error) {
      if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) {
        throw new LedgerError("not-found", `Missing source file ${request.path}`, { cause: error });
      }
      throw storageError(error, `Cannot read source file ${request.path}`);
    }
    if (bytes.byteLength !== request.source.byteLength ||
        await sha256(bytes) !== request.source.sha256) {
      throw new LedgerError("hash-mismatch", `Source file changed: ${request.path}`);
    }
    return bytes;
  }
}
