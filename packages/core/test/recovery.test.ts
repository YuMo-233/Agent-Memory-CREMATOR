import assert from 'node:assert/strict';
import { runSuite, test } from '../../../test/support/cases.mjs';
import { recoverPending } from '../src/engine/recovery.js';
import { RacoonsEngine } from '../src/engine/engine.js';
import type { ApplyReceipt, LedgerEvent } from '../src/ledger/types.js';
import { fixture, TestPort } from './engine-fixtures.js';

const prepared: LedgerEvent = {
  kind: 'prepared', sessionId: 'session-1', eventKey: 'prepared:intent-1', atMs: 10,
  intentId: 'intent-1', applicationSha256: 'a'.repeat(64),
};
const receipt: ApplyReceipt = {
  sessionId: 'session-1', intentId: 'intent-1', baseRevision: 'revision-1',
  resultRevision: 'revision-2', applicationSha256: 'a'.repeat(64), appliedAtMs: 20,
};

interface RecoveryRow {
  readonly name: string;
  readonly lookup?: 'not-applied' | 'unknown';
  readonly receipt?: ApplyReceipt;
  readonly lookupThrows?: boolean;
  readonly failApplied?: boolean;
  readonly expected: {
    readonly status: 'clear' | 'reconciled' | 'blocked';
    readonly intentIds: readonly string[];
    readonly conflicts: readonly {
      readonly intentId: string; readonly host: string; readonly field?: string;
    }[];
  };
  readonly appended: readonly string[];
  readonly entries: number;
  readonly requests: number;
  readonly settled: boolean;
}

const RECONCILED = { status: 'reconciled', intentIds: ['intent-1'], conflicts: [] } as const;
const BLOCKED = { status: 'blocked', intentIds: ['intent-1'], conflicts: [] } as const;

const RECOVERY_ROWS: readonly RecoveryRow[] = [
  { name: 'a confirmed non-application appends abandonment once', lookup: 'not-applied',
    expected: RECONCILED, appended: ['abandoned'], entries: 2, requests: 0, settled: true },
  { name: 'a host receipt the ledger lacks is verified and appended once', receipt,
    expected: RECONCILED, appended: ['applied'], entries: 2, requests: 0, settled: true },
  { name: 'a receipt naming other bytes cannot commit the prepared state',
    receipt: { ...receipt, applicationSha256: 'b'.repeat(64) },
    expected: { status: 'blocked', intentIds: ['intent-1'],
      conflicts: [{ intentId: 'intent-1', host: 'applied', field: 'applicationSha256' }] },
    appended: [], entries: 1, requests: 0, settled: false },
  { name: 'a lookup that throws proves nothing and stays blocked', lookupThrows: true,
    expected: BLOCKED, appended: [], entries: 1, requests: 0, settled: false },
  { name: 'a receipt the ledger refuses to record stays blocked',
    receipt, failApplied: true,
    expected: BLOCKED, appended: [], entries: 1, requests: 0, settled: false },
  { name: 'an unknown outcome blocks and appends nothing', lookup: 'unknown',
    expected: BLOCKED, appended: [], entries: 1, requests: 0, settled: false },
];

function arm(f: Awaited<ReturnType<typeof fixture>>, row: RecoveryRow): void {
  if (row.lookup !== undefined) f.port.lookup = row.lookup;
  if (row.receipt !== undefined) f.port.receipts.set('intent-1', row.receipt);
  if (row.lookupThrows === true) {
    f.port.lookupReceipt = async () => { throw new Error('Host unavailable'); };
  }
  if (row.failApplied === true) f.ledger.failApplied = true;
}

