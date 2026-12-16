import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import {
  ENTRY_ASK_END_ANCHOR, bulkTableAskMessage, bulkTableRowsOf, isRefusedPruneAnchor,
  PRUNE_ASK_FINAL_LINE, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT,
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT, PRUNE_ASK_SYSTEM_PROMPT, UnitTracker,
  buildPruneAskRows, canonicalManifestBytes, equalBytes, hashMessages,
  renderPruneAskTable, seedFork, sha256Sync, tableAskTurns,
} from '@cremator/core';
import type {
  AssistantReasoningNode, BulkTableRow, PruneAskGrammar, PruneAskRow, ProcessingUnit,
  ToolCallArgumentsNode, ToolResultNode, WireRequest,
} from '@cremator/core';
import { captureMainRequest } from '../src/main-wire.js';
import { runTables, tableAsk } from '../src/judge-tables.js';
import { retryRefusedRows } from '../src/prune-retry.js';
import { askWire } from '../src/llm-ask.js';
import type { DshLlmChunk, DshLlmStreamOptions } from '../src/plugin.js';

const encoder = new TextEncoder();
const route = { provider: 'a6', model: 'deepseek-v4.1-flash-1017' };

interface FakeLlm {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
}

function scriptedLlm(answers: readonly string[]): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)] ?? '';
      return (async function* emit() {
        yield { type: 'text-delta', index: 0, text: answer };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function silentLlm(): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit() {
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function pricedLlm(answers: readonly string[]): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      const ordinal = calls.length;
      const answer = answers[Math.min(ordinal - 1, answers.length - 1)] ?? '';
      return (async function* emit() {
        yield { type: 'usage',
          usage: { inputTokens: 100 * ordinal, cacheReadTokens: 50 * ordinal, outputTokens: 7 } };
        yield { type: 'text-delta', index: 0, text: answer };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function pricedSilentLlm(): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit() {
        yield { type: 'usage', usage: { inputTokens: 900, cacheReadTokens: 100, outputTokens: 0 } };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function unit(index: number): ProcessingUnit {
  const nodeId = `dsh:s1:result:c${String(index)}`;
  const text = `line one of ${String(index)}\nline two of ${String(index)}\nline three`;
  const bytes = encoder.encode(text);
  return { id: `unit:${nodeId}`, nodeId,
    kind: 'tool-result',
    source: { nodeId, sha256: `sha-${String(index)}`, byteLength: bytes.length },
    path: `file-${String(index)}.txt`,
    span: { byteRange: { startByte: 0, endByteExclusive: bytes.length },
      lineRange: { startLine: 1, endLineInclusive: 3 } },
    byteLength: bytes.length };
}

function zeroLineUnit(index: number): ProcessingUnit {
  const nodeId = `dsh:s1:result:z${String(index)}`;
  return { id: `unit:${nodeId}`, nodeId,
    kind: 'tool-result',
    source: { nodeId, sha256: `sha-z${String(index)}`, byteLength: 0 },
    path: null,
    span: { byteRange: { startByte: 0, endByteExclusive: 0 }, lineRange: null },
    byteLength: 0 };
}

function nodeFor(value: ProcessingUnit): ToolResultNode {
  const bytes = encoder.encode('first quote\nmiddle\nlast quote');
  return { id: value.nodeId, kind: 'tool-result', callId: `c${value.nodeId}`,
    turnOrdinal: 1, stepOrdinal: 1, bytes, byteLength: bytes.length, sha256: 'sha',
    evidence: { kind: 'read', target: null, paths: [], source: {
      nodeId: value.nodeId, sha256: 'sha', byteLength: bytes.length }, sourceRecallId: null },
    embeddedRecords: [] };
}

const MAIN: WireRequest = {
  system: 'MAIN SYSTEM PROMPT BYTES',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [
    { role: 'user', text: 'read big.txt' },
    { role: 'assistant', text: 'Reading it.' },
    { role: 'tool', text: 'the oversized result bytes' },
  ],
};

function rowsOf(count: number) {
  const units = Array.from({ length: count }, (_, index) => unit(index + 1));
  return buildPruneAskRows(units.map(value => ({ unit: value, node: nodeFor(value) })));
}

function stampsOf(rows: ReturnType<typeof rowsOf>) {
  return new Map(rows.map(row => [row.index,
    { unitId: row.unit.id, answeredInRound: 1 }]));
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

function mixedRows() {
  const tracker = new UnitTracker({ sessionId: 's1', barBytes: 1 });
  const result = unit(1);
  const args = argumentsNodeOf();
  const reasoning = reasoningNodeOf();
  const rows = buildPruneAskRows([
    { unit: result, node: nodeFor(result), callFacts: { toolName: 'Read', targetPath: 'big.txt' } },
    { unit: tracker.unitsFor(args)[0]!, node: args,
      callFacts: { toolName: 'write config.ts arguments' } },
    { unit: tracker.unitsFor(reasoning)[0]!, node: reasoning },
  ]);
  return { rows, stamps: new Map(rows.map(row => [row.index,
    { unitId: row.unit.id, answeredInRound: 1 }])) };
}

const MIXED_REPLIES = [
  '{"1":{"keeplines":[[1,3]],"summary":"None"}}',
  '{"3":{"keeplines":[[1,40]],"summary":"None"}}',
  '{"2":{"keeplines":[[1,1]],"summary":"None"}}',
] as const;

async function run(llm: FakeLlm, count: number, journal: {
  records: { kind: string; [field: string]: unknown }[];
}, grammar?: PruneAskGrammar) {
  const rows = rowsOf(count);
  const outcome = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows,
    stamps: stampsOf(rows), llm, route,
    ...(grammar === undefined ? {} : { grammar }),
    journal: (kind, fields) => { journal.records.push({ kind, ...fields }); },
  });
  return { rows, outcome };
}

function collector() {
  const records: { kind: string; [field: string]: unknown }[] = [];
  return { records };
}

test('a partial reply leaves its missing rows carried, never a second table', async () => {
  const journal = collector();
  const llm = scriptedLlm([JSON.stringify(Object.fromEntries(Array.from({ length: 11 },
    (_, index) => [String(index + 1), { keepall: true }])))]);
  const { outcome } = await run(llm, 13, journal);
  assert.equal(outcome.tables, 1, 'thirteen units are asked in one table');
  assert.equal(outcome.answeredTables, 1, 'the one table was answered');
  assert.equal(llm.calls.length, 1, 'no second table left the seam');
  assert.equal(outcome.kept.size, 11, 'the eleven answered rows are settled');
  assert.equal(journal.records.find(record => record.kind === 'prune-table')?.['carried'], 0,
    'no row is carried into a second table');
  assert.deepEqual([...outcome.refused.keys()], [12, 13],
    'the two missing rows are FINAL refusals the correction turn re-asks');
  assert.equal(outcome.refused.get(12)?.code, 'missing-index',
    'a row with no verdict is refused by name');
});

test('a halted table defers every pending row instead of deciding it', async () => {
  const journal = collector();
  const llm = silentLlm();
  const { outcome } = await run(llm, 13, journal);
  assert.equal(outcome.halted, true);
  assert.equal(outcome.tables, 1, 'a no-text reply stops the pass, never re-asks');
  assert.equal(outcome.kept.size, 0);
  assert.equal(outcome.refused.size, 0,
    'a halt refuses nothing: no answer came back for any row');
  assert.equal(outcome.deferred.length, 13, 'every pending row is deferred, never dropped');
  assert.deepEqual(outcome.deferred.map(entry => entry.index),
    Array.from({ length: 13 }, (_, index) => index + 1), 'deferred rows keep table order');
  for (const entry of outcome.deferred) {
    assert.equal(entry.attempt, 2, 'a deferred row names the attempt it would have taken');
    assert.equal('code' in entry, false, 'a deferral carries no refusal code');
  }
  assert.equal(outcome.attemptTotals.deferred, 13, 'the pass totals count the deferral');
  assert.equal(outcome.attemptTotals.finalRefusals, 0, 'a deferred row is not final');
  const skip = journal.records.find(record => record['kind'] === 'prune-skip');
  assert.equal(skip?.['reason'], 'no-text');
});

test('a fork seeded from a raw capture keeps the leading system message at messages[0]', async () => {
  const captured = captureMainRequest({
    sessionId: 's1',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'HARNESS PROMPT' }] },
      { role: 'user', content: [{ type: 'text', text: 'read big.txt' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Reading it.' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'the bytes' }] },
    ],
  });
  assert.ok(captured !== null);
  assert.equal(captured.wire.system, '');
  assert.deepEqual(captured.wire.messages[0], { role: 'system', text: 'HARNESS PROMPT' });
  const rows = rowsOf(1);
  const llm = scriptedLlm(['{"1":{"keepall":true}}']);
  const outcome = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(captured.wire), rows,
    stamps: stampsOf(rows), llm, route, journal: () => {},
  });
  assert.equal(outcome.kept.size, 1);
  const sent = llm.calls[0];
  assert.ok(sent !== undefined);
  assert.equal(sent.system, undefined, 'the empty slot stays absent, as main sent it');
  const messages = sent.messages as readonly { role?: unknown; content?: unknown }[];
  assert.equal(messages[0]?.role, 'system', 'messages[0] is main\'s message, unlifted');
  assert.deepEqual(messages[0]?.content, [{ type: 'text', text: 'HARNESS PROMPT' }]);
  assert.deepEqual(messages.slice(1, 4).map(message => message.role),
    ['user', 'assistant', 'user']);
  assert.deepEqual(messages[3]?.content, [{ type: 'text', text: 'the bytes' }]);
});

test('no row cap: every pending row rides the first table, however many', async () => {
  const journal = collector();
  const llm = scriptedLlm([JSON.stringify(Object.fromEntries(Array.from({ length: 15 },
    (_, index) => [String(index + 1), { keepall: true }])))]);
  const { outcome } = await run(llm, 15, journal);
  assert.equal(outcome.tables, 1, 'one table for the whole queue');
  assert.equal(outcome.kept.size, 15, 'every unit was asked and answered');
  const tables = journal.records.filter(record => record['kind'] === 'prune-table');
  assert.equal(tables.length, 1);
  assert.equal(tables[0]?.['tableUnits'], 15, 'the line counts all fifteen rows');
  assert.equal(tables[0]?.['attempt'], 1);
});

test('a non-JSON reply is one table of final refusals, not a keep-everything', async () => {
  const llm = scriptedLlm(['not json at all']);
  const journal = collector();
  const { outcome } = await run(llm, 2, journal);
  assert.equal(outcome.halted, false, 'a text reply is not a halt');
  assert.equal(outcome.tables, 1, 'the pass sends its one table');
  assert.equal(outcome.kept.size, 0, 'no row was answered');
  assert.deepEqual([...outcome.refused.keys()], [1, 2],
    'both rows are final refusals the pass\'s correction turn re-asks');
  const lines = journal.records.filter(record => record['kind'] === 'prune-table');
  assert.deepEqual(lines.map(line => [line['attempt'], line['tableUnits']]), [[1, 2]]);
  assert.deepEqual(lines[0]?.['refusedByCode'], {
    'missing-index': 0, 'duplicate-index': 0, 'malformed-row': 0,
    'answer-not-an-object': 0, 'answer-unreadable': 2, 'action-not-in-grammar': 0,
    'spans-outside-result': 0,
  });
  const skip = journal.records.find(record => record['kind'] === 'prune-skip');
  assert.equal(skip?.['reason'], 'no-verdict');
});


test('an answered bulk-prune table journals its usage, in the entry lane\'s field names',
  async () => {
    const journal = collector();
    const llm = pricedLlm(['{"1":{"keepall":true},"2":{"keepall":true}}']);
    const { outcome } = await run(llm, 2, journal);
    assert.equal(outcome.kept.size, 2);
    const asks = journal.records.filter(record => record['kind'] === 'prune-ask');
    assert.equal(asks.length, 1, 'one table sent, one cost line');
    const ask = asks[0];
    assert.equal(ask?.['status'], 'answered');
    assert.equal(ask?.['tables'], 1, 'the line names the send it belongs to');
    assert.equal(ask?.['round'], 1);
    assert.equal(ask?.['sessionId'], 's1');
    assert.deepEqual(ask?.['usage'],
      { inputTokens: 150, outputTokens: 7, cachedInputTokens: 50 });
    assert.equal(journal.records.filter(record => record['kind'] === 'prune-table').length, 1);
  });

test('a paid send that produced no text still journals its cost', async () => {
  const journal = collector();
  const llm = pricedSilentLlm();
  const { outcome } = await run(llm, 13, journal);
  assert.equal(outcome.halted, true, 'a no-text reply halts the pass');
  const asks = journal.records.filter(record => record['kind'] === 'prune-ask');
  assert.equal(asks.length, 1, 'the refused send still states what it cost');
  assert.equal(asks[0]?.['status'], 'refused');
  assert.equal(asks[0]?.['reason'], 'no-text', 'the refusal names itself');
  assert.deepEqual(asks[0]?.['usage'],
    { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 100 });
  assert.equal(journal.records.some(record => record['kind'] === 'prune-skip'), true);
});

test('a host that reports no usage chunk journals no cost line, never a zero one',
  async () => {
    const journal = collector();
    const llm = scriptedLlm(['{"1":{"keepall":true}}']);
    const { outcome } = await run(llm, 1, journal);
    assert.equal(outcome.kept.size, 1);
    assert.equal(journal.records.some(record => record['kind'] === 'prune-ask'), false);
    assert.equal(journal.records.some(record => record['kind'] === 'prune-table'), true,
      'the table line is still written: the send happened, its cost is unknown');
  });





test('the post-table repeat and the end anchor close every table ask (ISSUE-508)', () => {
  const rows = rowsOf(2);
  for (const [firstTrigger, repeat] of [
    [true, PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT],
    [false, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT],
  ] as const) {
    const ask = tableAsk(rows, 'nokeepall', firstTrigger);
    assert.ok(ask.endsWith(repeat), 'the post-table repeat closes the ask');
    assert.ok(ask.endsWith(ENTRY_ASK_END_ANCHOR), 'the end anchor is the last line');
    assert.equal(ask.includes('<rows: the table'), false,
      'the table slot was replaced, never shipped');
  }
});

test('the reader gate: keepall refuses, a whole-range keeplines keeps, a partial one applies',
  async () => {
    const answer = [
      '{"1":{"keepall":true}}',
      '{"2":{"keeplines":[[1,3]],"summary":"None"}}',
      '{"3":{"keeplines":[[1,2]],"summary":"the last line is enough"}}',
    ].join('\n');
    const llm = scriptedLlm([answer]);
    const { outcome } = await run(llm, 3, collector(), 'nokeepall');
    assert.equal(outcome.tables, 1);
    assert.equal(outcome.refused.get(1)?.code, 'action-not-in-grammar',
      'a keepall names an action the grammar does not offer, and keeps');
    assert.equal(outcome.kept.get(2)?.answer.verdict.action, 'keepall',
      'a whole-range keeplines is a clean keepall: it removes nothing');
    assert.equal(outcome.kept.get(3)?.answer.verdict.action, 'keeplines',
      'a partial keeplines reaches the apply path as itself');
  });

test('the first table ask states 70 on a fresh session and 40 once the flag moved', async () => {
  const rows = rowsOf(1);
  const llm = scriptedLlm(['{"1":{"keeplines":[[1,3]],"summary":"None"}}']);
  const journal = collector();
  const outcome = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows,
    stamps: stampsOf(rows), llm, route, grammar: 'nokeepall', firstTrigger: false,
    journal: (kind, fields) => { journal.records.push({ kind, ...fields }); },
  });
  assert.equal(outcome.tables, 1);
  const last = llm.calls[0]?.messages.at(-1) as
    { readonly content?: readonly { readonly text?: string }[] } | undefined;
  const text = (last?.content ?? []).map(block => block.text ?? '').join('');
  assert.ok(text.includes('keep at most 40 percent'), 'a resumed session states 40');
  assert.equal(text.includes('keep at most 70 percent'), false);
});

