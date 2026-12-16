import { canonicalBytesWithByteArrays, sha256Sync } from '@cremator/core';
import type { EngineResult, PrunePassApplication } from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';

export function pruneEventId(sessionId: string, round: number,
  application: PrunePassApplication): string {
  const digest = sha256Sync(canonicalBytesWithByteArrays({
    round, removals: application.removals, kept: application.kept,
    refused: application.refused, rejected: application.rejected,
  }));
  return `dsh:${sessionId}:prune:${String(round)}:${digest}`;
}

export interface PruneApplyEngine {
  process(input: {
    readonly kind: 'prune';
    readonly eventId: string;
    readonly round: number;
    readonly verdicts: PrunePassApplication;
    readonly window: number | null;
  }): Promise<EngineResult>;
}

export interface PruneApplyOptions {
  readonly sessionId: string;
  readonly engine: PruneApplyEngine;
  readonly application: PrunePassApplication | null;
  readonly round: number;
  readonly windowTokens: number | null;
  readonly enforcement?: string;
  readonly revertHistory?: boolean | undefined;
  readonly refusal?: () => { readonly code: string; readonly detail: string } | null;
  readonly journal: MountJournal;
}

export async function applyPrunePass(options: PruneApplyOptions): Promise<EngineResult | null> {
  const { sessionId, application, round, windowTokens, journal } = options;
  if (application === null) {
    journal('prune-apply-skipped', { sessionId, round, reason: 'no-application' });
    return null;
  }
  for (const row of application.wholeKeeps ?? []) {
    journal('prune-verdict-kept', { sessionId, round, unitId: row.unitId, action: row.action });
  }
  if (application.removals.length === 0) {
    journal('prune-apply-skipped', { sessionId, round, reason: 'no-removals' });
    return null;
  }
  const eventId = pruneEventId(sessionId, round, application);
  let result: EngineResult;
  try {
    result = await options.engine.process({ kind: 'prune', eventId, round,
      verdicts: application, window: windowTokens });
  } catch (error) {
    journal('prune-apply-error', { sessionId, eventId, round,
      message: error instanceof Error ? error.message : String(error) });
    return null;
  }
  const refusal = result.status === 'unchanged' && result.reason === 'unsupported'
    ? options.refusal?.() ?? null : null;
  journal('prune-apply', { sessionId, eventId, round, window: windowTokens,
    removals: application.removals.length, status: result.status,
    intentId: result.intentId,
    ...(refusal === null
      ? result.reason === undefined ? {} : { reason: result.reason }
      : { reason: refusal.code, detail: refusal.detail }),
    ...(result.removedBytes === undefined ? {} : { removedBytes: result.removedBytes }),
    ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
    ...(options.revertHistory === undefined ? {} : { revertHistory: options.revertHistory }),
    issues: result.validation?.ok === false ? result.validation.issues : [] });
  for (const row of result.validation?.ok === true ? result.validation.unapplied ?? [] : []) {
    journal(row.keepsWhole ? 'prune-verdict-kept' : 'prune-verdict-ignored',
      { sessionId, round, unitId: row.unitId, action: row.action,
        ...(row.keepsWhole ? {} : { reason: 'no-removal' }) });
  }
  return result;
}