const MISMATCH_ROWS: readonly { readonly name: string; readonly receipt: ApplyReceipt;
  readonly field: string }[] = [
  { name: 'another intent id', receipt: { ...receipt, intentId: 'intent-2' }, field: 'intentId' },
  { name: 'another session', receipt: { ...receipt, sessionId: 'session-2' }, field: 'sessionId' },
  { name: 'another byte hash', receipt: { ...receipt, applicationSha256: 'b'.repeat(64) },
    field: 'applicationSha256' },
  { name: 'an empty base revision', receipt: { ...receipt, baseRevision: '' }, field: 'baseRevision' },
  { name: 'an empty result revision', receipt: { ...receipt, resultRevision: '' },
    field: 'resultRevision' },
  { name: 'a result revision equal to the base', receipt: { ...receipt, resultRevision: 'revision-1' },
    field: 'resultRevision' },
  { name: 'a negative timestamp', receipt: { ...receipt, appliedAtMs: -1 }, field: 'appliedAtMs' },
  { name: 'a fractional timestamp', receipt: { ...receipt, appliedAtMs: 20.5 }, field: 'appliedAtMs' },
];

test('a mismatching host receipt journals a conflict naming the field (ISSUE-913)', async () => {
  for (const row of MISMATCH_ROWS) {
    const f = await fixture();
    await f.ledger.append(prepared);
    f.port.receipts.set('intent-1', row.receipt);

    const outcome = await recoverPending(f.ledger, f.port, 'session-1');
    assert.deepEqual(outcome, {
      status: 'blocked', intentIds: ['intent-1'],
      conflicts: [{ intentId: 'intent-1', host: 'applied', field: row.field }],
    }, `row: ${row.name} — blocked with the field named`);
    assert.equal(f.ledger.entries.length, 1, `row: ${row.name} — nothing is written`);
  }
});

interface CrashRow {
  readonly name: string;
  readonly crash: 'prepare' | 'receipt';
  readonly applies: number;
}

const CRASH_ROWS: readonly CrashRow[] = [
  { name: 'a prepare that throws leaves the pass skipped, before and after a reopen',
    crash: 'prepare', applies: 0 },
  { name: 'a lost receipt after a real apply stays blocked from a fresh process',
    crash: 'receipt', applies: 1 },
];

test('engine passes — a crash is never converted into an abandonment', async () => {
  for (const row of CRASH_ROWS) {
    const f = await fixture();
    const append = f.ledger.append.bind(f.ledger);
    if (row.crash === 'prepare') {
      f.ledger.append = async event => {
        if (event.eventKey.startsWith('engine-prepared:')) throw new Error('Crash after prepare');
        return append(event);
      };
    } else {
      f.ledger.failApplied = true;
    }

    const engine = await RacoonsEngine.open(f.options);
    await engine.process(f.present);
    assert.equal((await engine.process(f.prune)).status, 'recovery-pending',
      `row: ${row.name} — the pass is skipped while the outcome is unproven`);
    assert.equal(f.port.requests.length, row.applies,
      `row: ${row.name} — only a reached prepare applies, and once`);

    if (row.crash === 'prepare') {
      f.ledger.append = append;
      const reopened = await RacoonsEngine.open(f.options);
      await reopened.process(f.present);
      assert.equal((await reopened.process(f.prune)).status, 'recovery-pending',
        `row: ${row.name} — a reopened engine reaches the same conclusion`);
      assert.equal(f.port.requests.length, 0, `row: ${row.name} — still no host write`);
    } else {
      const intentId = f.port.requests[0]?.intent.intentId;
      assert.ok(intentId !== undefined, `row: ${row.name} — the applied request names its intent`);
      const fresh = new TestPort(f.port.live, f.first);
      fresh.lookup = 'unknown';
      assert.deepEqual(await recoverPending(f.ledger, fresh, 'session-1'),
        { status: 'blocked', intentIds: [intentId], conflicts: [] },
        `row: ${row.name} — a fresh process cannot prove the outcome, so it blocks`);
      assert.equal(fresh.requests.length, 0, `row: ${row.name} — the blocking process applies nothing`);
    }
    assert.equal(f.ledger.entries.filter(({ event }) => event.kind === 'abandoned').length, 0,
      `row: ${row.name} — an unproven outcome is never written off as abandoned`);
  }
});

runSuite("packages/core/test/recovery.test.ts");

