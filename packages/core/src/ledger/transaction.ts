import { LedgerError } from "./types.js";

export interface TransactionConnection {
  exec(sql: string): void;
  readonly isTransaction?: boolean;
}

function transactionOpen(db: TransactionConnection): boolean | undefined {
  const state: unknown = db.isTransaction;
  return typeof state === "boolean" ? state : undefined;
}

export function runTransaction<T>(db: TransactionConnection, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackError) {
      if (error instanceof Error && error.cause === undefined) error.cause = rollbackError;
      if (transactionOpen(db) !== false) {
        try { db.exec("ROLLBACK"); } catch {  }
      }
      if (transactionOpen(db) !== false) {
        throw new LedgerError("storage",
          "The trash backup transaction could not be rolled back; reopen the backup",
          { cause: error });
      }
    }
    throw error;
  }
}