function lastMessageText(call: { readonly messages: readonly unknown[] } | undefined): string {
  const last = call?.messages.at(-1) as
    { readonly content?: readonly { readonly text?: string }[] } | undefined;
  return (last?.content ?? []).map(block => block.text ?? '').join('');
}

const CORRECTION_FORMAT_FORGETALL = '{"N":{"forgetall":true,"summary":"<summary>"}}';

test('the nokeepall correction speaks the table grammar and reads a table-shaped reply '
  + '(ISSUE-508 F3)', async () => {
  const rows = rowsOf(1);
  const stamps = stampsOf(rows);
  const llm = scriptedLlm([
    '{"1":{"keeplines":[[0,2]],"summary":"too far"}}',
    '{"1":{"forgetall":true,"summary":"fixed"}}',
  ]);
  const loop = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
    grammar: 'nokeepall', journal: () => {},
  });
  assert.equal(loop.tables, 1, 'the arithmetic refusal is final in the one table');
  assert.equal(loop.refused.get(1)?.code, 'malformed-row');
  const corrected = await retryRefusedRows({
    sessionId: 's1', round: 1, rows, loop, stamps, llm, route,
    grammar: 'nokeepall', journal: () => {},
  });
  assert.equal(corrected.halted, false);
  assert.equal(corrected.kept.get(1)?.answer.verdict.action, 'forgetall',
    'a table-shaped correction reply applies');
  assert.equal(corrected.refused.size, 0);
  const sent = lastMessageText(llm.calls.at(-1));
  assert.ok(sent.includes(CORRECTION_FORMAT_FORGETALL),
    'the one-object-per-line forgetall shape is stated');
  assert.equal(sent.includes('exactly one JSON object, one key per row above'), false,
    'the index-keyed instruction is not sent under this grammar');
  assert.ok(sent.includes('[3 lines]'), 'the re-asked row carries its own L');
});

