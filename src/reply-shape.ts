
import { jsonl20AnswerLinesOf } from '@cremator/core';

export type ReplyShapeName =
  | 'jsonl' | 'json-document' | 'fenced' | 'prose-mixed' | 'empty' | 'unparsable';

const REPLY_EXCERPT_CHARS = 160;

export interface ReplyShapeFields {
  readonly replyHead: string;
  readonly replyTail: string;
  readonly replyChars: number;
  readonly replyLines: number;
  readonly replyShape: ReplyShapeName;
}

export function replyShapeOf(text: string): ReplyShapeFields {
  const trimmed = text.trim();
  const lines = trimmed === ''
    ? []
    : trimmed.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '');
  let shape: ReplyShapeName;
  if (lines.length === 0) shape = 'empty';
  else if (trimmed.startsWith('```')) shape = 'fenced';
  else if (parsesAsWholeDocument(trimmed)) shape = 'json-document';
  else {
    const read = jsonl20AnswerLinesOf(text).map(line => parsesAsObjectLine(line));
    shape = read.length > 0 && read.every(entry => entry) ? 'jsonl'
      : read.some(entry => entry) ? 'prose-mixed'
      : 'unparsable';
  }
  return {
    replyHead: text.slice(0, REPLY_EXCERPT_CHARS),
    replyTail: text.slice(-REPLY_EXCERPT_CHARS),
    replyChars: text.length,
    replyLines: lines.length,
    replyShape: shape,
  };
}

function parsesAsWholeDocument(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function parsesAsObjectLine(line: string): boolean {
  let candidate: unknown;
  try {
    candidate = JSON.parse(line);
  } catch {
    const open = openObjectDepthOf(line);
    if (open <= 0) return false;
    try {
      candidate = JSON.parse(line + '}'.repeat(open));
    } catch {
      return false;
    }
  }
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);
}

function openObjectDepthOf(line: string): number {
  let depth = 0;
  let inString = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (inString) {
      if (char === '\\') at += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  return depth;
}
