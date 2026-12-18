
import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import {
  ENTRY_ASK_END_ANCHOR, bulkTableAskMessage, isRefusedPruneAnchor,
} from '@cremator/core';
import type { BulkTableRow, PruneAnchorRefusal, PruneAskRow } from '@cremator/core';
import {
  OPENCODE_ASK_FLOOR_BYTES, OPENCODE_ASK_GRAMMAR, OPENCODE_ASK_PROMPT_GRAMMAR,
  askPromptOf, buildOpencodeAskBatch, readOpencodeAskAnswer,
} from '../src/ask.js';
import type { OpencodeAskBatch } from '../src/ask.js';
import { createOpencodePort } from '../src/port.js';
import {
  assistantMessage, errorResult, sessionId, text, toolCall, toolMessage, toolResult,
  textResult, userMessage,
} from './fixtures.js';
import type { OpencodeMessage } from '../src/host.js';
import { runRows } from './rows.js';
import type { Row } from './rows.js';

const CLOCK = { nowMs: () => 1 };
const ROUND = 1;

const LARGE_BODY = `# Note\n\n${'body-'.repeat(180)}\n`;

function summaryWords(count: number): string {
  return Array.from({ length: count }, (_, index) => `w${String(index)}`).join(' ');
}

function portFor(messages: readonly OpencodeMessage[]) {
  return createOpencodePort({ sessionId, clock: CLOCK, messages });
}

function conversation(): OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('Read the note.')]),
    assistantMessage('msg_a1', [
      text('Reading NOTES.txt.'),
      toolCall('call_1', 'read', { filePath: 'NOTES.txt' }),
    ]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult(LARGE_BODY))]),
    assistantMessage('msg_a2', [text('The note says body.')]),
  ];
}

function syntheticBatch(lines: number): OpencodeAskBatch {
  return {
    rows: [{
      index: 1,
      unit: {
        id: 'unit:synthetic',
        nodeId: 'node:synthetic',
        source: { nodeId: 'node:synthetic', sha256: '', byteLength: 0 },
        path: null,
        span: {
          byteRange: { startByte: 0, endByteExclusive: 1 },
          lineRange: lines === 0 ? null : { startLine: 1, endLineInclusive: lines },
        },
        byteLength: 1,
      },
      anchor: { kind: 'read', path: 'NOTES.txt', callOrdinal: 1, anchors: ['line one'] },
    }],
    indices: [1],
    stamps: new Map([[1, { unitId: 'unit:synthetic', answeredInRound: ROUND }]]),
  } as unknown as OpencodeAskBatch;
}

function lineCountOf(row: PruneAskRow): number {
  const range = row.unit.span.lineRange;
  if (range === null) return 0;
  const count = range.endLineInclusive - range.startLine + 1;
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function parityRows(rows: readonly PruneAskRow[]): readonly BulkTableRow[] {
  return rows.map(row => {
    const anchor = row.anchor;
    return {
      index: row.index,
      call: anchor.kind,
      ...(anchor.path === undefined ? {} : { path: anchor.path }),
      callOrdinal: anchor.callOrdinal,
      ...(isRefusedPruneAnchor(anchor)
        ? { anchorLines: [], anchorRefusal: anchor.refusal }
        : { anchorLines: anchor.anchors }),
      lineCount: lineCountOf(row),
    };
  });
}

function syntheticRow(
  shape: { readonly lineRange: { readonly startLine: number;
    readonly endLineInclusive: number } | null; readonly refusal?: PruneAnchorRefusal },
): PruneAskRow {
  return {
    index: 1,
    unit: {
      id: 'unit:synthetic',
      nodeId: 'node:synthetic',
      kind: 'tool-result',
      source: { nodeId: 'node:synthetic', sha256: '', byteLength: 1 },
      path: null,
      span: {
        byteRange: { startByte: 0, endByteExclusive: 1 },
        lineRange: shape.lineRange,
      },
      byteLength: 1,
    },
    anchor: shape.refusal === undefined
      ? { kind: 'read', path: 'NOTES.txt', callOrdinal: 1, anchors: ['line one'] }
      : { kind: 'read', path: 'NOTES.txt', callOrdinal: 1, refusal: shape.refusal },
  };
}

function twoIdenticalCallConversation(): OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('Read the note twice.')]),
    assistantMessage('msg_a1', [toolCall('call_1', 'read', { filePath: 'NOTES.txt' })]),
    toolMessage('msg_t1', [toolResult('call_1', 'read',
      textResult(`# One\n\n${'alpha-'.repeat(120)}\n`))]),
    assistantMessage('msg_a2', [toolCall('call_2', 'read', { filePath: 'NOTES.txt' })]),
    toolMessage('msg_t2', [toolResult('call_2', 'read',
      textResult(`# Two\n\n${'bravo-'.repeat(120)}\n`))]),
    assistantMessage('msg_a3', [text('Both read.')]),
  ];
}

