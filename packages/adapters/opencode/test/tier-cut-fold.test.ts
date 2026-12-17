
import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { foldOpencodeMessages } from '../src/tier-cut-fold.js';
import { assistantMessage, reasoning, text, toolCall } from './fixtures.js';

test('T2 fold keeps an assistant plain-text reply when reasoning is empty', () => {
  const messages = [assistantMessage('m1', [text('The answer is 42.')])];
  const fold = foldOpencodeMessages(messages, 0, messages.length);
  assert.equal(fold.counts.assistant, 1);
  assert.ok(fold.text.includes('[assistant]\nThe answer is 42.'));
});

test('T2 fold keeps reasoning and an assistant plain-text reply together', () => {
  const messages = [assistantMessage('m1', [reasoning('Think first.'), text('I will read the file.')])];
  const fold = foldOpencodeMessages(messages, 0, messages.length);
  assert.equal(fold.counts.reasoning, 1);
  assert.equal(fold.counts.assistant, 1);
  assert.ok(fold.text.includes('[reasoning]\nThink first.'));
  assert.ok(fold.text.includes('[assistant]\nI will read the file.'));
});

test('T2 fold keeps reasoning, an assistant plain-text reply, and its tool-call action line', () => {
  const messages = [assistantMessage('m1', [
    reasoning('Think first.'),
    text('I will read the file.'),
    toolCall('c1', 'read', { filePath: 'src/a.ts' }),
  ])];
  const fold = foldOpencodeMessages(messages, 0, messages.length);
  assert.equal(fold.counts.reasoning, 1);
  assert.equal(fold.counts.assistant, 1);
  assert.equal(fold.counts.action, 1);
  assert.ok(fold.text.includes('[assistant]\nI will read the file.'));
  assert.ok(fold.text.includes('read file: src/a.ts'));
});

runSuite('packages/adapters/opencode/test/tier-cut-fold.test.ts');
