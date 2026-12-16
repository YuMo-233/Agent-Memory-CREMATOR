const RECEIPT_LINE = /^\[not retained\] .+ · necromancy recall:sha256:[0-9a-f]{64}$/u;

export const RECEIPT_LINE_PREFIX = '[not retained] ';

export function isReceiptShapeText(text: string): boolean {
  const lines = text.split('\n');
  while (lines.length > 0 && (lines[lines.length - 1] ?? '') === '') lines.pop();
  if (lines.length !== 1) return false;
  const line = (lines[0] ?? '').endsWith('\r') ? (lines[0] ?? '').slice(0, -1) : lines[0] ?? '';
  return RECEIPT_LINE.test(line);
}
