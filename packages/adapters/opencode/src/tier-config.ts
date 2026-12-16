import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import type { OpencodeMessage } from './host.js';

export type OpencodeTieredCompactionInput =
  | Partial<TieredCompactionConfig>
  | boolean
  | null
  | undefined;

export const TIER_SYNTHETIC_ID_PREFIX = 'racoons-tier:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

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


export interface OpencodeModelSettingsEntry {
  readonly enabled?: boolean;
  readonly t1Percent?: number;
  readonly t1Tokens?: number;
}

export interface OpencodeModelSettings {
  readonly differentiateModels: boolean;
  readonly subagentsInheritParent: boolean;
  readonly models: Readonly<Record<string, OpencodeModelSettingsEntry>>;
}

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

export function tierSummaryMessageId(part: number, endHash: string): string {
  return `${TIER_SYNTHETIC_ID_PREFIX}summary:${String(part)}:${endHash}`;
}

export function isTierSyntheticMessage(message: OpencodeMessage): boolean {
  return typeof message.id === 'string' && message.id.startsWith(TIER_SYNTHETIC_ID_PREFIX);
}
