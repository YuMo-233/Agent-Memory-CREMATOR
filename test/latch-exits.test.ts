import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { MountJournal } from '../src/journal-kinds.js';
import type { RacoonsSessionEntry } from '../src/plugin.js';
import { resolveSessionStorage } from '../src/plugin.js';
import { forkClearWithholdsIdentity } from '../src/preinstall-record.js';
import type { ForkClearRemainder } from '../src/preinstall-record.js';
import { PRUNE_ROUND_FILE, readPendingAppends, readPendingAppendsOrNull
  } from '../src/prune-round-store.js';
import { lowerRetainedPrefixArm, retainedPrefixArmApplies } from '../src/tiered-compaction.js';

type ArmFacts = Pick<RacoonsSessionEntry,
  't3RetainedPrefixAboveHostPoint' | 't3ArmWindowTokens' | 'windowTokens'>;

function armFacts(over: Partial<ArmFacts>): ArmFacts {
  return { t3RetainedPrefixAboveHostPoint: true, t3ArmWindowTokens: 500_000,
    windowTokens: 500_000, ...over };
}

function remainder(over: Partial<ForkClearRemainder>): ForkClearRemainder {
  return { forgets: 0, appends: 0, keptUnits: 0, typedPruneRequest: false,
    round: 0, tableAskFired: false, ...over };
}

test('ISSUE-1401: a window change lowers the tier-3 arm the old window armed', () => {
  const facts = armFacts({ windowTokens: 200_000 });
  assert.equal(retainedPrefixArmApplies(facts), false,
    'an arm the old window armed does not stand the hijack down');
  assert.equal(retainedPrefixArmApplies(armFacts({})), true,
    'an unchanged window keeps the arm');
  assert.equal(retainedPrefixArmApplies(armFacts({ t3ArmWindowTokens: null })), true,
    'an arm with no window stamp still stands');
  assert.equal(retainedPrefixArmApplies(armFacts({ t3RetainedPrefixAboveHostPoint: false })),
    false, 'a lowered arm never applies');
});

test('ISSUE-1401: a model switch and a shrinking rebuild lower the arm outright', () => {
  const facts = armFacts({});
  lowerRetainedPrefixArm(facts);
  assert.equal(facts.t3RetainedPrefixAboveHostPoint, false, 'the flag is lowered');
  assert.equal(facts.t3ArmWindowTokens, null, 'and the stamp with it');
});

test('ISSUE-1401: a header-only fork remainder does not withhold the install identity', () => {
  assert.equal(forkClearWithholdsIdentity(remainder({ round: 1 })), false,
    'the parent round alone does not withhold the identity');
  assert.equal(forkClearWithholdsIdentity(remainder({ tableAskFired: true })), false,
    'the first-ask flag alone does not withhold the identity');
  for (const content of [remainder({ forgets: 1 }), remainder({ appends: 2 }),
    remainder({ keptUnits: 3 }), remainder({ typedPruneRequest: true })]) {
    assert.equal(forkClearWithholdsIdentity(content), true,
      'a parent content fact still withholds the identity');
  }
  assert.equal(forkClearWithholdsIdentity(remainder({})), false,
    'an empty remainder withholds nothing');
});

test('ISSUE-1401: a corrupt append document releases the replay latch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-latch-exits-'));
  try {
    const target = resolveSessionStorage(join(dir, 'root'), 'session-corrupt');
    mkdirSync(dirname(target.databasePath), { recursive: true });
    writeFileSync(join(dirname(target.databasePath), PRUNE_ROUND_FILE),
      JSON.stringify({ appends: [{ recordId: 7 }] }), 'utf8');
    const journaled: string[] = [];
    const journal: MountJournal = (kind) => { journaled.push(kind); };
    assert.equal(readPendingAppendsOrNull(target, journal, 'session-corrupt'), null,
      'a record that cannot decode is not "nothing owed"');
    assert.deepEqual(journaled, ['pending-append-corrupt'],
      'and the read names the record');
    assert.deepEqual(readPendingAppends(target, journal, 'session-corrupt'), [],
      'the fail-open form still reads an empty list, which is why the latch needs the null');
    const empty = resolveSessionStorage(join(dir, 'root'), 'session-clean');
    mkdirSync(dirname(empty.databasePath), { recursive: true });
    assert.deepEqual(readPendingAppendsOrNull(empty, journal, 'session-clean'), [],
      'an absent document is an empty list, not a failed read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
runSuite('test/latch-exits.test.ts');

