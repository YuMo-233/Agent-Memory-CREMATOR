import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { ENTRY_ASK_END_ANCHOR, readJsonl20NoKeepallAnswer } from '@cremator/core';
import { replyShapeOf } from '../src/reply-shape.js';


test('empty text names itself empty, with no lines', () => {
  for (const text of ['', '   ', '\n\t\n']) {
    assert.deepEqual(replyShapeOf(text),
      { replyHead: text, replyTail: text, replyChars: text.length, replyLines: 0,
        replyShape: 'empty' }, JSON.stringify(text));
  }
  assert.deepEqual(replyShapeOf('  \n  '),
    { replyHead: '  \n  ', replyTail: '  \n  ', replyChars: 5, replyLines: 0,
      replyShape: 'empty' });
});

test('one JSON object per line names itself jsonl, one-brace-short lines included', () => {
  const good = '{"1":{"keepall":true}}\n{"2":{"forgetall":true,"forgotten":"old log"}}';
  assert.equal(replyShapeOf(good).replyShape, 'jsonl');
  assert.equal(replyShapeOf(good).replyLines, 2);
  const draws = '{"1":{"forgetall":true,"forgotten":"completed MinHashEncoder task context"}\n'
    + '{"2":{"forgetall":true,"forgotten":"completed MinHashEncoder source details"}';
  assert.equal(replyShapeOf(draws).replyShape, 'jsonl');
  assert.equal(replyShapeOf(draws).replyLines, 2);
  const braces = '{"1":{"forgetall":true,"forgotten":"} }"}';
  assert.equal(replyShapeOf(braces).replyShape, 'jsonl');
  const joined = '{"1":{"keepall":true}}{"2":{"forgetall":true,"forgotten":"old log"}}';
  assert.equal(replyShapeOf(joined).replyShape, 'jsonl');
  assert.equal(replyShapeOf(joined).replyLines, 1);
});

test('one JSON document names itself json-document, on one line or spread over lines', () => {
  assert.equal(replyShapeOf('{"1":{"keepall":true}}').replyShape, 'json-document');
  assert.equal(replyShapeOf('{\n  "1": {"keepall": true},\n  "2": {"keepall": true}\n}')
    .replyShape, 'json-document');
  const everyKey = '{"1":{"keepall":true},"2":{"forgetall":true,"forgotten":"x"}}';
  assert.equal(replyShapeOf(everyKey).replyShape, 'json-document');
});

test('a code fence names itself fenced, whatever the block holds', () => {
  assert.equal(replyShapeOf('```\n{"1":{"keepall":true}}\n```').replyShape, 'fenced');
  assert.equal(replyShapeOf('```jsonl\nnot json at all').replyShape, 'fenced');
});

test('prose around JSON names itself prose-mixed; pure prose is unparsable', () => {
  const mixed = 'Here is the answer:\n{"1":{"keepall":true}}\n{"2":{"keepall":true}}';
  assert.equal(replyShapeOf(mixed).replyShape, 'prose-mixed');
  const broken = '{"1":{"keepall":true}}\n{"2":{"forgetall":true "forgotten":"x"}}\n'
    + '{"3":{"keepall":true}}';
  assert.equal(replyShapeOf(broken).replyShape, 'prose-mixed');
  assert.equal(replyShapeOf(broken).replyLines, 3);
  assert.equal(replyShapeOf('I kept everything; nothing looked stale.').replyShape, 'unparsable');
});

test('an anchor-only reply names itself unparsable, never jsonl', () => {
  const echo = replyShapeOf(ENTRY_ASK_END_ANCHOR);
  assert.equal(echo.replyShape, 'unparsable',
    'an anchor-only reply must name itself unparsable, never jsonl (V-01)');
  assert.equal(echo.replyLines, 1);
  assert.equal(echo.replyChars, ENTRY_ASK_END_ANCHOR.length);
  const refused = readJsonl20NoKeepallAnswer(ENTRY_ASK_END_ANCHOR, [1, 2]).rows;
  assert.deepEqual(refused.map(row => row.status === 'refused' ? row.code : row.status),
    ['answer-unreadable', 'answer-unreadable']);
});

test('a real two-line reply stays jsonl, with or without the echoed anchor', () => {
  const good = '{"1":{"forgetall":true,"forgotten":"old log"}}\n'
    + '{"2":{"forgetall":true,"forgotten":"old task"}}';
  assert.equal(replyShapeOf(good).replyShape, 'jsonl');
  assert.equal(replyShapeOf(`${good}\n${ENTRY_ASK_END_ANCHOR}`).replyShape, 'jsonl');
  const rows = readJsonl20NoKeepallAnswer(good, [1, 2]).rows;
  assert.deepEqual(rows.map(row => row.status), ['answered', 'answered']);
});

test('the excerpts ride verbatim: 160 characters each side, and a short reply is both', () => {
  const text = `${'a'.repeat(200)}MIDDLE${'b'.repeat(200)}`;
  const read = replyShapeOf(text);
  assert.equal(read.replyChars, 406);
  assert.equal(read.replyHead, 'a'.repeat(160));
  assert.equal(read.replyTail, 'b'.repeat(160));
  const short = replyShapeOf('{"1":{"keepall":true}}');
  assert.equal(short.replyHead, '{"1":{"keepall":true}}');
  assert.equal(short.replyTail, '{"1":{"keepall":true}}');
  assert.equal(short.replyChars, 22);
});

runSuite("test/reply-shape.test.ts");

