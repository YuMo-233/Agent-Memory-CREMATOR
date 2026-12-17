import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePluginConfig } from '../src/plugin.js';
import { resolveOpencodeTieredCompaction } from '../packages/adapters/opencode/src/tier-config.js';

test('tieredCompaction.carryCheckpoints defaults to true and accepts an explicit boolean', () => {
  assert.equal(resolvePluginConfig({ tieredCompaction: true }).tieredCompaction?.carryCheckpoints,
    true);
  assert.equal(
    resolvePluginConfig({ tieredCompaction: { carryCheckpoints: false } }).tieredCompaction
      ?.carryCheckpoints,
    false,
  );
});

test('tieredCompaction.carryCheckpoints refuses a non-boolean by name', () => {
  assert.throws(
    () => resolvePluginConfig({
      tieredCompaction: { carryCheckpoints: 'yes' as unknown as boolean },
    }),
    /tieredCompaction\.carryCheckpoints must be a boolean/u,
  );
});

test('opencode tiered resolver accepts carryCheckpoints and refuses a non-boolean', () => {
  assert.equal(resolveOpencodeTieredCompaction({ carryCheckpoints: false })?.carryCheckpoints,
    false);
  assert.equal(resolveOpencodeTieredCompaction(true)?.carryCheckpoints, true);
  assert.throws(
    () => resolveOpencodeTieredCompaction({ carryCheckpoints: 1 }),
    /tieredCompaction\.carryCheckpoints must be a boolean/u,
  );
});