test('the old index-keyed correction reply is never accepted under nokeepall (ISSUE-508 F3)',
  async () => {
    const rows = rowsOf(1);
    const stamps = stampsOf(rows);
    const llm = scriptedLlm([
      '{"1":{"keeplines":[[0,2]],"summary":"too far"}}',
      '{"1":{"forgetall":"fixed"}}',
    ]);
    const loop = await runTables({
      sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
      grammar: 'nokeepall', journal: () => {},
    });
    const corrected = await retryRefusedRows({
      sessionId: 's1', round: 1, rows, loop, stamps, llm, route,
      grammar: 'nokeepall', journal: () => {},
    });
    assert.equal(corrected.kept.size, 0, 'no verdict was applied');
    assert.equal(corrected.refused.get(1)?.code, 'malformed-row',
      'the summary-as-value shape is a row refusal, never a forgetall');
  });

test('the correction journal names the finer line code, not the collapsed one '
  + '(ISSUE-508 F4)', async () => {
  const rows = rowsOf(1);
  const stamps = stampsOf(rows);
  const bad = '{"1":{"forgetall":true,"keeplines":[[1,2]],"summary":"x"}}';
  const llm = scriptedLlm([bad, '{"1":{"forgetall":true,"summary":"fixed"}}']);
  const journal = collector();
  const journalOf = (kind: string, fields: Record<string, unknown>): void => {
    journal.records.push({ kind, ...fields });
  };
  const loop = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
    grammar: 'nokeepall', journal: journalOf,
  });
  assert.equal(loop.refused.get(1)?.code, 'malformed-row', 'the bulk code stays closed');
  assert.equal(loop.refused.get(1)?.detail, 'mixed-keys', 'the finer code rides beside it');
  const corrected = await retryRefusedRows({
    sessionId: 's1', round: 1, rows, loop, stamps, llm, route,
    grammar: 'nokeepall', journal: journalOf,
  });
  assert.equal(corrected.kept.size, 1, 'the table-shaped correction reply applies');
  const line = journal.records.find(record => record['kind'] === 'prune-correction');
  assert.deepEqual(line?.['reasons'], ['1:mixed-keys'],
    'the correction journal carries index:detail');
  const sent = lastMessageText(llm.calls.at(-1));
  assert.ok(sent.includes('index 1 had more than one action key or an extra key'),
    'and the model is told the finer defect');
});

