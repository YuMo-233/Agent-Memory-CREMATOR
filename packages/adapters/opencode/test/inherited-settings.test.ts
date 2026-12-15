import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import type { OpencodeMessage } from '../src/host.js';
import { createOpencodeMount } from '../src/plugin.js';
import { sessionPolicyPath } from '../src/session-policy-store.js';
import { resolveStorage, sessionStorage } from '../src/storage.js';
import { minimalConversation } from './fixtures.js';

const PARENT = 'ses_issue_1439_parent';
const CHILD = 'ses_issue_1439_child';

function mountAt(root: string, subagentsInheritParent: boolean,
  sessionGet: (input: { readonly sessionID: string }) => Promise<unknown>
    = async ({ sessionID }) => sessionID === CHILD ? { parentID: PARENT } : {}) {
  return createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: () => {},
    tieredCompaction: true,
    contextWindowTokens: 200_000,
    modelSettings: { differentiateModels: true, subagentsInheritParent, models: {} },
    sessionGet,
    askGenerate: async () => ({ text: '' }),
  });
}

function policyPathOf(root: string, sessionId: string): string | null {
  const storage = resolveStorage(undefined, root);
  return sessionPolicyPath(sessionStorage(storage, sessionId));
}

test('ISSUE-1439: an inheriting fork reads the parent record and refuses its own save',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1439-parent-'));
    const mount = mountAt(root, true);
    try {
      await mount.transform(PARENT, structuredClone(minimalConversation()) as OpencodeMessage[]);
      await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
      assert.equal(mount.policySet(PARENT, { t2Percent: 50 }).ok, true,
        'the parent writes its own record');
      const refused = mount.policySet(CHILD, { t2Percent: 60 });
      assert.equal(refused.ok, false, 'the child save is refused while the parent is in force');
      assert.match(refused.reason ?? '', /inherits the parent session's settings/,
        'the refusal names the state, not a failed write');
      const view = mount.policyGet(CHILD);
      assert.equal(view.settingsSource, 'parent', 'the view names the parent as the source');
      assert.equal(view.effectivePercent?.t2, 50, 'the parent value is the one in force');
      const childPath = policyPathOf(root, CHILD);
      assert.notEqual(childPath, null, 'the child has a policy path');
      assert.equal(existsSync(childPath as string), false,
        'no child policy file is written');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1439: a non-inheriting fork writes and reads back its own record', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1439-own-'));
  const mount = mountAt(root, false);
  try {
    await mount.transform(PARENT, structuredClone(minimalConversation()) as OpencodeMessage[]);
    await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
    assert.equal(mount.policySet(PARENT, { t2Percent: 50 }).ok, true,
      'the parent writes its own record');
    const written = mount.policySet(CHILD, { t2Percent: 60 });
    assert.equal(written.ok, true, 'the child writes its own record');
    const view = mount.policyGet(CHILD);
    assert.equal(view.settingsSource, 'session', 'the view names the child as the source');
    assert.equal(view.effectivePercent?.t2, 60, 'the child value is the one in force');
    assert.equal(view.stored?.t2, 120_001, 'the stored child percent is read back');
  } finally {
    await mount.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-1453: a parent lookup that recovers re-points the child at its parent',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1453-recover-'));
    let childAsks = 0;
    const mount = mountAt(root, true, async ({ sessionID }) => {
      if (sessionID !== CHILD) return {};
      childAsks += 1;
      if (childAsks === 1) throw new Error('session.get offline once');
      return { parentID: PARENT };
    });
    try {
      await mount.transform(PARENT, structuredClone(minimalConversation()) as OpencodeMessage[]);
      await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
      assert.equal(mount.policySet(PARENT, { t2Percent: 50 }).ok, true,
        'the parent writes its own record');
      const unknown = mount.policySet(CHILD, { t2Percent: 60 });
      assert.equal(unknown.ok, false, 'the child cannot save while its parent is unknown');
      assert.match(unknown.reason ?? '', /has not named this session's parent/,
        'the refusal names the unknown parent, not a confirmed no-parent');
      assert.equal(mount.policyGet(CHILD).settingsSource, 'session',
        'the view still answers the session while the parent is unknown');
      const childPath = policyPathOf(root, CHILD);
      assert.notEqual(childPath, null, 'the child has a policy path');
      assert.equal(existsSync(childPath as string), false,
        'no child policy file is written while the parent is unknown');
      await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
      assert.equal(childAsks, 2, 'the next open asked the host again and it named the parent');
      const view = mount.policyGet(CHILD);
      assert.equal(view.settingsSource, 'parent', 'the recovered parent is the source in force');
      assert.equal(view.effectivePercent?.t2, 50, 'the parent value is the one in force');
      const refused = mount.policySet(CHILD, { t2Percent: 60 });
      assert.equal(refused.ok, false, 'the child save is refused with the parent in force');
      assert.match(refused.reason ?? '', /inherits the parent session's settings/,
        'the refusal names the inherited settings');
      assert.equal(existsSync(childPath as string), false,
        'still no child policy file is written');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1453: a parent lookup that keeps failing keeps the child read-only',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1453-failing-'));
    let childAsks = 0;
    const mount = mountAt(root, true, async ({ sessionID }) => {
      if (sessionID !== CHILD) return {};
      childAsks += 1;
      throw new Error('session.get offline');
    });
    try {
      await mount.transform(PARENT, structuredClone(minimalConversation()) as OpencodeMessage[]);
      await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
      const refused = mount.policySet(CHILD, { t2Percent: 60 });
      assert.equal(refused.ok, false, 'a percent save is refused while the parent is unknown');
      assert.match(refused.reason ?? '', /has not named this session's parent/,
        'the refusal names the unknown parent');
      await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
      const refusedClear = mount.policySet(CHILD, { clear: true });
      assert.equal(refusedClear.ok, false, 'a clear is refused while the parent is unknown');
      assert.match(refusedClear.reason ?? '', /has not named this session's parent/,
        'the clear refusal names the unknown parent too');
      assert.ok(childAsks >= 2, 'the child was asked at least twice');
      const childPath = policyPathOf(root, CHILD);
      assert.notEqual(childPath, null, 'the child has a policy path');
      assert.equal(existsSync(childPath as string), false, 'no child policy file is written');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ISSUE-1453: a host that confirms no parent lets the child save its own record',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-issue-1453-no-parent-'));
    const mount = mountAt(root, true, async () => ({}));
    try {
      await mount.transform(PARENT, structuredClone(minimalConversation()) as OpencodeMessage[]);
      await mount.transform(CHILD, structuredClone(minimalConversation()) as OpencodeMessage[]);
      const written = mount.policySet(CHILD, { t2Percent: 60 });
      assert.equal(written.ok, true, 'a confirmed no-parent session saves its own record');
      const view = mount.policyGet(CHILD);
      assert.equal(view.settingsSource, 'session', 'the view names the child as the source');
    } finally {
      await mount.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

runSuite('packages/adapters/opencode/test/inherited-settings.test.ts');

