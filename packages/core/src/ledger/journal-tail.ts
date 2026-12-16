import { closeSync, fstatSync, openSync, readSync } from "node:fs";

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
      const lines = text.endsWith("\n") ? text.split("\n") : text.split("\n").slice(0, -1);
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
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
          } catch {  }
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
