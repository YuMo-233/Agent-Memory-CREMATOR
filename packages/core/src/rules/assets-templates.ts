
const NEGATIVE_FACT_TEMPLATE =
  "[search: <target>] not found in: <path> · <title or first heading> · <lines> · <size>, …";
export const NONE_MATCHED =
  "No match in these files for this target. Do not re-read them.";
const EMPTY_NEGATIVE_FACT_TEMPLATE = `[search: <target>] ${NONE_MATCHED}`;
const SPAN_MARKER_TEMPLATE =
  "[Showing lines X–Y of N in <path>. Full content restorable via necromancy id.]";
const RECEIPT_TEMPLATE =
  "[not retained] <path> <ranges> — about: <label> · necromancy <id>";
const RECEIPT_FLOOR_TEMPLATE =
  "[not retained] <path> <ranges> · necromancy <id>";

export const RECALL_TOOL_DESCRIPTION =
  "Injects your memory with a toolcall result you choose to forget earlier. DO NOT use"
  + " unless you need that exact result AND the tool can no longer be re-run normally.";

const PRUNE_ASK_PROMPT_LINES: readonly string[] = [
  "Memory management: decide what tool results above stay in your memory. Answer about every result listed in the table below. Each row starts with the index you answer with, then the call that made it and quotes from that unit's own lines.",
  "",
  "Answer with exactly one JSON object and no other text. Each key is a row's index; its value is that unit's decision:",
  "",
  '{"keepall":true}',
  '{"keeplines":[[2,3],"stale run notes: the superseded TODO and the old deploy host"]}',
  '{"forgetall":"a stale build log from the old host"}',
  "",
  "Assembled by row index:",
  "",
  '{"1":{"keepall":true},"2":{"forgetall":"a stale build log from the old host"},"3":{"keeplines":[[2,3],"stale run notes: the superseded TODO and the old deploy host"]}}',
  "",
  "keeplines keeps the named ranges (1-based, counted on that unit's own lines); the rest is replaced by a required summary, a few words, aim under 15, never over 25. forgetall replaces the whole unit with its summary. Answer every index exactly once; a missing, unknown or repeated key refuses that unit, and a refused unit keeps.",
  "",
  "Forget aggressively: drop anything no longer needed for work ahead; if you drop too much, the necromancy tool restores the exact bytes.",
];

export const PRUNE_ASK_SYSTEM_PROMPT = PRUNE_ASK_PROMPT_LINES.join("\n");

const PRUNE_ASK_OPENER = PRUNE_ASK_PROMPT_LINES[0] ?? "";
const PRUNE_ASK_AGGRESSIVELY = PRUNE_ASK_PROMPT_LINES[PRUNE_ASK_PROMPT_LINES.length - 1] ?? "";

const PRUNE_ASK_TWO_OPTION_PROMPT_LINES: readonly string[] = [
  PRUNE_ASK_OPENER,
  "",
  "Answer with exactly one JSON object and no other text. Each key is a row's index; "
    + "its value is that unit's decision:",
  "",
  '{"keepall":true}',
  '{"forgetall":"a stale build log from the old host"}',
  "",
  "Assembled by row index:",
  "",
  '{"1":{"keepall":true},"2":{"forgetall":"a stale build log from the old host"}}',
  "",
  "keepall keeps the whole result. forgetall replaces the whole result with its summary: a few "
    + "words, aim under 15, never over 25. There is no line-level option: a row is kept whole or "
    + "replaced whole, never partially. Answer every index exactly once; a missing, unknown or "
    + "repeated key refuses that unit, and a refused unit keeps.",
  "",
  PRUNE_ASK_AGGRESSIVELY,
];

export const PRUNE_ASK_TWO_OPTION_SYSTEM_PROMPT = PRUNE_ASK_TWO_OPTION_PROMPT_LINES.join("\n");

export const KEEP_WHOLE_SUMMARY = "None";

export const KEEP_WHOLE_RULE =
  "A whole result is kept by a keeplines answer over its whole range with forgotten "
  + `${KEEP_WHOLE_SUMMARY}; the range ends at that row's own L, the count its`
  + " [L line(s)] suffix shows.";

const PRUNE_ASK_NOKEEPALL_PROMPT_LINES: readonly string[] = [
  "Memory management: decide what tool results above stay in your memory. Answer about every result listed in the table below. Each row starts with the index you answer with, then the call that made it and quotes from that unit's own lines, and ends with that unit's line count in [L line(s)] form.",
  "",
  "Answer with exactly one JSON object and no other text. Each key is a row's index; its value is that unit's decision:",
  "",
  '{"forgetall":"a stale build log from the old host"}',
  '{"keeplines":[[2,3],"stale run notes: the superseded TODO and the old deploy host"]}',
  "Whole row (the example row has 6 lines; use that row's own [L]):",
  `{"keeplines":[[1,6],"${KEEP_WHOLE_SUMMARY}"]}`,
  "",
  "Assembled by row index (row 2 is six lines here):",
  "",
  `{"1":{"forgetall":"a stale build log from the old host"},"2":{"keeplines":[[1,6],"${KEEP_WHOLE_SUMMARY}"]}}`,
  "",
  "keeplines keeps the named ranges (1-based, counted on that unit's own lines, inside 1..L); the rest is replaced by a required forgotten value, a few words, aim under 15, never over 25. forgetall replaces the whole unit with its forgotten value. "
    + KEEP_WHOLE_RULE
    + " Answer every index exactly once; a missing, unknown or repeated key refuses that unit, and a refused unit keeps.",
  "",
  "Forget aggressively: drop anything no longer needed for work ahead; if you drop too much, the necromancy tool restores the exact bytes.",
];

