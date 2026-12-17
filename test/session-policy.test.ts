import assert from 'node:assert/strict';
import {
  mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger, effectiveTierLineOf } from '@cremator/core';
import {
  SESSION_POLICY_FILE, SessionPolicyStore, effectiveSessionPolicy, isEmptySessionPolicy,
  mergeSessionPolicy, repairSessionPolicyForWindow, sessionPolicyPath, triggerOverridesOf,
  validateSessionPolicy,
} from '../src/session-policy.js';

const TIERED = {
  pruneThresholdTokens: 100_000,
  tieredCompaction: { ...DEFAULT_TIERED_COMPACTION, t2PostPassRatio: 0.45, tierLineRatio: 0.7 },
} as const;
const SINGLE = { pruneThresholdTokens: null, tieredCompaction: null } as const;

function makeRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'cremator-policy-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function setMtime(path: string, ms: number): void {
  utimesSync(path, new Date(ms), new Date(ms));
}

test('the policy path reuses the session guard and refuses traversal', (t) => {
  const root = makeRoot(t);
  for (const sessionId of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'a\u0000b']) {
    assert.throws(() => sessionPolicyPath(root, sessionId),
      /not a safe directory name/u, JSON.stringify(sessionId));
  }
  assert.equal(sessionPolicyPath(root, 'session-1'),
    join(root, 'sessions', 'session-1', SESSION_POLICY_FILE));
});

test('a written policy reads back exactly and leaves no temp file', (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  const policy = {
    enabled: false,
    t1TriggerRatio: 0.3,
    pruneThresholdTokens: 60_000,
    t2PostPassRatio: 0.4,
    tierLineRatio: 0.6,
  };
  store.write(root, 'session-1', policy);
  assert.deepEqual(store.read(root, 'session-1'), policy);

  const path = sessionPolicyPath(root, 'session-1');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), policy);
  assert.deepEqual(readdirSync(dirname(path)), [SESSION_POLICY_FILE],
    'the temp file was renamed away');
});

test('a missing, unparsable or partly invalid file fails soft', (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  assert.deepEqual(store.read(root, 'missing'), {});

  store.write(root, 'broken', {});
  const path = sessionPolicyPath(root, 'broken');
  const base = Math.floor(Date.now() / 1000) * 1000;
  writeFileSync(path, '{ not json', 'utf8');
  setMtime(path, base + 1000);
  assert.deepEqual(store.read(root, 'broken'), {});

  writeFileSync(path, JSON.stringify({
    enabled: false, t1TriggerRatio: 2, pruneThresholdTokens: 1.5,
    t2PostPassRatio: 0.5, tierLineRatio: 'wide', extra: true,
    t2MinT1Count: 9, t3MinT2Count: 9,
  }), 'utf8');
  setMtime(path, base + 2000);
  assert.deepEqual(store.read(root, 'broken'), {
    enabled: false,
    t2PostPassRatio: 0.5,
  }, 'valid fields survive one hand-edited bad value and the retired names');
});

test('the reader re-parses only when the file mtime changes', (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  store.write(root, 'cache', { enabled: false });

  const path = sessionPolicyPath(root, 'cache');
  const first = Math.floor(Date.now() / 1000) * 1000;
  setMtime(path, first);
  assert.deepEqual(store.read(root, 'cache'), { enabled: false });
  assert.equal(statSync(path).mtimeMs, first);

  writeFileSync(path, JSON.stringify({ enabled: true }), 'utf8');
  setMtime(path, first);
  assert.deepEqual(store.read(root, 'cache'), { enabled: false },
    'an unchanged mtime is served from the cache');

  setMtime(path, first + 1000);
  assert.deepEqual(store.read(root, 'cache'), { enabled: true },
    'a changed mtime is re-parsed');
});

test('clear removes the file and tolerates a second clear', (t) => {
  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  store.write(root, 'reset', { enabled: false });
  store.clear(root, 'reset');
  assert.deepEqual(store.read(root, 'reset'), {});
  assert.throws(() => statSync(sessionPolicyPath(root, 'reset')), /ENOENT/u);
  store.clear(root, 'reset');
});

