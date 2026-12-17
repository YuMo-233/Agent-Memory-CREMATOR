
export type FoldItem =
  | { readonly kind: 'reasoning'; readonly text: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'skill'; readonly name: string; readonly text: string }
  | { readonly kind: 'folded'; readonly text: string }
  /**
   * A surface checkpoint written by a producer other than the original user
   * (a `user/message` whose source kind is not `user`). Its text is carried
   * into the fold under its own source kind so the pointers or excerpts a
   * prior compactor placed on the surface are not silently dropped when the
   * fold shadows them.
   */
  | { readonly kind: 'checkpoint'; readonly label: string; readonly text: string }
  /**
   * Content an earlier removal chose to keep (ADR-0101). It is text inside the
   * fold, never a `tool/result` row: the dsh restore requires call and result
   * rows to stay paired in order, and the fold is one `user` message. `label`
   * is the content's own label — a result's action line, or a call's arguments
   * label — so the kept block names what it carries.
   */
  | { readonly kind: 'kept'; readonly label: string; readonly text: string }
  | { readonly kind: 'action'; readonly line: string };

const FOLDED_PREAMBLE =
  '[cremator-folded v1] Earlier context folded: reasoning, assistant replies, user messages, loaded skills, and a one-line log of tool actions.';

function renderFoldItem(item: FoldItem): string {
  switch (item.kind) {
    case 'reasoning':
      return `[reasoning]\n${item.text.trim()}`;
    case 'assistant':
      return `[assistant]\n${item.text.trim()}`;
    case 'user':
      return `[user]\n${item.text.trim()}`;
    case 'skill':
      return `[skill ${item.name}]\n${item.text}`;
    case 'folded':
      return item.text.trim();
    case 'checkpoint': {
      const label = item.label.trim()
        .replace(/[^A-Za-z0-9_.:-]+/gu, '-')
        .slice(0, 64)
        .replace(/^-+|-+$/gu, '');
      return `[checkpoint ${label.length > 0 ? label : 'unknown'}]\n${item.text.trim()}`;
    }
    case 'kept':
      return `[kept ${item.label.trim()}]\n${item.text}`;
    case 'action':
      return item.line.trim().replace(/\r?\n+/gu, ' ');
  }
}

export function renderFoldedContext(items: readonly FoldItem[]): string {
  if (items.length === 0) return '';
  const blocks: string[] = [FOLDED_PREAMBLE];
  for (const item of items) {
    blocks.push(renderFoldItem(item));
  }
  return blocks.join('\n\n');
}
