import { closeSync, fsyncSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { hasCode } from "./integrity.js";

export function fsyncFile(path: string): void {
  const fd = openSync(path, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function syncDirectoryChain(path: string): void {
  for (let current = path; ; current = dirname(current)) {
    syncDirectory(current);
    if (dirname(current) === current) return;
  }
}

function syncDirectory(path: string): void {
  let fd: number;
  try { fd = openSync(path, "r"); }
  catch (error) {
    if (process.platform === "win32" &&
        (hasCode(error, "EISDIR") || hasCode(error, "EPERM") || hasCode(error, "EACCES"))) return;
    throw error;
  }
  try { fsyncSync(fd); }
  catch (error) {
    if (!(process.platform === "win32" &&
        (hasCode(error, "EINVAL") || hasCode(error, "EPERM") || hasCode(error, "EBADF")))) throw error;
  } finally { closeSync(fd); }
}