test('effective numbers follow policy > config > defaults', () => {
  assert.deepEqual(effectiveSessionPolicy({}, 400_000, TIERED), {
    enabled: true,
    t1TriggerRatio: 0.25,
    t1Tokens: 100_000,
    t2PostPassRatio: 0.45,
    t2Tokens: 180_001,
    tierLineRatio: 0.7,
    t3Tokens: 280_000,
    t3MaxPercent: 99,
    stopAutoTriggerNearCompaction: true,
  });

  assert.deepEqual(effectiveSessionPolicy({}, null, TIERED), {
    enabled: true,
    t1TriggerRatio: null,
    t1Tokens: null,
    t2PostPassRatio: 0.45,
    t2Tokens: null,
    tierLineRatio: 0.7,
    t3Tokens: null,
    t3MaxPercent: null,
    stopAutoTriggerNearCompaction: true,
  }, 'no window means no token counts');

  const shipped = {
    pruneThresholdTokens: 100_000,
    tieredCompaction: DEFAULT_TIERED_COMPACTION,
  } as const;
  assert.equal(
    effectiveSessionPolicy({ t2PostPassRatio: 0.45 }, 400_000, shipped).t2PostPassRatio, 0.45,
    'the stale T2 share keeps its own number');
  assert.equal(
    effectiveSessionPolicy({ t2PostPassRatio: 0.45, tierLineRatio: 0.33 }, 400_000, shipped)
      .t2PostPassRatio, 0.45,
    'an inverted pair is shown at the configured T2 share');
  assert.equal(
    effectiveSessionPolicy({ t2PostPassRatio: 0.45, tierLineRatio: 0.33 }, 400_000, shipped)
      .t2Tokens, 180_001,
    'T2 is floor(0.45 × 400,000) + 1, not the T3 line');

  const ratio = effectiveSessionPolicy({ t1TriggerRatio: 0.3 }, 400_000, TIERED);
  assert.equal(ratio.t1TriggerRatio, 0.3);
  assert.equal(ratio.t1Tokens, 120_000);

  const bar = effectiveSessionPolicy({ pruneThresholdTokens: 60_000 }, 400_000, TIERED);
  assert.equal(bar.t1TriggerRatio, 0.15);
  assert.equal(bar.t1Tokens, 60_000);

  const both = effectiveSessionPolicy(
    { t1TriggerRatio: 0.3, pruneThresholdTokens: 90_000 }, 200_000, TIERED);
  assert.equal(both.t1TriggerRatio, 0.3);
  assert.equal(both.t1Tokens, 60_000, 'a ratio wins while the window is known');
  assert.equal(triggerOverridesOf(
    { t1TriggerRatio: 0.3, pruneThresholdTokens: 90_000 }, 200_000).t1Tokens, 60_000);

  const single = effectiveSessionPolicy({}, 100_000, SINGLE);
  assert.equal(single.t1TriggerRatio, 0.5, 'the single-tier window-only path arms at half');
  assert.equal(single.t1Tokens, 50_000);

  const noWindowRatio = effectiveSessionPolicy({ t1TriggerRatio: 0.3 }, null, TIERED);
  assert.equal(noWindowRatio.t1TriggerRatio, 0.3);
  assert.equal(noWindowRatio.t1Tokens, null);

  const tiers = effectiveSessionPolicy({ t2PostPassRatio: 0.3, tierLineRatio: 0.5 },
    400_000, TIERED);
  assert.equal(tiers.t2Tokens, 120_001, 'T2 is floor(0.3 × 400,000) + 1');
  assert.equal(tiers.t3Tokens, 200_000, 'T3 is ceil(0.5 × 400,000)');
  assert.equal(tiers.t2PostPassRatio, 0.3);
  assert.equal(tiers.tierLineRatio, 0.5);

  const disabled = effectiveSessionPolicy({ enabled: false }, 400_000, TIERED);
  assert.equal(disabled.enabled, false);
});

