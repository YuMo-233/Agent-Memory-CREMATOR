import { LedgerError } from '@cremator/core';
import type {
  Ledger, LedgerEntry, LedgerEvent, PreparableApplication, PreparedIntent, RecallId,
  RecallRecord, SessionId,
} from '@cremator/core';

export interface RefusingLedgerOptions {
  readonly code: string;
  readonly path: string | null;
  readonly message: string;
}

export class RefusingLedger implements Ledger {
  readonly code: string;
  readonly path: string | null;
  readonly message: string;

  constructor(options: RefusingLedgerOptions) {
    this.code = options.code;
    this.path = options.path;
    this.message = options.message;
  }

  private refusal(operation: string): LedgerError {
    return new LedgerError('storage', `racoons: the trash backup is unavailable (${this.code})`
      + `${this.path === null ? '' : ` at ${this.path}`}; refusing ${operation}: ${this.message}`);
  }

  async prepare(_application: PreparableApplication): Promise<PreparedIntent> {
    throw this.refusal('prepare');
  }

  async append(_event: LedgerEvent): Promise<LedgerEntry> {
    throw this.refusal('append');
  }

  async *events(_sessionId: SessionId): AsyncIterable<LedgerEntry> {
    throw this.refusal('events');
  }

  async recall(_id: RecallId): Promise<RecallRecord> {
    throw this.refusal('recall');
  }

  async close(): Promise<void> {
    throw this.refusal('close');
  }
}

export function createRefusingLedger(options: RefusingLedgerOptions): RefusingLedger {
  return new RefusingLedger(options);
}
