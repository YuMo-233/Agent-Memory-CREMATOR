import assert from 'node:assert/strict';
import { runSuite, test } from '../../../test/support/cases.mjs';
import {
  ENTRY_ASK_END_ANCHOR, bulkTableAskMessage, PRUNE_ASK_TURN_KINDS,
  buildPruneAskRows, bulkTableRowsOf, PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET,
  PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET, renderPruneAskRows, tableAskTurns,
} from '../src/index.js';
import type {
  AssistantReasoningNode, PruneAskRow, ToolCallArgumentsNode, ToolResultNode,
} from '../src/index.js';
import { UnitTracker } from '../src/units/tracker.js';
import { sha256Sync } from '../src/util/hash.js';

const encoder = new TextEncoder();

function resultNodeOf(): ToolResultNode {
  const text = 'first line of the result\nsecond line of the result\nthird line\n';
  const bytes = encoder.encode(text);
  return {
    id: 'dsh:s1:result:c1', kind: 'tool-result', turnOrdinal: 1, stepOrdinal: 1,
    callId: 'c1', bytes, byteLength: bytes.length, sha256: sha256Sync(bytes),
    evidence: {
      kind: 'read', target: { key: 'big.txt', label: 'big.txt' }, paths: [],
      source: { nodeId: 'dsh:s1:result:c1', sha256: sha256Sync(bytes),
        byteLength: bytes.length },
      sourceRecallId: null,
    },
    embeddedRecords: [],
  };
}

function argumentsNodeOf(): ToolCallArgumentsNode {
  const text = `{"file_path":"config.ts","content":"${'x'.repeat(160)}"}`;
  const bytes = encoder.encode(text);
  return {
    id: 'dsh:s1:arguments:c2', kind: 'tool-call-arguments', turnOrdinal: 2, stepOrdinal: 3,
    callId: 'c2', parentMessageNodeId: 'dsh:s1:message:2', bytes,
    byteLength: bytes.length, sha256: sha256Sync(bytes),
  };
}

function reasoningNodeOf(): AssistantReasoningNode {
  const text = Array.from({ length: 40 },
    (_, index) => `thought ${String(index + 1)} alpha beta`).join('\n') + '\n';
  const bytes = encoder.encode(text);
  return {
    id: 'dsh:s1:reasoning:3', kind: 'assistant-reasoning', turnOrdinal: 4, stepOrdinal: 13,
    parentMessageNodeId: 'dsh:s1:message:3', blockOrdinals: [0], bytes,
    byteLength: bytes.length, sha256: sha256Sync(bytes),
  };
}

function mixedRows(): readonly PruneAskRow[] {
  const tracker = new UnitTracker({ sessionId: 's1', barBytes: 1 });
  const result = resultNodeOf();
  const args = argumentsNodeOf();
  const reasoning = reasoningNodeOf();
  return buildPruneAskRows([
    { unit: tracker.unitsFor(result)[0]!, node: result,
      callFacts: { toolName: 'read', targetPath: 'big.txt' } },
    { unit: tracker.unitsFor(args)[0]!, node: args,
      callFacts: { toolName: 'write config.ts arguments' } },
    { unit: tracker.unitsFor(reasoning)[0]!, node: reasoning },
  ]);
}

function rowIndicesOf(text: string): readonly number[] {
  return text.split('\n')
    .map(line => /^(\d+)\. \[/u.exec(line)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(value => Number(value));
}

function withoutAnchor(text: string): string {
  assert.ok(text.endsWith(ENTRY_ASK_END_ANCHOR), 'the shipped message ends with the anchor');
  return text.slice(0, -ENTRY_ASK_END_ANCHOR.length).replace(/\n\n$/u, '');
}

test('three turns: results, then reasoning, then arguments, over global indices', () => {
  const rows = mixedRows();
  assert.deepEqual(rows.map(row => [row.index, row.unit.kind]),
    [[1, 'tool-result'], [2, 'tool-call-arguments'], [3, 'assistant-reasoning']],
    'the pass numbers rows in transcript order before any split');

  const turns = tableAskTurns(rows, { layout: 'per-kind', firstTrigger: true });
  assert.deepEqual(turns.map(turn => turn.kind),
    ['tool-result', 'assistant-reasoning', 'tool-call-arguments'],
    'the order is the layout\'s: results, reasoning, arguments');
  assert.deepEqual(turns.map(turn => turn.rows.map(row => row.index)), [[1], [3], [2]],
    'global indices travel with their rows; no group is renumbered');
  assert.deepEqual(turns.flatMap(turn => rowIndicesOf(turn.text)), [1, 3, 2],
    'each turn\'s table names only its own row, by the pass index');

  for (const [at, turn] of turns.entries()) {
    const expected = bulkTableAskMessage(bulkTableRowsOf(turn.rows), at === 0);
    assert.equal(turn.text, at === turns.length - 1 ? expected : withoutAnchor(expected),
      `turn ${String(at + 1)} is the shipped message over its rows`);
  }

  assert.ok(turns[0]?.text.includes(PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET));
  for (const turn of turns.slice(1)) {
    assert.ok(turn.text.includes(PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET),
      'every later turn states the later share');
    assert.equal(turn.text.includes(PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET), false);
  }
});

test('a kind the layout does not name is refused by name, never dropped', () => {
  const rows = mixedRows();
  assert.throws(() =>
      tableAskTurns(rows, { layout: 'per-kind', kinds: ['tool-result', 'tool-call-arguments'] }),
    /no turn for unit kind "assistant-reasoning"/u);
  assert.throws(() => tableAskTurns(rows, { grammar: '3option' }),
    /grammar "3option" has no two-decision spelling/u);
  assert.deepEqual(tableAskTurns([]), [], 'no rows, no turns');
  const twoKinds = [rows[0]!, rows[1]!];
  const reversed = tableAskTurns(twoKinds,
    { layout: 'per-kind', kinds: ['tool-call-arguments', 'tool-result'] });
  assert.deepEqual(reversed.map(turn => turn.kind), ['tool-call-arguments', 'tool-result']);
  assert.throws(() =>
      tableAskTurns(twoKinds, { layout: 'per-kind', kinds: ['tool-result'] }),
    /no turn for unit kind "tool-call-arguments"/u);
});

test('the default turn order covers every unit kind the tracker mints', () => {
  assert.deepEqual([...PRUNE_ASK_TURN_KINDS],
    ['tool-result', 'assistant-reasoning', 'tool-call-arguments', 'checkpoint-card']);
  assert.equal(new Set(PRUNE_ASK_TURN_KINDS).size, 4);
});

runSuite("packages/core/test/prune-ask-turns.test.ts");

