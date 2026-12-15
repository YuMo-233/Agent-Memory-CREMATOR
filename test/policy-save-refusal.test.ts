import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { POLICY_ROUTE_PATH, handlePolicyRequest } from '../src/policy-route.js';
import type { PolicyRouteHost } from '../src/policy-route.js';
import {
  SESSION_POLICY_FILE, SessionPolicyStore, sessionPolicyPath,
} from '../src/session-policy.js';

const SITE = '127.0.0.1:3080';
const SESSION = 'ses_refusal';

function makeRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'cremator-policy-refusal-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function makeHost(root: string): PolicyRouteHost {
  const store = new SessionPolicyStore();
  return {
    sessions: new Map(),
    storageRoot: root,
    configWindowTokens: 400_000,
    tiered: true,
    config: {
      pruneThresholdTokens: 100_000,
      tieredCompaction: DEFAULT_TIERED_COMPACTION,
    },
    readPolicy: sessionId => store.read(root, sessionId),
    savePolicy: (sessionId, policy) => {
      if (policy === null) store.clear(root, sessionId);
      else store.write(root, sessionId, policy);
    },
  };
}

function request(method: string, body?: unknown): Request {
  const headers: Record<string, string> = { host: SITE, origin: `http://${SITE}` };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json', ...headers };
    init.body = JSON.stringify(body);
  }
  return new Request(`http://${SITE}${POLICY_ROUTE_PATH}?session=${SESSION}`, init);
}

function unreadableCopies(path: string): string[] {
  return readdirSync(dirname(path))
    .filter(name => name.startsWith(`${SESSION_POLICY_FILE}.unreadable-`))
    .sort();
}

test('ISSUE-1428: an unreadable policy file refuses the save and keeps a timestamped copy',
  async (t) => {
    const root = makeRoot(t);
    const path = sessionPolicyPath(root, SESSION);
    mkdirSync(dirname(path), { recursive: true });
    const corrupt = '{ "enabled": false, "t1TriggerRatio": 0.3,\n';
    writeFileSync(path, corrupt, 'utf8');
    const warnings: string[] = [];
    const response = await handlePolicyRequest(makeHost(root),
      request('PUT', { t2PostPassRatio: 0.45 }),
      { warn: message => warnings.push(message), journal: () => {} });
    assert.equal(response.status, 400);
    const answer = await response.json() as { error?: string };
    assert.match(answer.error ?? '', /unreadable policy\.json/u);
    assert.equal(readFileSync(path, 'utf8'), corrupt, 'the original bytes stay');
    const copies = unreadableCopies(path);
    assert.equal(copies.length, 1, 'one timestamped copy was kept');
    assert.equal(readFileSync(join(dirname(path), copies[0]!), 'utf8'), corrupt);
    assert.equal(warnings.length, 1, 'the refusal is logged once');
    assert.match(warnings[0] ?? '', /unreadable policy\.json/u);
  });

test('ISSUE-1428: a readable policy file still merges and saves', async (t) => {
  const root = makeRoot(t);
  const path = sessionPolicyPath(root, SESSION);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ enabled: false, t1TriggerRatio: 0.3 }), 'utf8');
  const response = await handlePolicyRequest(makeHost(root),
    request('PUT', { t2PostPassRatio: 0.45 }));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    enabled: false, t1TriggerRatio: 0.3, t2PostPassRatio: 0.45,
  });
  assert.deepEqual(unreadableCopies(path), [], 'a valid save copies nothing aside');
});

test('ISSUE-1428: a missing policy file still initialises normally', async (t) => {
  const root = makeRoot(t);
  const path = sessionPolicyPath(root, SESSION);
  const response = await handlePolicyRequest(makeHost(root),
    request('PUT', { enabled: false }));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { enabled: false });
  assert.deepEqual(unreadableCopies(path), [], 'nothing was copied aside');
});

runSuite('test/policy-save-refusal.test.ts');