const ROWS: readonly Row[] = [
  { name: 'the-pass-tables-the-observed-array-and-keeps-l1', run(at) {
    const messages = conversation();
    const untouched = structuredClone(messages);
    const batch = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(batch !== null, at('one result node is tabled'));
    assert.equal(batch.rows.length, 1, at('one row per tool result'));
    assert.deepEqual(batch.indices, [1], at('indices are assigned from 1'));
    assert.equal(batch.rows[0]?.anchor.path, 'NOTES.txt',
      at('the row names the call target'));
    assert.equal(batch.rows[0]?.anchor.callOrdinal, 1, at('the call ordinal is numbered'));
    const anchor = batch.rows[0]?.anchor;
    assert.ok(anchor !== undefined && 'anchors' in anchor && anchor.anchors.length >= 1,
      at('the anchor quotes the node'));
    assert.equal(batch.floorBytes, OPENCODE_ASK_FLOOR_BYTES,
      at('the batch names the product floor it used'));
    assert.equal(batch.dropped.l1Removed, 0, at('one read proves no L1 removal'));
    assert.equal(batch.dropped.dedupeRemoved, 0, at('the dedupe is off by default'));
    assert.deepEqual(batch.dropped, {
      subFloor: 0, unseen: 0, asked: 0, orphan: 0, contained: 0,
      errorResult: 0, l1Removed: 0, dedupeRemoved: 0,
    }, at('the one eligible unit reached the table'));
    const prompt = batch.prompt ?? '';
    assert.ok(batch.prompt !== null, at('a table exists, so a prompt exists'));
    assert.equal(prompt,
      bulkTableAskMessage(parityRows(batch.rows), true),
      at('the prompt is core\'s jsonl-20-nokeepall entry message, byte for byte'));
    assert.match(prompt, /keep at most 70 percent of total lines/u,
      at('the session\'s first table ask states the 70 percent share'));
    assert.doesNotMatch(prompt, /keep at most 40 percent/u,
      at('the first ask never mixes in the later share'));
    assert.match(prompt, /^1\. \[read\] NOTES\.txt \(call #1\)/mu,
      at('the table carries the row address'));
    const lines = lineCountOf(batch.rows[0] as PruneAskRow);
    assert.ok(lines > 0, at('the row proves a positive line count'));
    const label = `[${String(lines)} line${lines === 1 ? '' : 's'}]`;
    assert.match(prompt,
      new RegExp(`^1\\. \\[read\\] NOTES\\.txt \\(call #1\\).* ${label.replace('[', '\\[').replace(']', '\\]')}$`, 'mu'),
      at('every row ends with its [L line(s)] count'));
    assert.ok(prompt.trimEnd().endsWith(ENTRY_ASK_END_ANCHOR),
      at('the post-table repeat closes on the end anchor'));
    assert.equal(prompt.split('Answer format:').length - 1, 2,
      at('the contract, the table and the repeat are the three pieces'));
    assert.deepEqual(messages, untouched, at('building the ask mutates nothing'));
  } },
  { name: 'asked-units-are-never-tabled-again', run(at) {
    const messages = conversation();
    const port = portFor(messages);
    const first = buildOpencodeAskBatch({ sessionId, messages, port, round: ROUND });
    assert.ok(first !== null, at('the first build tables the unit'));
    const second = buildOpencodeAskBatch({
      sessionId, messages, port, round: ROUND + 1,
      askedUnitIds: new Set(first.unitIds),
    });
    assert.equal(second?.rows.length, 0, at('a unit already asked yields no second row'));
    assert.equal(second?.prompt, null, at('no row means no table and no generate call'));
  } },
  { name: 'no-tool-result-yields-no-pass', run(at) {
    const messages: OpencodeMessage[] = [
      userMessage('msg_u1', [text('hello')]),
      assistantMessage('msg_a1', [text('hi')]),
    ];
    assert.equal(buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    }), null, at('a request with no result node has nothing to table'));
  } },
  { name: 'forgetall-reads-as-an-answered-verdict', run(at) {
    const messages = conversation();
    const batch = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(batch !== null, at('the batch is built'));
    const parsed = readOpencodeAskAnswer(batch,
      '{"1":{"forgetall":true,"summary":"stale note"}}');
    assert.deepEqual(parsed, [{ index: 1, unitId: batch.unitIds[0], status: 'answered',
      answer: { verdict: { unitId: batch.unitIds[0], answeredInRound: ROUND,
        action: 'forgetall', summary: 'stale note' } } }],
    at('the answer is read under core\'s jsonl-20-nokeepall reader'));
  } },
  { name: 'a-forgetall-summary-of-60-and-120-words-is-answered-whole', run(at) {
    const messages = conversation();
    const batch = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(batch !== null, at('the batch is built'));
    for (const count of [60, 120]) {
      const accepted = readOpencodeAskAnswer(batch,
        JSON.stringify({ 1: { forgetall: true, summary: summaryWords(count) } }));
      assert.deepEqual(accepted, [{ index: 1, unitId: batch.unitIds[0], status: 'answered',
        answer: { verdict: { unitId: batch.unitIds[0], answeredInRound: ROUND,
          action: 'forgetall', summary: summaryWords(count) } } }],
      at(`a ${String(count)}-word summary is answered whole`));
    }
  } },
  { name: 'a-literal-keepall-is-the-terminal-not-in-grammar-refusal', run(at) {
    const messages = conversation();
    const batch = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(batch !== null, at('the batch is built'));
    const parsed = readOpencodeAskAnswer(batch, '{"1":{"keepall":true}}');
    assert.deepEqual(parsed.map(row => [row.index, row.status,
      row.status === 'refused' ? row.code : null]),
    [[1, 'refused', 'action-not-in-grammar']],
    at('keepall is not offered; the row is refused and the unit keeps'));
  } },
  { name: 'a-partial-keeplines-is-answered-and-passed-through', run(at) {
    const batch = syntheticBatch(5);
    const parsed = readOpencodeAskAnswer(batch,
      '{"1":{"keeplines":[[1,3]],"summary":"keep the head"}}');
    assert.deepEqual(parsed, [{ index: 1, unitId: 'unit:synthetic', status: 'answered',
      answer: {
        verdict: { unitId: 'unit:synthetic', answeredInRound: ROUND,
          action: 'keeplines', ranges: [{ from: 1, to: 3 }] },
        keeplinesSummary: 'keep the head',
      } }],
    at('a partial keeplines is answered, never refused, so the apply path can remove its lines'));
  } },
  { name: 'a-whole-range-keeplines-normalizes-to-a-clean-keep', run(at) {
    const batch = syntheticBatch(5);
    const parsed = readOpencodeAskAnswer(batch,
      '{"1":{"keeplines":[[1,5]],"summary":"None"}}');
    assert.equal(parsed[0]?.status === 'answered'
      ? parsed[0].answer.verdict.action : null, 'keepall',
    at('the whole row keeps whole, whatever the summary says'));
  } },
  { name: 'a-keeplines-past-the-row-line-count-keeps-the-whole-row', run(at) {
    const batch = syntheticBatch(5);
    const parsed = readOpencodeAskAnswer(batch,
      '{"1":{"keeplines":[[1,6]],"summary":"None"}}');
    assert.deepEqual(parsed.map(row => [row.index, row.status,
      row.status === 'answered' ? row.answer.verdict.action : null]),
    [[1, 'answered', 'keepall']],
    at('a span past the row\'s own L keeps the whole row'));
  } },
  { name: 'forgetlines-is-refused-not-in-grammar', run(at) {
    const messages = conversation();
    const batch = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(batch !== null, at('the batch is built'));
    const parsed = readOpencodeAskAnswer(batch,
      '{"1":{"forgetlines":[[1,1]],"summary":"drop one"}}');
    assert.deepEqual(parsed.map(row => [row.index, row.status,
      row.status === 'refused' ? row.code : null]),
    [[1, 'refused', 'action-not-in-grammar']],
    at('forgetlines is not an action this grammar reads'));
  } },
  { name: 'a-missing-row-keeps-its-unit', run(at) {
    const messages = conversation();
    const batch = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(batch !== null, at('the batch is built'));
    const parsed = readOpencodeAskAnswer(batch, '{}');
    assert.deepEqual(parsed.map(row => [row.index, row.status]), [[1, 'refused']],
      at('an answer with no verdict refuses the row and keeps it'));
  } },
  { name: 'the-first-ask-states-70-percent-and-every-later-one-40', run(at) {
    const messages = conversation();
    const first = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: 1, firstTrigger: true,
    });
    const later = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: 2, firstTrigger: false,
    });
    assert.match(first?.prompt ?? '', /keep at most 70 percent of total lines/u,
      at('the first table ask states 70 percent'));
    assert.doesNotMatch(first?.prompt ?? '', /keep at most 40 percent/u,
      at('one message never states both shares'));
    assert.match(later?.prompt ?? '', /keep at most 40 percent of total lines/u,
      at('a later table ask states 40 percent'));
    assert.doesNotMatch(later?.prompt ?? '', /keep at most 70 percent/u,
      at('a later ask never restates the first share'));
    assert.equal((later?.prompt ?? '').split('keep at most 40 percent').length - 1, 2,
      at('the pre-table contract and the post-table repeat state the same share'));
  } },
  { name: 'a-zero-line-row-states-zero-lines-and-the-same-bytes', run(at) {
    const rows = [syntheticRow({ lineRange: null })];
    const prompt = askPromptOf(rows, true);
    assert.match(prompt, /^1\. \[read\] NOTES\.txt \(call #1\).* \[0 lines\]$/mu,
      at('a zero-line unit states its own count, never a blank suffix'));
    assert.equal(prompt,
      bulkTableAskMessage(parityRows(rows), true),
      at('the zero-line row renders the core message\'s bytes'));
  } },
  { name: 'a-refused-anchor-renders-its-note-and-the-same-bytes', run(at) {
    const rows = [syntheticRow({
      lineRange: { startLine: 1, endLineInclusive: 1 }, refusal: 'missing-node',
    })];
    const prompt = askPromptOf(rows, true);
    assert.match(prompt, /anchor unavailable: missing-node/u,
      at('a refused anchor renders its note instead of an empty list'));
    assert.equal(prompt,
      bulkTableAskMessage(parityRows(rows), true),
      at('the refused-anchor row renders the core message\'s bytes'));
  } },
  { name: 'a-whole-range-keeplines-on-a-zero-line-row-is-refused', run(at) {
    const batch = syntheticBatch(0);
    const whole = readOpencodeAskAnswer(batch,
      '{"1":{"keeplines":[[1,1]],"summary":"None"}}');
    assert.deepEqual(whole.map(row => [row.index, row.status,
      row.status === 'refused' ? row.code : null]),
    [[1, 'refused', 'spans-outside-result']],
    at('the sentinel normalization of a whole-range keeplines on a zero-line row keeps it'));
    const literal = readOpencodeAskAnswer(batch, '{"1":{"keepall":true}}');
    assert.deepEqual(literal.map(row => [row.index, row.status,
      row.status === 'refused' ? row.code : null]),
    [[1, 'refused', 'action-not-in-grammar']],
    at('a literal keepall is still the grammar refusal, never a keep'));
  } },
  { name: 'the-row-call-ordinal-is-the-pass-ordinal-not-a-recount', run(at) {
    const messages = twoIdenticalCallConversation();
    const first = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND,
    });
    assert.ok(first !== null, at('the probe pass is built'));
    assert.deepEqual(first.rows.map(row => [row.index, row.anchor.callOrdinal]),
      [[1, 1], [2, 2]], at('the pass numbers both identical calls in row order'));
    const second = buildOpencodeAskBatch({
      sessionId, messages, port: portFor(messages), round: ROUND + 1,
      askedUnitIds: new Set(first.unitIds.slice(0, 1)),
    });
    assert.ok(second !== null, at('the filtered pass is built'));
    assert.equal(second.rows.length, 1, at('the first identical call is already asked'));
    assert.equal(second.rows[0]?.anchor.callOrdinal, 2,
      at('the tabled row keeps the pass ordinal'));
    assert.match(second.prompt ?? '',
      /^2\. \[read\] NOTES\.txt \(call #2\)/mu,
      at('the table prints the pass ordinal, never a recount of the tabled subset'));
    assert.equal(second.prompt,
      bulkTableAskMessage(parityRows(second.rows), true),
      at('the filtered table still renders the core message bytes'));
  } },
  { name: 'the-grammar-id-is-the-one-the-mount-sends', run(at) {
    assert.equal(OPENCODE_ASK_GRAMMAR, 'prune-two-option',
      at('the mount-option id stays stable; its message and reader are jsonl-20-nokeepall'));
    assert.equal(OPENCODE_ASK_PROMPT_GRAMMAR, 'jsonl-20-nokeepall',
      at('the wire grammar the journal names is the message that actually ran'));
  } },
];

