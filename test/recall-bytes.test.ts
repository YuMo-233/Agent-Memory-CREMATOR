import assert from 'node:assert/strict';
import { canonicalManifestBytes, sha256Sync } from '@cremator/core';
import type { RecallRecord } from '@cremator/core';
import { runSuite, test } from './support/cases.mjs';
import { RECALL_MISSING_LINE, createDshRecallTool } from '../src/tools.js';

const encoder = new TextEncoder();

function recordOf(bytes: Uint8Array): RecallRecord {
  const source = { nodeId: 'result-1', sha256: sha256Sync(bytes), byteLength: bytes.length };
  const manifest = { version: 1 as const, sessionId: 'session-bytes',
    parts: [{ source, blobSha256: source.sha256, removedRanges: [] }] };
  const manifestSha = sha256Sync(canonicalManifestBytes(manifest));
  return { id: `recall:sha256:${manifestSha}`, manifestSha256: manifestSha, manifest,
    parts: [{ source, bytes, removedRanges: [] }] };
}

interface AnswerPart {
  readonly nodeId: string; readonly byteLength: number; readonly sha256: string;
  readonly encoding: string; readonly text: string;
}

function ask(record: RecallRecord): Promise<{ text: string | null; byteLength: number;
  parts: readonly AnswerPart[] }> {
  return createDshRecallTool({ recall: async () => record })
    .execute({ id: record.id }) as Promise<{ text: string | null; byteLength: number;
      parts: readonly AnswerPart[] }>;
}

test('ISSUE-1240: a stored copy whose bytes are not UTF-8 is returned exactly', async () => {
  const bytes = new Uint8Array([0xFF, 0xFE, 0x61, 0x00, 0x62, 0x00]);
  const record = recordOf(bytes);
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    'the bytes really are not UTF-8, so this case can be red');
  const answer = await ask(record);
  assert.notEqual(answer.text, RECALL_MISSING_LINE,
    'a copy that is stored and verified is never answered as a missing one');
  assert.equal(answer.text, null,
    'no whole body is claimed for bytes that are not UTF-8 text');
  const part = answer.parts[0];
  assert.ok(part !== undefined, 'the stored bytes come back as their own part');
  assert.equal(part.encoding, 'base64', 'the part says how to read its text');
  assert.equal(part.byteLength, bytes.length, 'the part keeps its recorded size');
  assert.equal(part.sha256, record.parts[0]?.source.sha256, 'the part keeps its hash');
  assert.deepEqual([...Buffer.from(part.text, 'base64')], [...bytes],
    'every stored byte survives the answer');
  assert.equal(answer.byteLength, bytes.length, 'the answer totals the stored bytes');
  const plain = recordOf(encoder.encode('plain row\n'));
  const textAnswer = await ask(plain);
  assert.equal(textAnswer.text, 'plain row\n', 'UTF-8 bytes still answer their own text');
  assert.equal(textAnswer.parts[0]?.encoding, 'utf-8', 'and they say so');
});

runSuite('test/recall-bytes.test.ts');

