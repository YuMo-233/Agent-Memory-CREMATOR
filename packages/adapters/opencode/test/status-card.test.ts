
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runSuite, test } from '../../../../test/support/cases.mjs';

const status = createRequire(import.meta.url)('../ui/status.cjs') as {
  passLabel(pass: Record<string, unknown>): string;
};

test('a whole removal still reads as its approximate byte size', () => {
  assert.equal(status.passLabel({ removals: 1, bytes: 1536 }), '1 unit · ~1.5 KB');
});

test('a partial keep names the lines it kept and dropped (ISSUE-1361)', () => {
  const label = status.passLabel({ removals: 1, bytes: 0, keptLines: 40, droppedLines: 2960 });
  assert.equal(label, '1 unit · kept 40 of 3000 lines (2960 dropped)');
  assert.ok(!label.includes('KB'), 'the unit size is never printed for a partial keep');
});

test('one whole removal and one partial removal report each share (ISSUE-1361)', () => {
  const label = status.passLabel({ removals: 2, bytes: 1536, keptLines: 40, droppedLines: 2960 });
  assert.equal(label, '2 units · ~1.5 KB · kept 40 of 3000 lines (2960 dropped)');
});

runSuite('packages/adapters/opencode/test/status-card.test.ts');

