import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuite, test } from './support/cases.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(resolve(ROOT, path), 'utf8');
}

function bodyAfter(text: string, opener: string): string {
  const at = text.indexOf(opener);
  assert.notEqual(at, -1, `the source still declares ${opener}`);
  const open = text.indexOf('{', at + opener.length);
  assert.notEqual(open, -1, `${opener} has a body`);
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  assert.fail(`${opener} body is closed`);
}

test('ISSUE-1405: deferBaseline names its one change and never calls restore', () => {
  const latch = source('packages/core/src/prune/window-trigger.ts');
  const body = bodyAfter(latch, 'deferBaseline(): void');
  assert.doesNotMatch(body, /\.restore\s*\(/,
    "a live deferral must not call the mount's restore");
  assert.match(body, /this\.baselinePending = true;/, 'the next reading is the baseline');
  assert.match(body, /this\.baselineReason = null;/, 'a deferral claims no pass reason');
  assert.match(body, /this\.t1FiresPending = 0;/, 'the deferral ends a pending fire');
  assert.doesNotMatch(latch, /this\.restore\s*\(/,
    'the latch never rehydrates itself');
});

test('ISSUE-1405: both dsh live writers defer and the mount keeps its restore', () => {
  const plugin = source('src/plugin.ts');
  const latch = source('src/mount-latch.ts');
  for (const [text, opener] of [
    [plugin, 'function markBaselinePendingAfterDrop(entry: RacoonsSessionEntry): void {'],
    [latch, 'export function forceBaselineForFirstHostReading(entry: RacoonsSessionEntry): boolean {'],
  ] as const) {
    const body = bodyAfter(text, opener);
    assert.match(body, /deferBaseline\(\)/, `${opener} defers through the live seam`);
    assert.doesNotMatch(body, /\.restore\s*\(/,
      `${opener} is not a mount rehydration`);
  }
  assert.equal((plugin.match(/\.restore\(/gu) ?? []).length, 2,
    'only the two mount rehydrations call restore');
  assert.match(plugin, /entry\.pruneTrigger\.restore\(persistedTrigger\);/,
    'the restart seed restores the stored latch');
  assert.match(plugin, /entry\.pruneTrigger\.restore\(keptForkTrigger\);/,
    'the adopted fork latch restores the stored latch');
});

test('ISSUE-1405: the opencode re-base stays a pass result, and its mount keeps its restore', () => {
  const ladder = source('packages/adapters/opencode/src/tier-ladder.ts');
  assert.match(ladder, /if \(rebased\) pruneTrigger\.notePassCompleted\(\);/,
    'the first-host re-base names its pass result');
  assert.doesNotMatch(ladder, /deferBaseline\s*\(/,
    'the re-base is a pass result, not a drop deferral');
  assert.doesNotMatch(ladder, /\.restore\s*\(/,
    'the re-base is not a mount rehydration');
  const opencode = source('packages/adapters/opencode/src/plugin.ts');
  assert.equal((opencode.match(/\.restore\(/gu) ?? []).length, 1,
    'only the mount open restores in the opencode adapter');
  assert.match(opencode, /pruneTrigger\.restore\(restoredTiers\.trigger\);/,
    'the open restores the stored latch');
});

runSuite(import.meta.url);

