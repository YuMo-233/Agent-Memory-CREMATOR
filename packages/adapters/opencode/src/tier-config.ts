/**
 * The opencode tiered-ladder configuration (ADR-0095; design §1, §2).
 *
 * The host key is `crematorTieredCompaction`. Absent, `null`, `false` or
 * `{enabled: false}` resolve to `null`, so every existing mount keeps today's
 * single-tier behaviour byte for byte. `true` is the shipped ladder
 * (`DEFAULT_TIERED_COMPACTION`). An object is merged field by field with the
 * same refusals and refusal names as the dsh resolver (`src/plugin.ts`), so an
 * operator reads one vocabulary on both adapters. ADR-0112: T2 is the total
 * after a tier-1 pass and T3 the total after a tier-2 fold, so the two ratios
 * are independent measures and either may sit above the other.
 *
 * The deterministic tier-record ids live here too: they are configuration in
 * the sense that they are fixed vocabulary every module (cut, ladder, replay)
 * agrees on, and keeping them in one leaf module avoids a cycle between
 * `tier-state.ts` and the config reader.
 */
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import type { OpencodeMessage } from './host.js';

/**
 * What a host/mount option may carry for `crematorTieredCompaction`. The two
 * retired schedule settings (ADR-0099 decision 6) are gone from the shared
 * config type and the shipped defaults; a stored config that still names them
 * loads and the resolver accepts and ignores them.
 */
export type OpencodeTieredCompactionInput =
  | Partial<TieredCompactionConfig>
  | boolean
  | null
  | undefined;

/** Every synthetic tier message id starts here, so replay can recognise one. */
export const TIER_SYNTHETIC_ID_PREFIX = 'racoons-tier:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Resolve the host value once, before any seam is bound or a mount is shared.
 * A malformed object throws by name, exactly as the dsh resolver does; the
 * caller turns that into its own mount refusal instead of a silent default.
 */
export function resolveOpencodeTieredCompaction(value: unknown): TieredCompactionConfig | null {
  if (value === undefined || value === null || value === false) return null;
  if (value === true) return DEFAULT_TIERED_COMPACTION;
  if (!isRecord(value)) {
    throw new Error('cremator: tieredCompaction must be a boolean or an object');
  }
  const enabled = value['enabled'] ?? true;
  if (typeof enabled !== 'boolean') {
    throw new Error('cremator: tieredCompaction.enabled must be a boolean');
  }
  if (!enabled) return null;
  const pruneThresholdTokens =
    value['pruneThresholdTokens'] ?? DEFAULT_TIERED_COMPACTION.pruneThresholdTokens;
  if (!isCount(pruneThresholdTokens) || pruneThresholdTokens < 1) {
    throw new Error(
      'cremator: tieredCompaction.pruneThresholdTokens must be a positive safe integer');
  }
  const t2PostPassRatio =
    value['t2PostPassRatio'] ?? DEFAULT_TIERED_COMPACTION.t2PostPassRatio;
  // ADR-0111: every percent seam floors at 10 whole percent.
  if (typeof t2PostPassRatio !== 'number' || !Number.isFinite(t2PostPassRatio)
    || t2PostPassRatio < 0.1 || t2PostPassRatio >= 1) {
    throw new Error(
      'cremator: tieredCompaction.t2PostPassRatio must be a number in [0.1, 1)');
  }
  const tierLineRatio = value['tierLineRatio'] ?? DEFAULT_TIERED_COMPACTION.tierLineRatio;
  if (typeof tierLineRatio !== 'number' || !Number.isFinite(tierLineRatio)
    || tierLineRatio < 0.1 || tierLineRatio >= 1) {
    throw new Error('cremator: tieredCompaction.tierLineRatio must be a number in [0.1, 1)');
  }
  // ADR-0112: the two shares measure different things (T2 a post-T1 total, T3 a
  // post-T2 total), so no order is imposed between them.
  // ADR-0099 decision 6 / ADR-0100: the retired schedule's `t2MinT1Count` and
  // `t3MinT2Count` are accepted and ignored. A stored config that still names
  // them loads; this resolver never reads or refuses them. The shared config
  // type and the shipped defaults no longer declare them, so the returned
  // object is built from the default and the fields this resolver reads.
  const keepReasoningTurns =
    value['keepReasoningTurns'] ?? DEFAULT_TIERED_COMPACTION.keepReasoningTurns;
  if (!isCount(keepReasoningTurns) || keepReasoningTurns < 1) {
    throw new Error(
      'cremator: tieredCompaction.keepReasoningTurns must be a positive safe integer');
  }
  // The shared dsh config vocabulary includes `carryCheckpoints`; opencode
  // messages carry no dsh surface source kinds, so the flag is accepted and
  // checked here but has no fold effect in this adapter.
  const carryCheckpoints =
    value['carryCheckpoints'] ?? DEFAULT_TIERED_COMPACTION.carryCheckpoints;
  if (typeof carryCheckpoints !== 'boolean') {
    throw new Error('cremator: tieredCompaction.carryCheckpoints must be a boolean');
  }
  return Object.freeze({
    ...DEFAULT_TIERED_COMPACTION,
    enabled: true,
    pruneThresholdTokens,
    t2PostPassRatio,
    tierLineRatio,
    keepReasoningTurns,
    carryCheckpoints,
  });
}

