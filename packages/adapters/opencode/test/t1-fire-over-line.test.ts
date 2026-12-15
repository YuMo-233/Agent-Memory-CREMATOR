
import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { t1FireTargetOf } from '@cremator/core';
import { nextFireTextOf } from '../src/policy-menu.js';
import { EMPTY_SESSION_POLICY, policyView } from '../src/tier-policy.js';

const MOUNT = Object.freeze({
  enabled: true, pruneThresholdTokens: 40_000, t2PostPassRatio: 0.4, tierLineRatio: 0.5,
});

const BASE = {
  mount: MOUNT,
  policy: EMPTY_SESSION_POLICY,
  windowTokens: 200_000,
  hostPointTokens: null,
  lastFireUsage: 60_000,
  foldArmed: false,
};

test('ISSUE-1431: the menu names line + 1 when the growth point sits on the line', () => {
  assert.equal(t1FireTargetOf(60_000, 40_000, 200_000, 100_000)?.at, 100_001,
    'core moves the point one token over the line');
  const view = policyView(BASE);
  assert.equal(view.nextFireTokens, 100_001,
    'the menu names the reading the trigger will fire at');
  assert.match(nextFireTextOf(view) ?? '', /100,001/);

  assert.equal(policyView({ ...BASE, lastFireUsage: 20_000 }).nextFireTokens, 60_000);
  const coldMount = { ...MOUNT, pruneThresholdTokens: 100_000 };
  assert.equal(policyView({ ...BASE, mount: coldMount, lastFireUsage: null }).nextFireTokens,
    100_001, 'a cold bar exactly on the line waits for line + 1');
});

test('ISSUE-1431: the stop cap still names the last reading strictly under 70%', () => {
  const stopMount = { ...MOUNT, pruneThresholdTokens: 100_000 };
  assert.deepEqual(t1FireTargetOf(40_000, 100_000, 200_000, 100_000),
    { at: 139_999, capped: true }, 'the growth point 140,000 is the stop line; the cap is 139,999');
  const view = policyView({ ...BASE, mount: stopMount, lastFireUsage: 40_000 });
  assert.equal(view.nextFireTokens, 139_999,
    'the menu names 139,999, not the 140,000 stop line');
});

runSuite('packages/adapters/opencode/test/t1-fire-over-line.test.ts');