export const PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT =
  PRUNE_ASK_NOKEEPALL_PROMPT_LINES.join("\n");

export const ENTRY_ASK_END_ANCHOR = "[[entry-ask-end:3f8b2d71c04e4a9db6e05c17]]";

export const PRUNE_ASK_JSONL_20_SLOT =
  "<rows: the table, one line per unit, each beginning with its index>";

export const PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET =
  "Drop anything future you no longer needed for work ahead; they can be restored anyway, but don't "
  + "wipe your memory empty, at least keep some reasoning lines that allows future you to know current "
  + "progress and task ahead. Across all rows, keep at most 70 percent of total lines.";
export const PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET =
  "Drop anything future you no longer needed for work ahead; they can be restored anyway, but don't "
  + "wipe your memory empty, at least keep some reasoning lines that allows future you to know current "
  + "progress and task ahead. Across all rows, keep at most 40 percent of total lines.";

const PRUNE_ASK_JSONL_20_NOKEEPALL_PROMPT_LINES = (target: string): readonly string[] => [
  "Memory management: decide which tool arguments, results, and reasoning blocks below stay in your "
    + "memory. Forgotten items are "
    + "purged from your memory, you will no longer remember it, but can be restored later with a "
    + "memory tool. Answer for every result in the table: "
    + "each row starts with the index you answer with, then the call that produced it, then quotes "
    + "from its own lines.",
  "",
  "Answer with one JSON object per row, one per line, and nothing else: no array, no commas "
    + "between lines, no markdown, no commentary. The key is that row's index as a string; the "
    + "value is that row's decision, an object with exactly one action key.",
  "",
  "Rules:",
  "1. One object per line. One row per object. Nothing else on the line.",
  "2. Exactly one action key per row: forgetall, or keeplines.",
  "3. forgetall and keeplines must also include 'forgotten': tombstone for what is being dropped and why.",
  "4. forgetall forgets the whole row. keeplines keeps the listed lines and forgets every line "
    + "not listed.",
  "5. keeplines is an ascending array of non-overlapping [start,end] pairs, integers, inside 1..L, "
    + "where L is that row's line count shown in the table. Use that row's own 1..L numbering, not "
    + "the line numbers printed inside the quoted content.",
  "6. forgotten is one line of plain text tombstone, try to keep it less than 50 words. It names "
    + "what is being dropped and why. It never describes the lines you keep. Use no raw newline. "
    + "Escape a double quote as \\\".",
  "7. Every row in the table appears exactly once. Add no other rows, keys, or text.",
  "8. Before sending, check each line: one object, one action key, 'forgotten' present when "
    + "forgetting, ranges ascending and inside the row, and each line parses as JSON on its own, "
    + "with both closing braces — the row object and its decision object.",
  `9. ${KEEP_WHOLE_RULE}`,
  "",
  "Answer format:",
  '{"1":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  "Row 2 has 6 lines here; a whole row uses its own L:",
  `{"2":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"3":{"keeplines":[[1,3],[11,18]],"forgotten":"the stale build log and the old host block"}}',
  "Answer Example:",
  "Row 1 has 6 lines here; a whole row uses its own L:",
  `{"1":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"2":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  '{"3":{"keeplines":[[1,3],[11,18],[37,40]],"forgotten":"the stale build log and the old host block"}}',
  '{"4":{"keeplines":[[5,12]],"forgotten":"the imports and the stale fixture setup"}}',
  'Never: {"1":{"forgetall":true},"2":{"forgetall":true}} — one object naming two rows is invalid.',
  "Each row is its own line.",
  "",
  target,
  "",
  PRUNE_ASK_JSONL_20_SLOT,
];

export const PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_PROMPT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET).join("\n");

export const PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_PROMPT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET).join("\n");

const PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT_LINES = (target: string): readonly string[] => [
  "Answer format:",
  '{"1":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  "Row 2 has 6 lines here; a whole row uses its own L:",
  `{"2":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"3":{"keeplines":[[1,3],[11,18]],"forgotten":"the stale build log and the old host block"}}',
  "Answer Example:",
  "Row 1 has 6 lines here; a whole row uses its own L:",
  `{"1":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"2":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  '{"3":{"keeplines":[[1,3],[11,18],[37,40]],"forgotten":"the stale build log and the old host block"}}',
  '{"4":{"keeplines":[[5,12]],"forgotten":"the imports and the stale fixture setup"}}',
  'Never: {"1":{"forgetall":true},"2":{"forgetall":true}} — one object naming two rows is invalid.',
  "Each row is its own line.",
  "",
  target,
  "",
  ENTRY_ASK_END_ANCHOR,
];

export const PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET).join("\n");

export const PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET).join("\n");

export const MODEL_FACING_STRINGS: readonly string[] = [
  NEGATIVE_FACT_TEMPLATE,
  NONE_MATCHED,
  EMPTY_NEGATIVE_FACT_TEMPLATE,
  SPAN_MARKER_TEMPLATE,
  RECEIPT_TEMPLATE,
  RECEIPT_FLOOR_TEMPLATE,
  RECALL_TOOL_DESCRIPTION,
  " lines",
  " bytes",
  "arguments",
  "reasoning",
];