test('ISSUE-998: the effective T2/T3 readouts are the latch lines for a stored share', () => {
  const policy = { t2PostPassRatio: 0.58, tierLineRatio: 0.28 };
  const effective = effectiveSessionPolicy(policy, 200_000, TIERED);
  const latch = new PruneWindowTrigger(200_000, 100_000,
    { ...DEFAULT_TIERED_COMPACTION, ...policy });
  assert.equal(effective.t2Tokens, latch.t2SoftLine,
    'the menu and the boundary name the same T2 line');
  assert.equal(effective.t3Tokens, effectiveTierLineOf(200_000, 0.28),
    'the menu and the tier line name the same token');
  assert.equal(latch.t3SoftLine, 56_001, 'the escalation line is one over the tier line');
  assert.equal(effective.t2Tokens, 116_001, '58% of 200,000 is exactly 116,000, so over is 116,001');
  assert.equal(effective.t3Tokens, 56_000, '28% of 200,000 is exactly 56,000');

  const stored = effectiveSessionPolicy(
    { t2PostPassRatio: 0.675, tierLineRatio: 0.67232 }, 200_000, TIERED);
  assert.equal(stored.t2Tokens, 135_001, '0.675 of 200,000 is 135,000, so over is 135,001');
  assert.equal(stored.t3Tokens, 134_464, '0.67232 of 200,000 is exactly 134,464');
});

test('the tier-1 bar stands on a small window; the line does not clamp it (ADR-0112)', () => {
  const small = effectiveSessionPolicy({}, 128_000, TIERED);
  assert.equal(small.t1Tokens, 100_000, 'the configured 100,000 bar stands');
  assert.equal(small.t1TriggerRatio, 0.78125);

  const highPolicy = effectiveSessionPolicy({ t1TriggerRatio: 0.9 }, 128_000, TIERED);
  assert.equal(highPolicy.t1Tokens, 115_200, 'ADR-0112: a policy ratio above the line stands');
  assert.equal(highPolicy.t1TriggerRatio, 0.9);

  const highBar = effectiveSessionPolicy({ pruneThresholdTokens: 150_000 }, 128_000, TIERED);
  assert.equal(highBar.t1Tokens, 150_000, 'ADR-0112: a policy bar above the line stands');
  assert.equal(highBar.t1TriggerRatio, 1.171875);

  const large = effectiveSessionPolicy({}, 400_000, TIERED);
  assert.equal(large.t1Tokens, 100_000, 'a large window keeps the configured 100,000 bar');
  assert.equal(large.t1TriggerRatio, 0.25);

  const single = effectiveSessionPolicy({}, 100_000, SINGLE);
  assert.equal(single.t1Tokens, 50_000, 'single-tier mode has no tier line to clamp to');
  assert.equal(single.t3MaxPercent, null, 'single-tier mode has no tier slider');

  const hosted = effectiveSessionPolicy({ tierLineRatio: 0.9 }, 200_000, TIERED);
  assert.equal(hosted.tierLineRatio, 0.9);
  assert.equal(hosted.t3Tokens, 180_000);
  assert.equal(hosted.t3MaxPercent, 99);
  const wide = effectiveSessionPolicy({ tierLineRatio: 0.9 }, 400_000, TIERED);
  assert.equal(wide.tierLineRatio, 0.9);
  assert.equal(wide.t3Tokens, 360_000);
  assert.equal(wide.t3MaxPercent, 99);
});

test('only fields the file names become latch overrides', () => {
  assert.deepEqual(triggerOverridesOf({}, 400_000), {
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: true,
  });
  assert.equal(triggerOverridesOf({ t1TriggerRatio: 0.25 }, 400_000).t1Tokens, 100_000);
  assert.equal(triggerOverridesOf({ pruneThresholdTokens: 12_345 }, null).t1Tokens, 12_345);
  assert.equal(triggerOverridesOf({ t1TriggerRatio: 0.25 }, null).t1Tokens, null);
  assert.equal(triggerOverridesOf(
    { t1TriggerRatio: 0.25, pruneThresholdTokens: 12_345 }, null).t1Tokens, 12_345);
  assert.deepEqual(triggerOverridesOf({ enabled: false }, 400_000), {
    enabled: false, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: null,
    stopAutoTriggerNearCompaction: true,
  });
  assert.deepEqual(triggerOverridesOf({ t2PostPassRatio: 0.3, tierLineRatio: 0.5 }, 400_000), {
    enabled: true, t1Tokens: null, t2PostPassRatio: 0.3, tierLineRatio: 0.5,
    stopAutoTriggerNearCompaction: true,
  });
});

