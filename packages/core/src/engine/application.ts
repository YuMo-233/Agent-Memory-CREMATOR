import type { ValidatedApplication } from '../guard/types.js';
import type { PreparedIntent } from '../ledger/types.js';
import type { ApplicationPort, EngineOptions, EngineResult } from './types.js';
import {
  applicationMeasurements, receiptMatches, recordApplied, recordCandidate, recordPrepared,
} from './journal.js';
import type { EnginePreparedEvent } from './journal.js';
import type { TranscriptTelemetry } from './telemetry.js';

type ApplicationOutcome = Pick<EngineResult, 'status' | 'intentId' | 'receipt' | 'committed' | 'reason'>;

interface CommitRead {
  readonly committed: boolean;
  readonly claim: boolean | null;
}

async function readCommit(
  port: ApplicationPort, intent: PreparedIntent, prepared: EnginePreparedEvent,
): Promise<CommitRead> {
  const commit = port.commit;
  if (commit === undefined) return { committed: true, claim: true };
  let landed: boolean;
  try {
    landed = commit.call(port);
  } catch {
    return { committed: false, claim: null };
  }
  if (landed) return { committed: true, claim: true };
  try {
    const lookup = await port.lookupReceipt(intent.intentId);
    if (lookup.status === 'applied') {
      return receiptMatches(prepared, lookup.receipt)
        ? { committed: false, claim: true }
        : { committed: false, claim: null };
    }
    if (lookup.status === 'not-applied') {
      return { committed: false, claim: false };
    }
    return { committed: false, claim: null };
  } catch {
    return { committed: false, claim: null };
  }
}

export async function applyApplication(
  options: EngineOptions, telemetry: TranscriptTelemetry, application: ValidatedApplication,
): Promise<ApplicationOutcome> {
  await recordCandidate(options.ledger, application);
  const intent = await options.ledger.prepare(structuredClone(application));
  if (intent.sessionId !== application.sessionId || intent.eventId !== application.eventId
    || intent.baseRevision !== application.baseRevision
    || intent.applicationSha256 !== application.applicationSha256) {
    throw new Error('Prepared intent does not match the validated application');
  }
  const prepared = await recordPrepared(options.ledger, intent, application);
  let outcome: Awaited<ReturnType<EngineOptions['port']['apply']>>;
  try {
    outcome = await options.port.apply(structuredClone({ intent, application }));
  } catch {
    outcome = { status: 'unknown' };
  }
  let status: ApplicationOutcome['status'] = 'recovery-pending';
  let receipt: ApplicationOutcome['receipt'] = null;
  let committed = false;
  let reason: ApplicationOutcome['reason'];
  if (outcome.status === 'applied' && receiptMatches(prepared, outcome.receipt)) {
    const read = await readCommit(options.port, intent, prepared);
    committed = read.committed;
    if (read.claim === true) {
      receipt = structuredClone(outcome.receipt);
      try {
        await recordApplied(options.ledger, receipt);
        status = 'applied';
      } catch {  }
    } else if (read.claim === false) {
      try {
        await options.ledger.append({
          kind: 'abandoned', sessionId: intent.sessionId, intentId: intent.intentId,
          eventKey: `engine-abandoned:${intent.intentId}`, atMs: options.clock.nowMs(),
          reason: 'staged rewrite never reached the host array',
        });
        status = 'unchanged';
      } catch {  }
    }
  } else if (outcome.status === 'not-applied') {
    const refusal = options.port.refusal?.() ?? null;
    try {
      await options.ledger.append({
        kind: 'abandoned', sessionId: intent.sessionId, intentId: intent.intentId,
        eventKey: `engine-abandoned:${intent.intentId}`, atMs: options.clock.nowMs(),
        reason: outcome.reason,
        ...(refusal === null ? {} : { code: refusal.code, detail: refusal.detail }),
      });
      status = 'unchanged';
      reason = outcome.reason;
    } catch {  }
  }
  const measurements = applicationMeasurements(application);
  telemetry.emit({
    kind: 'application', sessionId: intent.sessionId, atMs: options.clock.nowMs(),
    intentId: intent.intentId,
    outcome: status === 'applied' ? 'applied' : status === 'unchanged' ? 'not-applied' : 'unknown',
    removedBytes: status === 'applied' ? measurements.removedBytes : 0,
    generatedBytes: status === 'applied' ? measurements.generatedBytes : 0,
    recallIds: status === 'applied' ? measurements.recallIds : [],
    sealedEpisodeIds: status === 'applied' ? application.sealedEpisodeIds : [],
  });
  return { status, intentId: intent.intentId, receipt, committed,
    ...(reason === undefined ? {} : { reason }),
    ...(status === 'applied' ? { removedBytes: measurements.removedBytes } : {}) };
}