/** `racoons-tier:t2:<endAnchorSha256>` — the deterministic T2 fold message id. */

/**
 * One model's entry in the host JSON's `crematorModelSettings` record
 * (ISSUE-1375, ADR-0140). The same two size forms as the dsh record: the
 * share is a whole percent, the count a positive safe integer, and the share
 * wins when both stand.
 */
export interface OpencodeModelSettingsEntry {
  readonly enabled?: boolean;
  readonly t1Percent?: number;
  readonly t1Tokens?: number;
}

/** The host JSON's per-model record, after its fields were checked. */
export interface OpencodeModelSettings {
  readonly differentiateModels: boolean;
  readonly subagentsInheritParent: boolean;
  readonly models: Readonly<Record<string, OpencodeModelSettingsEntry>>;
}

/**
 * Resolve `crematorModelSettings` once, before any seam is bound (ISSUE-1375).
 * The five field names are the dsh record's: `differentiateModels`,
 * `subagentsInheritParent`, `models`, and per entry `enabled`, `t1Percent` or
 * `t1Tokens`; keys are `provider/model`. A wrong name, type or band is refused
 * by name at the mount, never clamped: a configured number nobody chose must
 * not run. Absent or null is no record at all, so every existing mount reads
 * the chain it read before.
 */
export function resolveOpencodeModelSettings(value: unknown): OpencodeModelSettings | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new Error('cremator: crematorModelSettings must be an object');
  }
  for (const key of Object.keys(value)) {
    if (key === 'differentiateModels' || key === 'subagentsInheritParent'
      || key === 'models') continue;
    throw new Error(`cremator: crematorModelSettings.${key} is not a setting`);
  }
  const differentiateModels = value['differentiateModels'] ?? false;
  if (typeof differentiateModels !== 'boolean') {
    throw new Error('cremator: crematorModelSettings.differentiateModels must be a boolean');
  }
  const subagentsInheritParent = value['subagentsInheritParent'] ?? false;
  if (typeof subagentsInheritParent !== 'boolean') {
    throw new Error('cremator: crematorModelSettings.subagentsInheritParent must be a boolean');
  }
  const modelsRaw = value['models'] ?? {};
  if (!isRecord(modelsRaw)) {
    throw new Error('cremator: crematorModelSettings.models must be an object');
  }
  const models: Record<string, OpencodeModelSettingsEntry> = {};
  for (const key of Object.keys(modelsRaw)) {
    const slash = key.indexOf('/');
    if (slash <= 0 || slash === key.length - 1 || key.indexOf('/', slash + 1) !== -1) {
      throw new Error(`cremator: crematorModelSettings.models.${key} is not a provider/model key`);
    }
    const raw = modelsRaw[key];
    if (!isRecord(raw)) {
      throw new Error(`cremator: crematorModelSettings.models.${key} must be an object`);
    }
    const entry: { enabled?: boolean; t1Percent?: number; t1Tokens?: number } = {};
    for (const field of Object.keys(raw)) {
      if (field === 'enabled' || field === 't1Percent' || field === 't1Tokens') continue;
      throw new Error(`cremator: crematorModelSettings.models.${key}.${field} is not a setting`);
    }
    if (raw['enabled'] !== undefined) {
      if (typeof raw['enabled'] !== 'boolean') {
        throw new Error(`cremator: crematorModelSettings.models.${key}.enabled must be a boolean`);
      }
      entry.enabled = raw['enabled'];
    }
    if (raw['t1Percent'] !== undefined) {
      const percent = raw['t1Percent'];
      // ADR-0111: the same whole-percent band every percent seam accepts.
      if (typeof percent !== 'number' || !Number.isSafeInteger(percent)
        || percent < 10 || percent > 99) {
        throw new Error(`cremator: crematorModelSettings.models.${key}.t1Percent must be`
          + ' a whole percent in [10, 99]');
      }
      entry.t1Percent = percent;
    }
    if (raw['t1Tokens'] !== undefined) {
      const count = raw['t1Tokens'];
      if (!isCount(count) || count < 1) {
        throw new Error(`cremator: crematorModelSettings.models.${key}.t1Tokens must be`
          + ' a positive safe integer');
      }
      entry.t1Tokens = count;
    }
    models[key] = Object.freeze(entry);
  }
  return Object.freeze({ differentiateModels, subagentsInheritParent,
    models: Object.freeze(models) });
}
export function tierFoldMessageId(endHash: string): string {
  return `${TIER_SYNTHETIC_ID_PREFIX}t2:${endHash}`;
}

/** `racoons-tier:summary:<part>:<endAnchorSha256>` — the deterministic T3 id. */
export function tierSummaryMessageId(part: number, endHash: string): string {
  return `${TIER_SYNTHETIC_ID_PREFIX}summary:${String(part)}:${endHash}`;
}

/** True when this message is one this adapter spliced, not a host raw message. */
export function isTierSyntheticMessage(message: OpencodeMessage): boolean {
  return typeof message.id === 'string' && message.id.startsWith(TIER_SYNTHETIC_ID_PREFIX);
}