test('validation names every bad field and merging keeps absent fields', () => {
  assert.deepEqual(validateSessionPolicy({
    enabled: false, t1TriggerRatio: 0.2, pruneThresholdTokens: 5000,
    t2PostPassRatio: 0.4, tierLineRatio: 0.8,
  }), {
    enabled: false, t1TriggerRatio: 0.2, pruneThresholdTokens: 5000,
    t2PostPassRatio: 0.4, tierLineRatio: 0.8,
  });
  assert.deepEqual(validateSessionPolicy({
    t2MinT1Count: 3, t3MinT2Count: 1, tierLineRatio: 0.8,
  }), { tierLineRatio: 0.8 });
  assert.throws(() => validateSessionPolicy({ t2MinT1Counts: 3 }),
    /unknown policy field: t2MinT1Counts/u);
  for (const bad of [
    null, [], 'policy', { unknown: true },
    { enabled: 'yes' }, { t1TriggerRatio: 0 }, { t1TriggerRatio: 1 },
    { t2PostPassRatio: -0.1 }, { t3LineRatio: 0.5 }, { tierLineRatio: 1.2 },
    { pruneThresholdTokens: 0 }, { pruneThresholdTokens: 1.5 },
  ]) {
    assert.throws(() => validateSessionPolicy(bad), /policy|enabled|Ratio|Threshold/u,
      JSON.stringify(bad));
  }
  assert.deepEqual(mergeSessionPolicy({ enabled: false }, { t1TriggerRatio: 0.3 }), {
    enabled: false, t1TriggerRatio: 0.3,
  });
  assert.equal(isEmptySessionPolicy({}), true);
  assert.equal(isEmptySessionPolicy({ enabled: true }), false);
});

test('applying a policy changes the bar but never the latch counters', () => {
  const trigger = new PruneWindowTrigger(100_000, 10_000, DEFAULT_TIERED_COMPACTION);
  assert.equal(trigger.observe(11_000), true);
  const before = trigger.snapshot();
  assert.equal(before.t1Count, 1);

  trigger.applySessionPolicy({
    enabled: true, t1Tokens: 20_000, t2PostPassRatio: 0.3, tierLineRatio: 0.5,
  });
  assert.equal(trigger.threshold, 20_000);
  assert.equal(trigger.autoEnabled, true);
  assert.deepEqual(trigger.snapshot(), before, 'counters, baseline and flags are untouched');

  trigger.applySessionPolicy({
    enabled: false, t1Tokens: 20_000, t2PostPassRatio: null, tierLineRatio: null,
  });
  assert.equal(trigger.autoEnabled, false);
  assert.deepEqual(trigger.observeTier(90_000),
    { fired: false, tier: null, reason: 'stood-down' });
  assert.deepEqual(trigger.snapshot(), before, 'a skipped observation records nothing');

  trigger.applySessionPolicy(null);
  assert.equal(trigger.threshold, 10_000);
  assert.equal(trigger.autoEnabled, true);
});

