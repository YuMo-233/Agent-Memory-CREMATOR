import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePluginConfig } from '../src/plugin.js';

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
