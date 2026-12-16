import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { createOpencodeMount } from '../src/plugin.js';
import type { OpencodeJournalRecord } from '../src/plugin.js';
import {
  ALL_SESSIONS_DEFAULTS_FILE, sessionPolicyPath,
} from '../src/session-policy-store.js';
import { resolveStorage, sessionStorage } from '../src/storage.js';

const ID = 'ses_policy_refusal';

function scratch(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-oc-policy-refusal-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function policyPathOf(root: string): string {
  const path = sessionPolicyPath(sessionStorage(resolveStorage({ crematorStorageRoot: root }), ID));
  assert.ok(path !== null, 'a durable root has a policy file');
  return path;
}

function mountAt(root: string, journal: OpencodeJournalRecord[]): ReturnType<typeof createOpencodeMount> {
  return createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => journal.push(record),
    tieredCompaction: DEFAULT_TIERED_COMPACTION,
    contextWindowTokens: 200_000,
    askGenerate: async () => ({ text: '' }),
  });
}

function copiesOf(path: string, file: string): string[] {
  return readdirSync(dirname(path))
    .filter(name => name.startsWith(`${file}.unreadable-`))
    .sort();
}

test('ISSUE-1428: an unreadable policy.json refuses the save and keeps a timestamped copy',
  async (t) => {
    const dir = scratch(t);
    const root = join(dir, 'store');
    const path = policyPathOf(root);
    mkdirSync(dirname(path), { recursive: true });
    const corrupt = '{ "version": 1, "t1Percent": 30,\n';
    writeFileSync(path, corrupt, 'utf8');
    const rows: OpencodeJournalRecord[] = [];
    const mount = mountAt(root, rows);
    try {
      const view = mount.policySet(ID, { autoPrune: false });
      assert.equal(view.ok, false, 'the save is refused');
      assert.match(view.reason ?? '', /unreadable policy\.json/u);
      assert.equal(readFileSync(path, 'utf8'), corrupt, 'the original bytes stay');
      const copies = copiesOf(path, 'policy.json');
      assert.equal(copies.length, 1, 'one timestamped copy was kept');
      assert.equal(readFileSync(join(dirname(path), copies[0]!), 'utf8'), corrupt);
      const refused = rows.find(row => row.kind === 'mount-state-error'
        && row['fact'] === 'policy-save-refused');
      assert.ok(refused !== undefined, 'the refusal is journalled');
      assert.match(String(refused?.['message'] ?? ''), /unreadable policy\.json/u);
    } finally {
      await mount.close();
    }
  });

test('ISSUE-1428: a readable policy.json still merges and saves', async (t) => {
  const dir = scratch(t);
  const root = join(dir, 'store');
  const path = policyPathOf(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, autoPrune: false, t1Percent: 30 }), 'utf8');
  const mount = mountAt(root, []);
  try {
    const view = mount.policySet(ID, { t2Percent: 50 });
    assert.equal(view.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      version: 1, autoPrune: false, t1Percent: 30, t2Percent: 50,
    });
    assert.deepEqual(copiesOf(path, 'policy.json'), [], 'a valid save copies nothing aside');
  } finally {
    await mount.close();
  }
});

test('ISSUE-1428: a missing policy file still initialises normally', async (t) => {
  const dir = scratch(t);
  const root = join(dir, 'store');
  const path = policyPathOf(root);
  const mount = mountAt(root, []);
  try {
    const view = mount.policySet(ID, { autoPrune: false });
    assert.equal(view.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, autoPrune: false });
    assert.deepEqual(copiesOf(path, 'policy.json'), [], 'nothing was copied aside');
  } finally {
    await mount.close();
  }
});

test('ISSUE-1428: an unreadable defaults.json refuses the defaults save too', async (t) => {
  const dir = scratch(t);
  const root = join(dir, 'store');
  mkdirSync(root, { recursive: true });
  const path = join(root, ALL_SESSIONS_DEFAULTS_FILE);
  const corrupt = '{ "version": 1, ';
  writeFileSync(path, corrupt, 'utf8');
  const rows: OpencodeJournalRecord[] = [];
  const mount = mountAt(root, rows);
  try {
    const view = mount.policySetDefaults(ID, { t2Percent: 60 });
    assert.equal(view.ok, false, 'the defaults save is refused');
    assert.match(view.reason ?? '', /unreadable defaults\.json/u);
    assert.equal(readFileSync(path, 'utf8'), corrupt, 'the original bytes stay');
    assert.equal(copiesOf(path, ALL_SESSIONS_DEFAULTS_FILE).length, 1);
    const refused = rows.find(row => row.kind === 'mount-state-error'
      && row['fact'] === 'policy-save-refused');
    assert.ok(refused !== undefined, 'the defaults refusal is journalled');
  } finally {
    await mount.close();
  }
});

runSuite('packages/adapters/opencode/test/policy-save-refusal.test.ts');

