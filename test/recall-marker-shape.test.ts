import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type { RecallRecord, ToolSpec } from '@cremator/core';
import { canonicalManifestBytes, sha256Sync } from '@cremator/core';
import { DSH_TOOL_SPECS, RECALL_MISSING_LINE, createDshTools } from '../src/tools.js';
import type { DshRecallOutput } from '../src/tools.js';

const encoder = new TextEncoder();

function recallRecord(body: string): RecallRecord {
  const partBytes = encoder.encode(body);
  const sha = sha256Sync(partBytes);
  const source = { nodeId: 'result-1', sha256: sha, byteLength: partBytes.length };
  const manifest = { version: 1 as const, sessionId: 'session-1',
    parts: [{ source, blobSha256: sha, removedRanges: [] }] };
  const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
  return { id: `recall:sha256:${manifestSha256}`, manifestSha256, manifest,
    parts: [{ source, bytes: partBytes, removedRanges: [] }] };
}

const recallSpec = DSH_TOOL_SPECS.find(spec => spec.name === 'necromancy') as ToolSpec;

const SENTINEL_IDS = [
  'e08060be75515b5e34fe73a8c3282a59dc3297f11e275baf65b16685aa5f8b94',
  'f6a4a96b34dad0378fd90f3e00d9895687c8d698edb18d108ebae9548cd8f86e',
  '5f82396b703d376ca392bf7afbdd6d27fe31b3bc79fb1d49384b6c50b272c637',
  '7a064cf986ef56e37cd12580252689782c1cf355993461a93bd0c7ce391c81fb',
  '5e537fd21ae214bd0c7a5f736e40ba19c25409fa614b782a04eeecf847d9cc1b',
  '8b8d8fa3e7d3d958f84627296a69101b1b585300bbfea4fd2abeff6d8a6506a8',
] as const;

function sentinel(recallId: string): Record<string, unknown> {
  return { cremator: 'removed', v: 1, recall: recallId };
}

test('the payload the model copied is accepted and restores the bytes', async () => {
  const body = 'archived bytes\nthe marker replaced the call arguments\n';
  const record = recallRecord(body);
  const asked: string[] = [];
  const tools = createDshTools({ recall: async id => { asked.push(id); return record; } });
  const recall = tools.find(tool => tool.spec.name === 'necromancy');
  assert.ok(recall !== undefined, 'the recall tool is registered');
  for (const hex of SENTINEL_IDS) {
    const payload = sentinel(`recall:sha256:${hex}`);
    const output = await recall.execute(payload) as DshRecallOutput | { text: string };
    assert.equal(typeof output.text, 'string', 'the payload reaches the tool');
  }
  const own = await recall.execute(sentinel(record.id)) as DshRecallOutput;
  assert.equal(own.text, body, 'the marker\'s own id restores the archived bytes');
  assert.equal(own.recallId, record.id, 'the canonical id is echoed');
  assert.equal(asked[asked.length - 1], record.id, 'the source is asked for the canonical id');
});

test('the shipped id spelling still works beside it', async () => {
  const body = 'one body\n';
  const record = recallRecord(body);
  const tools = createDshTools({ recall: async () => record });
  const recall = tools.find(tool => tool.spec.name === 'necromancy');
  assert.ok(recall !== undefined, 'the recall tool is registered');
  const output = await recall.execute({ id: record.id }) as DshRecallOutput;
  assert.equal(output.text, body, '{"id": <receipt id>} still restores the bytes');
});

test('a payload that names no id answers the one line, never a throw', async () => {
  const record = recallRecord('x\n');
  const asked: string[] = [];
  const tools = createDshTools({ recall: async id => { asked.push(id); return record; } });
  const recall = tools.find(tool => tool.spec.name === 'necromancy');
  assert.ok(recall !== undefined, 'the recall tool is registered');
  for (const payload of [{}, { cremator: 'removed', v: 1 }, { recall: '' }, { id: 5 }]) {
    const output = await recall.execute(payload) as { text: string };
    assert.equal(output.text, RECALL_MISSING_LINE,
      `a payload without an id (${JSON.stringify(payload)}) answers the one line`);
  }
  assert.deepEqual(asked, [], 'nothing without an id reaches the source');
});

test('the host validator no longer refuses the marker before the tool sees it', () => {
  const parameters = recallSpec.parameters as Record<string, unknown>;
  const properties = parameters['properties'] as Record<string, unknown>;
  assert.equal(parameters['type'], 'object', 'the schema is an object');
  assert.ok('id' in properties, 'the shipped key is declared');
  assert.ok('recall' in properties, 'the marker\'s key is declared');
  const required = parameters['required'];
  assert.ok(required === undefined || (Array.isArray(required) && required.length === 0),
    'no key is required, so a marker payload passes the required check');
  assert.equal(parameters['additionalProperties'], true,
    'unknown keys are allowed, so `cremator` and `v` pass');
  const marker = sentinel(`recall:sha256:${'a'.repeat(64)}`);
  for (const key of Array.isArray(required) ? required : []) {
    assert.ok(key in marker, `the marker carries the required key ${String(key)}`);
  }
});

runSuite("test/recall-marker-shape.test.ts");

