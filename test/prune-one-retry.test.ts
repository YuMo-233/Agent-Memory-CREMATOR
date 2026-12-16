import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { buildPruneAskRows, seedFork, sha256Sync } from '@cremator/core';
import type { PruneAskRow, ProcessingUnit, ToolResultNode, WireRequest } from '@cremator/core';
import { runTables } from '../src/judge-tables.js';
import { retryRefusedRows } from '../src/prune-retry.js';
import type { TableLoopOutcome } from '../src/judge-tables.js';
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

function pairOf(index: number): { unit: ProcessingUnit; node: ToolResultNode } {
  const nodeId = `dsh:s1:result:c${String(index)}`;
  const bytes = encoder.encode(`line one of ${String(index)}\nline two of ${String(index)}\n`
    + 'line three');
  const sha256 = sha256Sync(bytes);
  const unit: ProcessingUnit = { id: `unit:${nodeId}`, nodeId,
    kind: 'tool-result',
    source: { nodeId, sha256, byteLength: bytes.length },
    path: `file-${String(index)}.txt`,
    span: { byteRange: { startByte: 0, endByteExclusive: bytes.length },
      lineRange: { startLine: 1, endLineInclusive: 3 } },
    byteLength: bytes.length };
  const node: ToolResultNode = { id: nodeId, kind: 'tool-result', callId: `c${nodeId}`,
    turnOrdinal: 1, stepOrdinal: 1, bytes, byteLength: bytes.length, sha256,
    evidence: { kind: 'read', target: null, paths: [],
      source: { nodeId, sha256, byteLength: bytes.length }, sourceRecallId: null },
    embeddedRecords: [] };
  return { unit, node };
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

function rowsOf(count: number): readonly PruneAskRow[] {
  return buildPruneAskRows(Array.from({ length: count }, (_, index) => {
    const pair = pairOf(index + 1);
    return { ...pair, callFacts: { toolName: 'read', targetPath: `file-${String(index + 1)}.txt` } };
  }));
}

function stampsOf(rows: readonly PruneAskRow[]) {
  return new Map(rows.map(row => [row.index,
    { unitId: row.unit.id, answeredInRound: 1 }]));
}

function collector() {
  const records: { kind: string; [field: string]: unknown }[] = [];
  return records;
}

async function table(llm: FakeLlm, rows: readonly PruneAskRow[],
  records: { kind: string; [field: string]: unknown }[]): Promise<TableLoopOutcome> {
  return runTables({ sessionId: 's1', round: 1, fork: seedFork(MAIN), rows,
    stamps: stampsOf(rows), llm, route, grammar: 'nokeepall',
    journal: (kind, fields) => { records.push({ kind, ...fields }); } });
}

async function correction(llm: FakeLlm, rows: readonly PruneAskRow[], loop: TableLoopOutcome,
  records: { kind: string; [field: string]: unknown }[]): Promise<TableLoopOutcome> {
  return retryRefusedRows({ sessionId: 's1', round: 1, rows, loop, stamps: stampsOf(rows),
    llm, route, grammar: 'nokeepall',
    journal: (kind, fields) => { records.push({ kind, ...fields }); } });
}

function askTextOf(call: DshLlmStreamOptions | undefined): string {
  const messages = call?.messages as readonly { role: string; content: { text: string }[] }[];
  return messages?.at(-1)?.content?.[0]?.text ?? '';
}

const TABLE_REFUSED = '{"1":{"keeplines":[[1,3]],"summary":"kept"}}\n'
  + '{"2":{"keeplines":[[0,2]],"summary":"kept"}}';
const CLEAN = '{"1":{"keeplines":[[1,3]],"summary":"kept"}}\n'
  + '{"2":{"keeplines":[[1,3]],"summary":"kept"}}';
const CORRECTION_REFUSED = '{"2":{"keeplines":[[0,2]],"summary":"kept"}}';

test('a refused row is asked exactly twice in total, never a third time', async () => {
  const records = collector();
  const rows = rowsOf(2);
  const llm = scriptedLlm([TABLE_REFUSED, CORRECTION_REFUSED, CLEAN]);
  const loop = await table(llm, rows, records);
  assert.equal(llm.calls.length, 1, 'the table is the first ask');
  assert.deepEqual([...loop.refused.keys()], [2], 'the table refuses row 2');
  assert.equal(loop.refused.get(2)?.code, 'malformed-row', 'the table\'s own code');

  const corrected = await correction(llm, rows, loop, records);
  assert.equal(llm.calls.length, 2, 'the correction is the second ask, and there is no third');
  const second = askTextOf(llm.calls[1]);
  assert.equal(second.includes('Your previous answer could not be applied'), true,
    'the second ask states the refusal');
  assert.match(second, /^2\. \[read\] file-2\.txt/mu, 'the second ask names the refused row');
  assert.equal(/^1\. \[/mu.test(second), false, 'the answered row is not asked again');
  assert.equal(corrected.refused.get(2)?.code, 'malformed-row',
    'the correction reports its own reading');
});

test('a row refused twice is final, and its unit is kept', async () => {
  const records = collector();
  const rows = rowsOf(2);
  const llm = scriptedLlm([TABLE_REFUSED, CORRECTION_REFUSED, CLEAN]);
  const loop = await table(llm, rows, records);
  const corrected = await correction(llm, rows, loop, records);

  assert.equal(corrected.kept.has(2), false, 'a twice-refused row gains no verdict');
  assert.equal(corrected.refused.size, 1, 'the row is reported once, as refused');
  assert.equal(corrected.refused.get(2)?.table, 2, 'the correction\'s own send is named');
  assert.equal(corrected.kept.get(1)?.answer.verdict.action, 'keepall',
    'the answered row keeps its verdict');
  assert.equal(corrected.tables, 2, 'two sends, of which one is the correction');
  const line = records.find(record => record['kind'] === 'prune-correction');
  assert.equal(line?.['refusedRows'], 1, 'one row was refused');
  assert.equal(line?.['corrected'], 0, 'the correction settled nothing');
  assert.equal(line?.['stillRefused'], 1, 'the row is still refused');
  assert.deepEqual(line?.['reasons'], ['2:bad-range'],
    'the reason names the code the first answer broke');
  assert.equal(corrected.attemptTotals.reasked, 1, 'the pass counts one re-ask');
  assert.equal(corrected.attemptTotals.finalRefusals, 1, 'and one final refusal');
});

test('a row the model answers properly is asked once', async () => {
  const records = collector();
  const rows = rowsOf(2);
  const llm = scriptedLlm([CLEAN, CLEAN]);
  const loop = await table(llm, rows, records);
  assert.equal(loop.refused.size, 0, 'the table refuses nothing');
  const corrected = await correction(llm, rows, loop, records);
  assert.equal(corrected, loop, 'a clean answer is returned untouched');
  assert.equal(llm.calls.length, 1, 'a clean row is asked once and only once');
  assert.equal(records.some(record => record['kind'] === 'prune-correction'), false,
    'no correction is journaled');
});

test('every row of a fully refused table is asked twice, none three times', async () => {
  const records = collector();
  const rows = rowsOf(3);
  const allRefused = '{"1":{"keeplines":[[0,2]],"summary":"a"}}\n'
    + '{"2":{"keeplines":[[0,2]],"summary":"b"}}\n'
    + '{"3":{"keeplines":[[0,2]],"summary":"c"}}';
  const llm = scriptedLlm([allRefused, allRefused, allRefused]);
  const loop = await table(llm, rows, records);
  assert.equal(loop.refused.size, 3, 'the table refuses all three rows');
  const corrected = await correction(llm, rows, loop, records);
  assert.equal(llm.calls.length, 2, 'the correction asks them all once, and stops');
  assert.equal(corrected.refused.size, 3, 'all three stay refused');
  assert.equal(corrected.kept.size, 0, 'none of them gains a verdict');
});

runSuite('test/prune-one-retry.test.ts');