test('the prune ask: the pass plan, the table, and one reading per index', async () => {
  await runRows(ROWS);
});

test('a sub-floor result is never tabled', () => {
  const messages: OpencodeMessage[] = [
    userMessage('msg_u1', [text('read it')]),
    assistantMessage('msg_a1', [toolCall('call_small', 'read', { filePath: 'small.txt' })]),
    toolMessage('msg_t1', [toolResult('call_small', 'read', textResult('small body'))]),
  ];
  assert.equal(buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  }), null, 'a result below the 512-byte floor yields no unit and no pass');
});

test('the dropped counts name every unit the observed array carried', () => {
  const messages: OpencodeMessage[] = [
    userMessage('msg_u1', [text('read both')]),
    assistantMessage('msg_a1', [toolCall('call_small', 'read', { filePath: 'small.txt' })]),
    toolMessage('msg_t1', [toolResult('call_small', 'read', textResult('small body'))]),
    assistantMessage('msg_a2', [toolCall('call_large', 'read', { filePath: 'large.txt' })]),
    toolMessage('msg_t2', [toolResult('call_large', 'read', textResult(LARGE_BODY))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  });
  assert.ok(batch !== null);
  assert.equal(batch.rows.length, 1, 'only the large result is tabled');
  assert.deepEqual(batch.dropped, {
    subFloor: 1, unseen: 0, asked: 0, orphan: 0, contained: 0,
    errorResult: 0, l1Removed: 0, dedupeRemoved: 0,
  }, 'the sub-floor result is counted, not silently lost');
});

test('an already-asked unit is counted, never retabled', () => {
  const first = conversation();
  const firstBatch = buildOpencodeAskBatch({
    sessionId, messages: first, port: portFor(first), round: ROUND,
  });
  assert.ok(firstBatch !== null);
  const messages: OpencodeMessage[] = [
    ...structuredClone(first),
    assistantMessage('msg_a3', [toolCall('call_2', 'read', { filePath: 'second.txt' })]),
    toolMessage('msg_t2', [toolResult('call_2', 'read', textResult(`# Other\n\n${'x-'.repeat(400)}`))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND + 1,
    askedUnitIds: new Set(firstBatch.unitIds),
  });
  assert.ok(batch !== null);
  assert.equal(batch.rows.length, 1, 'only the new unit is tabled');
  assert.equal(batch.dropped.asked, 1, 'the already-asked unit is counted');
});

test('a skill result is exempt from the T1 table', () => {
  const messages = [
    userMessage('msg_u_skill', [text('Load the skill, then read the note.')]),
    assistantMessage('msg_a_skill', [toolCall('call_skill', 'skill', { name: 'zebra-skill' })]),
    toolMessage('msg_t_skill', [toolResult('call_skill', 'skill',
      textResult(`# Skill\n\n${'skill-'.repeat(120)}`))]),
    assistantMessage('msg_a_read', [toolCall('call_read', 'read', { filePath: 'NOTES.txt' })]),
    toolMessage('msg_t_read', [toolResult('call_read', 'read', textResult(LARGE_BODY))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  });
  assert.ok(batch !== null);
  assert.deepEqual(batch.rows.map(row => row.anchor.kind), ['read'],
    'tier 1 tables the read and leaves the skill out');
  assert.equal(batch.prompt?.includes('zebra-skill'), false,
    'the skill never reaches the tier-1 prompt');
});

test('a seen filter tables only what a sent request carried', () => {
  const messages = conversation();
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
    seenNodeIds: new Set(),
  });
  assert.ok(batch !== null, 'the pass still plans the array');
  assert.equal(batch.rows.length, 0, 'nothing is tabled before a request carried it');
  assert.equal(batch.prompt, null, 'no row means no prompt');
  assert.equal(batch.dropped.unseen, 1, 'the unsent unit is counted by name');
});

test('an orphan result is skipped with its own bucket, a paired one is tabled', () => {
  const messages: OpencodeMessage[] = [
    userMessage('msg_u1', [text('read the notes')]),
    toolMessage('msg_t_orphan', [toolResult('call_orphan', 'read',
      textResult(`# Orphan\n\n${'orphan-'.repeat(90)}\n`))]),
    assistantMessage('msg_a1', [toolCall('call_ok', 'read', { filePath: 'NOTES.txt' })]),
    toolMessage('msg_t1', [toolResult('call_ok', 'read', textResult(LARGE_BODY))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  });
  assert.ok(batch !== null, 'the paired result is still tableable');
  assert.equal(batch.rows.length, 1, 'the orphan result is never a row');
  assert.equal(batch.dropped.orphan, 1, 'the orphan result has its own named counter');
  assert.ok((batch.prompt ?? '').includes('NOTES.txt'),
    'the paired result reaches the table');
  assert.doesNotMatch(batch.prompt ?? '', /orphan-/u,
    'no bytes of the orphan result are quoted in the table');
});

test('an error result is its own drop bucket beside a normal result', () => {
  const messages: OpencodeMessage[] = [
    userMessage('msg_u1', [text('read both')]),
    assistantMessage('msg_a1', [toolCall('call_err', 'read', { filePath: 'GONE.txt' })]),
    toolMessage('msg_te', [toolResult('call_err', 'read',
      errorResult(`ENOENT: ${'missing-'.repeat(90)}`))]),
    assistantMessage('msg_a2', [toolCall('call_ok', 'read', { filePath: 'NOTES.txt' })]),
    toolMessage('msg_t1', [toolResult('call_ok', 'read', textResult(LARGE_BODY))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  });
  assert.ok(batch !== null, 'the normal result is tableable');
  assert.deepEqual(batch.rows.map(row => row.anchor.path), ['NOTES.txt'],
    'only the normal result reaches the table');
  assert.equal(batch.dropped.errorResult, 1,
    'the error result is counted in its own bucket');
  assert.equal(batch.dropped.contained, 0,
    'the error result is never counted as contained');
  assert.doesNotMatch(batch.prompt ?? '', /missing-/u,
    'no bytes of the error result are quoted in the table');
});

test('L1 removes a byte-identical duplicate before the table is built', () => {
  const messages: OpencodeMessage[] = [
    userMessage('msg_u1', [text('run both')]),
    assistantMessage('msg_a1', [toolCall('call_a', 'bash', { command: 'ls' })]),
    toolMessage('msg_ta', [toolResult('call_a', 'bash', textResult(LARGE_BODY))]),
    assistantMessage('msg_a2', [toolCall('call_b', 'bash', { command: 'ls' })]),
    toolMessage('msg_tb', [toolResult('call_b', 'bash', textResult(LARGE_BODY))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  });
  assert.ok(batch !== null);
  assert.equal(batch.plan.l1.removals.length, 1,
    'the duplicate family proves one removal in the pass plan');
  assert.equal(batch.plan.l1.removals[0]?.rule, 'byte-identical-duplicates',
    'the proof names the family');
  assert.equal(batch.rows.length, 1, 'the surviving copy is the only table row');
  assert.equal(batch.dropped.l1Removed, 1, 'the plan removal is counted by name');
});

test('no row cap: one ask tables every eligible unit, past the old twelve', () => {
  const count = 14;
  const messages: OpencodeMessage[] = [userMessage('msg_u', [text('read many')])];
  for (let index = 0; index < count; index += 1) {
    const callId = `call_${String(index)}`;
    messages.push(assistantMessage(`msg_a_${String(index)}`,
      [toolCall(callId, 'read', { filePath: `file-${String(index)}.txt` })]));
    messages.push(toolMessage(`msg_t_${String(index)}`,
      [toolResult(callId, 'read', textResult(`file-${String(index)}: ${'y'.repeat(600)}`))]));
  }
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND,
  });
  assert.ok(batch !== null);
  assert.equal(batch.rows.length, count,
    'one ask tables every eligible unit — no row cap');
  assert.deepEqual(batch.indices,
    Array.from({ length: count }, (_, index) => index + 1),
    'the tabled rows are numbered 1..N in transcript order');
  assert.deepEqual(batch.dropped, {
    subFloor: 0, unseen: 0, asked: 0, orphan: 0, contained: 0,
    errorResult: 0, l1Removed: 0, dedupeRemoved: 0,
  }, 'no unit was dropped, and no cap bucket exists');
  assert.equal(batch.unitIds.length, count,
    'every tabled unit is claimed for the ask-once set');
  assert.match(batch.prompt ?? '', new RegExp(`^${String(count)}\\. \\[read\\] file-`, 'mu'),
    'the last unit is addressed by its own index');
});

test('a receipt marker in call arguments is not tabled', () => {
  const recallId = `recall:sha256:${"c".repeat(64)}`;
  const receipt = `[not retained] read (call #1) arguments · about: ${"x".repeat(480)} · necromancy ${recallId}`;
  const messages: OpencodeMessage[] = [
    userMessage('msg_u', [text('read both')]),
    assistantMessage('msg_a_receipt', [toolCall('call_receipt', 'read', { racoonsReceipt: receipt })]),
    toolMessage('msg_t_receipt', [toolResult('call_receipt', 'read', textResult('tiny\n'))]),
    assistantMessage('msg_a_read', [toolCall('call_read', 'read', { filePath: 'NOTES.txt' })]),
    toolMessage('msg_t_read', [toolResult('call_read', 'read', textResult(LARGE_BODY))]),
  ];
  const batch = buildOpencodeAskBatch({
    sessionId, messages, port: portFor(messages), round: ROUND, scope: 'expanded',
  });
  assert.ok(batch !== null);
  assert.equal(batch.rows.some(row => row.unit.kind === 'tool-call-arguments'), false,
    'the receipt marker is not a row');
  assert.deepEqual(batch.rows.map(row => row.anchor.kind), ['read'],
    'only the ordinary read is tabled');
  assert.equal(JSON.stringify(messages).includes(recallId), true,
    'the first recall id still stands in the request');
});

runSuite("packages/adapters/opencode/test/ask.test.ts");
