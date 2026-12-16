
export const NATIVE_COMPACTION_IDS = ['compaction-basic', 'tool-result-pruner'] as const;

export const COMPACTION_GROUP_ID = 'compaction';

export const CREMATOR_ROW_ID = 'cremator-compaction';

export const CREMATOR_ROW_NAME = 'cremator-dsh/compaction';

export interface PresetOverride {
  readonly presetId: string;
  readonly lines: readonly string[];
  readonly disabled: readonly string[];
}

export type PresetEdit =
  | { readonly status: 'ok'; readonly override: PresetOverride }
  | { readonly status: 'skip'; readonly reason: string }
  | { readonly status: 'error'; readonly reason: string };

function indentOf(line: string): number {
  return /^[ \t]*/u.exec(line)?.[0].length ?? 0;
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

function isComment(line: string): boolean {
  return line.trimStart().startsWith('#');
}

function blockEnd(lines: readonly string[], from: number, indent: number): number {
  for (let index = from + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (isBlank(line) || isComment(line)) continue;
    if (indentOf(line) <= indent) return index;
  }
  return lines.length;
}

function itemPattern(id: string): RegExp {
  return new RegExp(`^([ \\t]+)-\\s+id:\\s*['"]?${id}['"]?\\s*$`, 'u');
}

function findItem(lines: readonly string[], id: string, indent: number, end: number): number {
  const pattern = itemPattern(id);
  for (let index = 0; index < end; index += 1) {
    const line = lines[index] ?? '';
    if (indentOf(line) !== indent) continue;
    if (pattern.test(line)) return index;
  }
  return -1;
}

function presetIdOf(lines: readonly string[], from: number): string | null {
  for (let index = from; index < lines.length; index += 1) {
    const match = /^[ \t]+-\s+id:\s*['"]?(preset-[a-z0-9][a-z0-9-]*)['"]?\s*$/u
      .exec(lines[index] ?? '');
    if (match !== null) return match[1] ?? null;
  }
  return null;
}

export function buildPresetOverride(text: string): PresetEdit {
  const lines = text.split(/\r?\n/u);
  const presetId = presetIdOf(lines, 0);
  if (presetId === null) {
    return { status: 'error', reason: 'the preset file declares no preset-<id> row' };
  }
  const insertAt = lines.findIndex(line => /^[ \t]*-[ \t]+insert:[ \t]*$/u.test(line));
  if (insertAt < 0) {
    return { status: 'error', reason: 'the preset file has no insert list' };
  }
  const itemAt = lines.findIndex((line, index) => index > insertAt
    && indentOf(line) > 0 && itemPattern(presetId).test(line));
  if (itemAt < 0) {
    return { status: 'error', reason: `the ${presetId} row is not inside the insert list` };
  }
  const itemIndent = indentOf(lines[itemAt] ?? '');
  const itemEnd = blockEnd(lines, itemAt, itemIndent);
  let groupIndex = -1;
  for (let index = itemAt + 1; index < itemEnd; index += 1) {
    const line = lines[index] ?? '';
    if (indentOf(line) <= itemIndent) continue;
    if (itemPattern(COMPACTION_GROUP_ID).test(line)) { groupIndex = index; break; }
  }
  if (groupIndex < 0) {
    return { status: 'skip', reason: `${presetId} declares no ${COMPACTION_GROUP_ID} group` };
  }
  const groupIndent = indentOf(lines[groupIndex] ?? '');
  const groupEnd = blockEnd(lines, groupIndex, groupIndent);
  let childIndent = -1;
  for (let index = groupIndex + 1; index < groupEnd; index += 1) {
    const line = lines[index] ?? '';
    if (indentOf(line) <= groupIndent) continue;
    if (/^[ \t]+-[ \t]+id:/u.test(line)) { childIndent = indentOf(line); break; }
  }
  if (childIndent < 0) {
    return { status: 'error', reason: `the ${COMPACTION_GROUP_ID} group of ${presetId} lists no plugins` };
  }
  const itemLines = lines.slice(itemAt, itemEnd).map(line => line);
  const offset = itemAt;
  const localGroup = groupIndex - offset;
  const localGroupEnd = groupEnd - offset;
  const disabled: string[] = [];
  const insertions: { at: number; lines: string[] }[] = [];
  for (const id of NATIVE_COMPACTION_IDS) {
    const at = findItem(itemLines, id, childIndent, localGroupEnd);
    if (at < 0) continue;
    const end = blockEnd(itemLines, at, childIndent);
    const hasDisabled = itemLines.slice(at, end)
      .some(line => /^[ \t]+disabled:/u.test(line));
    disabled.push(id);
    if (hasDisabled) continue;
    insertions.push({ at: at + 1, lines: [`${' '.repeat(childIndent + 2)}disabled: true`] });
  }
  if (disabled.length === 0) {
    return { status: 'skip', reason: `${presetId} declares no native compaction row` };
  }
  const already = findItem(itemLines, CREMATOR_ROW_ID, childIndent, localGroupEnd);
  if (already < 0) {
    let last = localGroupEnd;
    for (let index = localGroupEnd - 1; index > localGroup; index -= 1) {
      const line = itemLines[index] ?? '';
      if (isBlank(line) || isComment(line)) continue;
      last = index + 1;
      break;
    }
    insertions.push({ at: last, lines: [
      `${' '.repeat(childIndent)}- id: ${CREMATOR_ROW_ID}`,
      `${' '.repeat(childIndent + 2)}# takes the compaction slot from the native rows above`,
      `${' '.repeat(childIndent + 2)}name: '${CREMATOR_ROW_NAME}'`,
    ] });
  }
  insertions.sort((left, right) => right.at - left.at);
  for (const insertion of insertions) {
    itemLines.splice(insertion.at, 0, ...insertion.lines);
  }
  const dedented = itemLines.map(line => {
    if (isBlank(line)) return '';
    if (indentOf(line) < itemIndent) return line.trimStart();
    return line.slice(itemIndent);
  });
  while (dedented.length > 0 && dedented[dedented.length - 1] === '') dedented.pop();
  return { status: 'ok', override: { presetId, lines: dedented, disabled } };
}