test('policy ratios move the 45% queue line and the ADR-0097 tier-1 bar', () => {
  const under = new PruneWindowTrigger(100_000, 10_000, DEFAULT_TIERED_COMPACTION);
  under.applySessionPolicy({
    enabled: true, t1Tokens: 10_000, t2PostPassRatio: 0.2, tierLineRatio: 0.9,
  });
  assert.equal(under.t2SoftLine, 20_001);
  assert.equal(under.observeTier(10_000).tier, 't1');
  under.noteT1Completed();
  assert.deepEqual(under.observeTier(20_000),
    { fired: false, tier: null, reason: 'baseline' });
  assert.equal(under.tierState.t1Failed45, false, '20,000 is at the line, not over it');
  assert.equal(under.tierTwoQueued, false, 'a reading at the line queues nothing');

  const over = new PruneWindowTrigger(100_000, 10_000, DEFAULT_TIERED_COMPACTION);
  over.applySessionPolicy({
    enabled: true, t1Tokens: 10_000, t2PostPassRatio: 0.2, tierLineRatio: 0.9,
    stopAutoTriggerNearCompaction: false,
  });
  assert.equal(over.t2SoftLine, 20_001);
  assert.equal(over.observeTier(10_000).tier, 't1');
  over.noteT1Completed();
  assert.deepEqual(over.observeTier(20_001),
    { fired: false, tier: null, reason: 'baseline' });
  assert.equal(over.tierState.t1Failed45, true, '20,001 is over the 20% line');
  assert.equal(over.tierTwoQueued, true, 'the miss waits for the host-compaction hijack');

  over.observeTier(5_000);
  assert.deepEqual(over.observeTier(15_000),
    { fired: true, tier: 't1', reason: 't1' });
  assert.equal(over.tierTwoQueued, true, 'a fire leaves the queue alone');
  assert.deepEqual(over.observeTier(90_000),
    { fired: false, tier: null, reason: 'stood-down' });
  assert.equal(over.tierTwoQueued, true, 'the 70% line leaves the queue alone');

});

test('ADR-0129: a reading at the 50% tier line arms no queue; a pass result over the line does', () => {
  const small = new PruneWindowTrigger(128_000, 100_000, DEFAULT_TIERED_COMPACTION);
  small.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: 0.5,
  });
  assert.deepEqual(small.observeTier(63_999),
    { fired: false, tier: null, reason: 'below-bar' });
  assert.deepEqual(small.observeTier(64_000),
    { fired: false, tier: null, reason: 'below-bar' });
  assert.equal(small.tierTwoQueued, false, 'the at-line reading arms no queue');

  const armed = new PruneWindowTrigger(128_000, 100_000, DEFAULT_TIERED_COMPACTION);
  armed.applySessionPolicy({
    enabled: true, t1Tokens: 40_000, t2PostPassRatio: null, tierLineRatio: 0.5,
  });
  assert.deepEqual(armed.observeTier(70_000),
    { fired: true, tier: 't1', reason: 't1' });
  armed.noteT1Completed();
  assert.deepEqual(armed.observeTier(70_000),
    { fired: false, tier: null, reason: 'baseline' });
  assert.equal(armed.tierTwoQueued, true, 'the pass result over the line arms the fold');
});

test('ADR-0129: a reading at the 70% tier line under the bar arms no queue', () => {
  const defaultLine = new PruneWindowTrigger(128_000, 100_000, DEFAULT_TIERED_COMPACTION);
  defaultLine.applySessionPolicy({
    enabled: true, t1Tokens: null, t2PostPassRatio: null, tierLineRatio: 0.7,
  });
  assert.deepEqual(defaultLine.observeTier(64_000),
    { fired: false, tier: null, reason: 'below-bar' });
  assert.deepEqual(defaultLine.observeTier(89_600),
    { fired: false, tier: null, reason: 'below-bar' });
  assert.equal(defaultLine.tierTwoQueued, false, 'the at-line reading arms no queue');
});

test('a window change recomputes a ratio bar without wiping counters', () => {
  const trigger = new PruneWindowTrigger(400_000, null, DEFAULT_TIERED_COMPACTION);
  trigger.applySessionPolicy(triggerOverridesOf({ t1TriggerRatio: 0.25 }, 400_000));
  assert.equal(trigger.threshold, 100_000);
  const before = trigger.snapshot();

  trigger.setWindowTokens(200_000);
  trigger.applySessionPolicy(triggerOverridesOf({ t1TriggerRatio: 0.25 }, 200_000));
  assert.equal(trigger.threshold, 50_000);
  assert.deepEqual(trigger.snapshot(), before);
});

