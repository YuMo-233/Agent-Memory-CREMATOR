
export function summaryInstruction(part: number): string {
  if (part === 1) {
    return [
      'Write checkpoint part 1 summarizing the conversation above.',
      'Preserve the initial user task, explicit constraints, decisions, exact file paths, commands, identifiers, error strings, and numbers.',
      'Reply wrapped in <cremator-summary part="1">...</cremator-summary>.',
    ].join(' ');
  }
  const prev = part - 1;
  return [
    `Checkpoint parts 1..${prev} above stay verbatim in front; do not restate them.`,
    `Summarize ONLY the conversation after </cremator-summary> of part ${prev} into checkpoint part ${part}.`,
    'Preserve exact file paths, commands, identifiers, error strings, numbers, and corrections.',
    `Reply wrapped in <cremator-summary part="${part}">...</cremator-summary>.`,
  ].join(' ');
}

export function wrapSummary(part: number, raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  const openTag = `<cremator-summary part="${part}">`;
  const closeTag = '</cremator-summary>';
  const open = /^<cremator-summary(?:\s[^>]*)?>/u.exec(trimmed);
  if (open !== null && trimmed.endsWith(closeTag)) {
    const body = trimmed.slice(open[0].length, trimmed.length - closeTag.length);
    if (body.trim().length === 0) return '';
  }
  if (trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)) {
    return trimmed;
  }
  return `${openTag}\n${trimmed}\n${closeTag}`;
}

export function summaryPartOf(text: string): number | null {
  const match = /<cremator-summary\s+part="(\d+)">/u.exec(text);
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}
