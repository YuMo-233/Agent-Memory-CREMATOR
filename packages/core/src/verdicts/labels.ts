import { oneLine } from "../rules/assets.js";

export const RECEIPT_LABEL_CHAR_LIMIT = 40;

export function enforcedLabelLimit(configured: number = RECEIPT_LABEL_CHAR_LIMIT): number {
  return Math.ceil(configured * 5 / 4);
}

export function normalizeLabel(label: string): string {
  return oneLine(label).trim();
}

export function labelIssue(
  label: string, configured: number = RECEIPT_LABEL_CHAR_LIMIT,
): "label-too-long" | null {
  return [...normalizeLabel(label)].length > enforcedLabelLimit(configured)
    ? "label-too-long" : null;
}

