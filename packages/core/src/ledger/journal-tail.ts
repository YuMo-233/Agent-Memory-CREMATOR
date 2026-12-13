import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/**
 * A bounded JSONL tail reader shared by every journal file (ISSUE-1428 /
 * ADR-0144). It opens one file, reads backwards in chunks, and parses only the
 * last `limit` complete lines. It never lists the sessions folder and never
 * reads another file, so reading one session cannot cross into another
 * session's log. A missing or unreadable file is empty.
 *
 * It sits under `ledger/` because the purity gate (PRD S7) lets only the ledger
 * touch `node:fs`; the dsh and OpenCode journal files import it from
 * `@cremator/core` instead of keeping a copy each.
 */
export function readRecentJournal(path: string,
  limit: number): readonly Readonly<Record<string, unknown>>[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const keep = Math.max(1, Math.floor(limit));
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    let window = 64 * 1024;
    for (;;) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.allocUnsafe(size - start);
      const read = readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.subarray(0, read).toString("utf8");
      // A write is one complete line; a tail with no newline is a torn write and
      // is dropped rather than parsed as a record.
      const lines = text.endsWith("\n") ? text.split("\n") : text.split("\n").slice(0, -1);
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      // The first line is partial when the window starts mid-file; every later
      // line is complete. Drop the partial and require one line more than asked.
      // A window that happens to start just after a newline keeps its first line.
      let startsAtLine = start === 0;
      if (!startsAtLine) {
        const previous = Buffer.allocUnsafe(1);
        startsAtLine = readSync(fd, previous, 0, 1, start - 1) === 1
          && previous[0] === 0x0a;
      }
      if (!startsAtLine) lines.shift();
      if (start === 0 || lines.length > keep) {
        const out: Readonly<Record<string, unknown>>[] = [];
        for (const line of lines.slice(-keep)) {
          if (line.trim() === "") continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              out.push(parsed as Readonly<Record<string, unknown>>);
            }
          } catch { /* a malformed line is not a record */ }
        }
        return out;
      }
      if (window >= size) return [];
      window = Math.min(size, window * 2);
    }
  } finally {
    closeSync(fd);
  }
}