test('ADR-0111 / ISSUE-1379: stored policy ratios floor at 10 percent, and a stale one resets alone', (t) => {
  assert.deepEqual(validateSessionPolicy({ t2PostPassRatio: 0.4, tierLineRatio: 0.4 }),
    { t2PostPassRatio: 0.4, tierLineRatio: 0.4 });
  assert.deepEqual(validateSessionPolicy({ t2PostPassRatio: 0.1, tierLineRatio: 0.1 }),
    { t2PostPassRatio: 0.1, tierLineRatio: 0.1 });
  for (const field of ['t1TriggerRatio', 't2PostPassRatio', 'tierLineRatio']) {
    assert.throws(() => validateSessionPolicy({ [field]: 0.05 }), /\[0\.1, 1\)/u, field);
  }

  const root = makeRoot(t);
  const store = new SessionPolicyStore();
  store.write(root, 'stale', {
    enabled: true, t1TriggerRatio: 0.2, t2PostPassRatio: 0.4, tierLineRatio: 0.4,
  });
  const path = sessionPolicyPath(root, 'stale');
  writeFileSync(path, JSON.stringify({
    enabled: true, t1TriggerRatio: 0.05, t2PostPassRatio: 0.05, tierLineRatio: 0.05,
  }), 'utf8');
  const stale = new SessionPolicyStore().readDetailed(root, 'stale');
  assert.deepEqual(stale.policy, { enabled: true });
  assert.deepEqual(stale.resets.map(reset => reset.field).sort(),
    ['t1TriggerRatio', 't2PostPassRatio', 'tierLineRatio']);
  assert.match(stale.resets[0]?.message ?? '', /below 10%/u);
});

test('ISSUE-1379 / S-4: a window change resets only the values that no longer fit', () => {
  const kept = repairSessionPolicyForWindow({
    t1TriggerRatio: 0.35, t2PostPassRatio: 0.4, tierLineRatio: 0.6,
    stopAutoTriggerNearCompaction: false, pruneThresholdTokens: 300_000,
  }, 200_000);
  assert.deepEqual(kept.policy, {
    t1TriggerRatio: 0.35, t2PostPassRatio: 0.4, tierLineRatio: 0.6,
    stopAutoTriggerNearCompaction: false,
  }, 'only the bar above the child window reset');
  assert.deepEqual(kept.resets.map(reset => reset.field), ['pruneThresholdTokens']);
  assert.match(kept.resets[0]?.message ?? '', /above the context window 200000/u);

  const small = repairSessionPolicyForWindow({ pruneThresholdTokens: 5_000,
    t2PostPassRatio: 0.5 }, 400_000);
  assert.deepEqual(small.policy, { t2PostPassRatio: 0.5 },
    'a bar below 10% resets alone; the valid T2 share stays');
  assert.match(small.resets[0]?.message ?? '', /below 10%/u);

  const fits = repairSessionPolicyForWindow({ pruneThresholdTokens: 100_000 },
    400_000);
  assert.deepEqual(fits, { policy: { pruneThresholdTokens: 100_000 }, resets: [] },
    'a valid bar is never reset');
});


test('ISSUE-1399: a session bar above the window is refused at the boundary too', () => {
  const refused: Array<{ source: string; message: string }> = [];
  const overrides = triggerOverridesOf({ pruneThresholdTokens: 300_000 }, 200_000,
    { t1TriggerRatio: 0.25 }, null,
    (message, source) => { refused.push({ source, message }); });
  assert.deepEqual(refused, [{ source: 'session',
    message: "the session's T1 bar 300000 is above its context window 200000" }]);
  assert.equal(overrides.t1Tokens, 50_000, 'the default ratio answers instead');

  assert.equal(triggerOverridesOf({ pruneThresholdTokens: 300_000 }, 200_000).t1Tokens, null,
    'without a default ratio no bar is invented');
  assert.equal(triggerOverridesOf({ pruneThresholdTokens: 150_000 }, 200_000).t1Tokens, 150_000,
    'a bar inside the window still applies');
});

runSuite('test/session-policy.test.ts');