test('a zero-line row refuses keeplines [[1,1]] and keeps (ISSUE-508 F2)', async () => {
  const rows = buildPruneAskRows([{ unit: zeroLineUnit(1) }]);
  const llm = scriptedLlm(['{"1":{"keeplines":[[1,1]],"summary":"x"}}']);
  const outcome = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows,
    stamps: stampsOf(rows), llm, route, grammar: 'nokeepall', journal: () => {},
  });
  assert.equal(outcome.kept.size, 0, 'nothing was accepted as a keep');
  assert.equal(outcome.refused.get(1)?.code, 'spans-outside-result',
    'no span lies inside 1..0, so the row refuses and keeps');
  assert.equal(outcome.tables, 1, 'the refusal is final in the pass\'s one table');
});

test('call ordinals are the pass\'s kind+path numbers and survive a carried table '
  + '(ISSUE-508 F1)', () => {
  const one = unit(1);
  const two = unit(2);
  const differentPaths = buildPruneAskRows([
    { unit: one, node: nodeFor(one), callFacts: { toolName: 'Read', targetPath: 'a.ts' } },
    { unit: two, node: nodeFor(two), callFacts: { toolName: 'Read', targetPath: 'b.ts' } },
  ]);
  assert.deepEqual(differentPaths.map(row => row.anchor.callOrdinal), [1, 1],
    'the pass numbers by kind and target, so the second target restarts at 1');
  const ask = tableAsk(differentPaths, 'nokeepall', true);
  assert.match(ask, /1\. \[Read\] a\.ts \(call #1\)/u);
  assert.match(ask, /2\. \[Read\] b\.ts \(call #1\)/u);
});

test('the correction turn re-asks its row with the pass ordinal, not a renumbered one '
  + '(ISSUE-508 F1)', async () => {
  const three = unit(3);
  const four = unit(4);
  const samePath = buildPruneAskRows([
    { unit: three, node: nodeFor(three), callFacts: { toolName: 'Read', targetPath: 'same.ts' } },
    { unit: four, node: nodeFor(four), callFacts: { toolName: 'Read', targetPath: 'same.ts' } },
  ]);
  assert.deepEqual(samePath.map(row => row.anchor.callOrdinal), [1, 2]);
  const llm = scriptedLlm(['{"1":{"keeplines":[[1,3]],"summary":"None"}}',
    '{"2":{"keeplines":[[1,3]],"summary":"None"}}']);
  const loop = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows: samePath,
    stamps: stampsOf(samePath), llm, route, grammar: 'nokeepall', journal: () => {},
  });
  assert.equal(loop.tables, 1, 'the unanswered row is not carried to a second table');
  await retryRefusedRows({ sessionId: 's1', round: 1, rows: samePath, loop,
    stamps: stampsOf(samePath), llm, route, grammar: 'nokeepall', journal: () => {} });
  const second = lastMessageText(llm.calls[1]);
  assert.match(second, /2\. \[Read\] same\.ts \(call #2\)/u,
    'the carried row keeps the ordinal the pass gave it');
  assert.equal(/2\. \[Read\] same\.ts \(call #1\)/u.test(second), false,
    'the carried table does not renumber it to 1');
});

test('an ask refused before the send leaves the first-ask line unspent (ISSUE-508 F6/F7)',
  async () => {
    const rows = rowsOf(1);
    const cases: readonly {
      readonly name: string;
      readonly route: { readonly provider: string; readonly model: string };
      readonly extra: { readonly timeoutMs?: number; readonly signal?: AbortSignal };
    }[] = [
      { name: 'not-configured', route: { provider: '', model: '' }, extra: {} },
      { name: 'invalid-timeout', route, extra: { timeoutMs: -1 } },
      { name: 'pre-aborted', route, extra: { signal: AbortSignal.abort() } },
    ];
    for (const scenario of cases) {
      let moved = 0;
      const outcome = await runTables({
        sessionId: 's1', round: 1, fork: seedFork(MAIN), rows,
        stamps: stampsOf(rows), llm: scriptedLlm(['{"1":{"keeplines":[[1,3]],"summary":"None"}}']),
        route: scenario.route, grammar: 'nokeepall', firstTrigger: true,
        onTableAskLeft: () => { moved += 1; }, journal: () => {}, ...scenario.extra,
      });
      assert.equal(moved, 0, `${scenario.name}: the first-ask line is not spent`);
      assert.equal(outcome.halted, true, `${scenario.name}: the pass halts fail-open`);
    }
  });

test('a mid-stream abort spends the first-ask line (ISSUE-508 F6)', async () => {
  const rows = rowsOf(1);
  const controller = new AbortController();
  const calls: DshLlmStreamOptions[] = [];
  const llm: FakeLlm = {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit() {
        yield { type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 0 } };
        controller.abort();
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  let moved = 0;
  const outcome = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows,
    stamps: stampsOf(rows), llm, route, grammar: 'nokeepall', firstTrigger: true,
    signal: controller.signal, onTableAskLeft: () => { moved += 1; }, journal: () => {},
  });
  assert.equal(outcome.halted, true, 'the aborted stream halts fail-open');
  assert.equal(moved, 1, 'the request left, so the first-ask line is spent');
});

test('nokeepall: a literal keepall is action-not-in-grammar and is final, never re-asked',
  async () => {
    const journal = collector();
    const llm = scriptedLlm(['{"1":{"keepall":true}}']);
    const { outcome } = await run(llm, 1, journal, 'nokeepall');
    assert.equal(outcome.halted, false, 'a readable answer is not a halt');
    assert.equal(outcome.tables, 1, 'the gate refusal is terminal: no second table');
    assert.equal(outcome.kept.size, 0, 'the unit keeps, with no verdict applied');
    assert.equal(outcome.refused.get(1)?.code, 'action-not-in-grammar');
    assert.equal(outcome.attemptTotals.finalRefusals, 1);
    assert.equal(outcome.attemptTotals.reasked, 0, 'a grammar refusal spends no re-ask');
    const table = journal.records.find(record => record['kind'] === 'prune-table');
    assert.deepEqual(table?.['refusedByCode'], {
      'missing-index': 0, 'duplicate-index': 0, 'malformed-row': 0,
      'answer-not-an-object': 0, 'answer-unreadable': 0, 'action-not-in-grammar': 1,
      'spans-outside-result': 0,
    });
  });

test('nokeepall: a span past the row\'s shown L is answered as the whole row (ADR-0127)',
  async () => {
    const journal = collector();
    const llm = scriptedLlm([
      '{"1":{"keeplines":[[1,4]],"summary":"the whole row and one more"}}']);
    const { outcome } = await run(llm, 1, journal, 'nokeepall');
    assert.equal(outcome.halted, false, 'a readable answer is not a halt');
    assert.equal(outcome.tables, 1, 'the widened span is answered in the one table');
    assert.equal(outcome.refused.size, 0, 'nothing is refused');
    assert.equal(outcome.kept.get(1)?.answer.verdict.action, 'keepall',
      'the applied verdict is the whole row');
    assert.equal(outcome.attemptTotals.finalRefusals, 0);
    assert.equal(outcome.attemptTotals.reasked, 0, 'no row is carried to a second table');
    const tables = journal.records.filter(record => record['kind'] === 'prune-table');
    assert.equal(tables.length, 1);
    for (const table of tables) {
      assert.equal(table['keptWhole'], 1, 'the one journal row says the row was kept whole');
      const refusedByCode = table['refusedByCode'] as Record<string, number>;
      assert.equal(refusedByCode['spans-outside-result'], 0,
        'no table counted the widened span as a refusal');
    }
  });

test('an invalid grammar is a named refusal that defers every row, never a throw (ISSUE-346)',
  async () => {
    const journal = collector();
    const llm = scriptedLlm(['{"1":{"keepall":true}}']);
    const { outcome } = await run(llm, 3, journal, 'bogus' as PruneAskGrammar);
    assert.equal(outcome.halted, true, 'an invalid grammar stops the pass cleanly');
    assert.equal(outcome.tables, 0, 'no table is composed or sent');
    assert.equal(outcome.kept.size, 0);
    assert.equal(outcome.deferred.length, 3, 'every row is deferred, never dropped');
    assert.equal(llm.calls.length, 0, 'no request leaves on an invalid grammar');
    const skip = journal.records.find(record => record['kind'] === 'prune-skip');
    assert.equal(skip?.['reason'], 'invalid-grammar', 'the refusal names the grammar defect');
  });

test('an invalid grammar cannot discard answered verdicts mid-pass via the correction (ISSUE-346)',
  async () => {
    const rows = rowsOf(2);
    const stamps = stampsOf(rows);
    const llm = scriptedLlm(['{"1":{"keepall":true}}', '{"2":{"keepall":false}}']);
    const loop = await runTables({
      sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
      journal: () => {},
    });
    assert.equal(loop.halted, false);
    assert.equal(loop.kept.size, 1, 'row 1 answered before the correction');
    assert.equal(loop.refused.size, 1, 'row 2 is owed a correction');
    const journal = collector();
    const corrected = await retryRefusedRows({
      sessionId: 's1', round: 1, rows, loop, stamps, llm, route,
      grammar: 'bogus' as PruneAskGrammar,
      journal: (kind, fields) => { journal.records.push({ kind, ...fields }); },
    });
    assert.equal(corrected.kept.size, 1, 'the answered verdict survives the invalid grammar');
    assert.equal(corrected.kept.get(1)?.index, 1);
    assert.equal(corrected.refused.size, 1, 'the refused row keeps its unit');
    assert.equal(corrected.halted, false, 'the loop outcome rides through unchanged');
  });



test('per-kind: three sends over ONE fork; each request is the previous plus ask and answer',
  async () => {
    const { rows, stamps } = mixedRows();
    const llm = pricedLlm(MIXED_REPLIES);
    const journal = collector();
    const outcome = await runTables({
      sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
      grammar: 'nokeepall', turns: 'per-kind', firstTrigger: true,
      journal: (kind, fields) => { journal.records.push({ kind, ...fields }); },
    });
    assert.equal(outcome.tables, 3, 'three sends for three kinds');
    assert.equal(outcome.kept.size, 3, 'every global index answered');
    assert.equal(llm.calls.length, 3, 'one fork, three turns, no second fork');
    assert.deepEqual(outcome.turnCounts.map(count => [count.turn, count.kind, count.rows]),
      [[1, 'tool-result', 1], [2, 'assistant-reasoning', 1], [3, 'tool-call-arguments', 1]],
      'the per-turn record names the send, its kind and its row count');

    const expected = tableAskTurns(rows,
      { grammar: 'nokeepall', firstTrigger: true, layout: 'per-kind' });
    for (const [at, turn] of expected.entries()) {
      assert.equal(lastMessageText(llm.calls[at]), turn.text,
        `turn ${String(at + 1)} is bulkTableAskMessage over its own rows`);
    }
    assert.equal(lastMessageText(llm.calls[0]).includes(ENTRY_ASK_END_ANCHOR), false);
    assert.equal(lastMessageText(llm.calls[1]).includes(ENTRY_ASK_END_ANCHOR), false);
    assert.ok(lastMessageText(llm.calls[2]).endsWith(ENTRY_ASK_END_ANCHOR),
      'only the arguments turn names the batch end');

    for (let at = 1; at < llm.calls.length; at += 1) {
      const previous = llm.calls[at - 1];
      const current = llm.calls[at];
      assert.ok(previous !== undefined && current !== undefined);
      const earlier = previous.messages as readonly unknown[];
      const later = current.messages as readonly unknown[];
      assert.equal(current.system, previous.system, 'system bytes never move');
      assert.equal(equalBytes(canonicalManifestBytes(previous.tools ?? []),
        canonicalManifestBytes(current.tools ?? [])), true, 'tool bytes never move');
      assert.equal(later.length, earlier.length + 2, 'exactly the answer and the next ask');
      for (let index = 0; index < earlier.length; index += 1) {
        assert.equal(JSON.stringify(later[index]), JSON.stringify(earlier[index]),
          `hop ${String(at)} message ${String(index)} is byte-identical`);
      }
      assert.deepEqual(hashMessages(later.slice(0, earlier.length)), hashMessages(earlier),
        'the whole prefix hashes as the previous request did');
      assert.deepEqual((later.slice(earlier.length) as { role: string }[]).map(message => message.role),
        ['assistant', 'user'], 'the answer, then the next turn\'s ask');
    }

    const lines = journal.records.filter(record => record['kind'] === 'prune-table');
    assert.deepEqual(lines.map(line => [line['turn'], line['kinds']]),
      [[1, ['tool-result']], [2, ['assistant-reasoning']], [3, ['tool-call-arguments']]],
      'one table line per send, naming its turn and kinds');
    const asks = journal.records.filter(record => record['kind'] === 'prune-ask');
    assert.deepEqual(asks.map(ask => ask['turn']), [1, 2, 3], 'one cost line per send');
  });

test('single: the same rows are today\'s one ask, byte for byte (the control)', async () => {
  const { rows, stamps } = mixedRows();
  const answer = [MIXED_REPLIES[0], MIXED_REPLIES[1], MIXED_REPLIES[2]].join('\n');
  const llm = scriptedLlm([answer]);
  const outcome = await runTables({
    sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
    grammar: 'nokeepall', turns: 'single', firstTrigger: true, journal: () => {},
  });
  assert.equal(outcome.tables, 1, 'one table, one turn');
  assert.equal(outcome.kept.size, 3);
  assert.deepEqual(outcome.turnCounts.map(count => [count.turn, count.kind, count.rows]),
    [[1, 'all', 3]], 'the single layout reports one all-kind turn');
  const sent = lastMessageText(llm.calls[0]);
  assert.equal(sent, tableAsk(rows, 'nokeepall', true),
    'the single arm is the shipped `tableAsk`');
  assert.equal(sent, bulkTableAskMessage(bulkTableRowsOf(rows), true),
    'and the entry message over every row, in index order');
  assert.ok(sent.endsWith(ENTRY_ASK_END_ANCHOR));
});

test('per-kind: the first failed send halts the pass and defers the remaining turns',
  async () => {
    const { rows, stamps } = mixedRows();
    const llm = scriptedLlm([MIXED_REPLIES[0], '', MIXED_REPLIES[2]]);
    const journal = collector();
    const outcome = await runTables({
      sessionId: 's1', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
      grammar: 'nokeepall', turns: 'per-kind', firstTrigger: true,
      journal: (kind, fields) => { journal.records.push({ kind, ...fields }); },
    });
    assert.equal(outcome.halted, true);
    assert.equal(outcome.tables, 2, 'the failed send counts as a send');
    assert.equal(outcome.answeredTables, 1);
    assert.equal(llm.calls.length, 2, 'no further turn leaves the seam');
    assert.deepEqual([...outcome.kept.keys()], [1], 'the first turn\'s verdict stands');
    assert.equal(outcome.refused.size, 0, 'no answer, no refusal');
    assert.deepEqual(outcome.deferred.map(entry => entry.index), [2, 3],
      'the failed turn and the one after it defer, in table order');
    assert.equal(outcome.fork.messages.length, 6,
      'seed + ask/answer + the failed ask: nothing appended after it');
    assert.equal(outcome.fork.messages.at(-1)?.role, 'user', 'the failed ask is the last turn');

    const skip = journal.records.find(record => record['kind'] === 'prune-skip'
      && record['reason'] === 'no-text');
    assert.equal(skip?.['turn'], 2, 'the halt names the turn that failed');
    assert.deepEqual(skip?.['kinds'], ['assistant-reasoning']);
    assert.equal(lastMessageText(llm.calls[1]).includes(ENTRY_ASK_END_ANCHOR), false,
      'the failed turn was not final, so it carried no end anchor');
  });

test('every prune ask names its host session, verbatim, table and correction (ISSUE-891)',
  async () => {
    const rows = rowsOf(1);
    const stamps = stampsOf(rows);
    const llm = scriptedLlm([
      '{"1":{"keeplines":[[0,2]],"summary":"too far"}}',
      '{"1":{"forgetall":true,"summary":"fixed"}}',
    ]);
    const loop = await runTables({
      sessionId: ' sess-table ', round: 1, fork: seedFork(MAIN), rows, stamps, llm, route,
      grammar: 'nokeepall', journal: () => {},
    });
    assert.equal(llm.calls[0]?.['sessionId'], ' sess-table ',
      'the first table carries the id verbatim, never trimmed');
    await retryRefusedRows({
      sessionId: 'sess-retry', round: 1, rows, loop, stamps, llm, route,
      grammar: 'nokeepall', journal: () => {},
    });
    assert.equal(llm.calls[1]?.['sessionId'], 'sess-retry',
      'the correction ask names its own session, from its own options');
  });

runSuite("test/judge-tables.test.ts");

