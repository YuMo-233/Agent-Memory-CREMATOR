import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { runTransaction } from "../src/ledger/transaction.js";
import type { TransactionConnection } from "../src/ledger/transaction.js";
import { LedgerError } from "../src/ledger/types.js";

class FakeConnection implements TransactionConnection {
  #open = false;
  #rollbackFailures: number;
  readonly #rollbackCloses: boolean;
  readonly statements: string[] = [];

  constructor(rollbackFailures: number, rollbackCloses: boolean) {
    this.#rollbackFailures = rollbackFailures;
    this.#rollbackCloses = rollbackCloses;
  }

  get isTransaction(): boolean { return this.#open; }

  exec(sql: string): void {
    this.statements.push(sql);
    if (sql === "BEGIN IMMEDIATE") {
      if (this.#open) throw new Error("cannot start a transaction within a transaction");
      this.#open = true;
      return;
    }
    if (sql === "COMMIT") { this.#open = false; return; }
    if (sql === "ROLLBACK") {
      if (this.#rollbackFailures > 0) {
        this.#rollbackFailures--;
        if (this.#rollbackCloses) this.#open = false;
        throw new Error("injected ROLLBACK failure");
      }
      this.#open = false;
      return;
    }
    throw new Error(`unexpected statement: ${sql}`);
  }
}

const originalFailure = (): never => { throw new Error("original operation failure"); };
const isOriginalWithCause = (error: unknown): boolean =>
  error instanceof Error && error.message === "original operation failure" &&
  error.cause instanceof Error && error.cause.message === "injected ROLLBACK failure";

test("ROLLBACK keeps failing with the transaction open: a clear storage error names the reopen", () => {
  const db = new FakeConnection(Number.MAX_SAFE_INTEGER, false);
  assert.throws(() => runTransaction(db, originalFailure), (error: unknown) =>
    error instanceof LedgerError && error.code === "storage" &&
    /reopen/.test(error.message) &&
    error.cause instanceof Error && error.cause.message === "original operation failure",
  "an unusable connection is refused by name with the original error as cause, never a poisoned BEGIN");
  const legacy = new FakeConnection(Number.MAX_SAFE_INTEGER, false);
  const withoutFlag = { exec: (sql: string): void => legacy.exec(sql) } satisfies TransactionConnection;
  assert.throws(() => runTransaction(withoutFlag, originalFailure), (error: unknown) =>
    error instanceof LedgerError && error.code === "storage" &&
    /reopen/.test(error.message) &&
    error.cause instanceof Error && error.cause.message === "original operation failure",
  "a connection without isTransaction still refuses by name with the original error as cause");
});

runSuite("packages/core/test/transaction.test.ts");

