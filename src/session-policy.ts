import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_TIERED_COMPACTION, tierLineFromShare } from '@cremator/core';
import type { TieredCompactionConfig, TriggerPolicyOverrides } from '@cremator/core';
import { resolveSessionStorage } from './storage.js';

export const SESSION_POLICY_FILE = 'policy.json';

export interface SessionPolicy {
  readonly enabled?: boolean;
  readonly t1TriggerRatio?: number;
  readonly pruneThresholdTokens?: number;
  readonly t2PostPassRatio?: number;
  readonly tierLineRatio?: number;
  readonly stopAutoTriggerNearCompaction?: boolean;
}

export const SESSION_POLICY_DEFAULTS = Object.freeze({
  enabled: true,
  t1TriggerRatio: 0.25,
  t2PostPassRatio: DEFAULT_TIERED_COMPACTION.t2PostPassRatio,
  tierLineRatio: DEFAULT_TIERED_COMPACTION.tierLineRatio,
  stopAutoTriggerNearCompaction: true,
});

export interface SessionPolicyConfigView {
  readonly pruneThresholdTokens: number | null;
  readonly tieredCompaction: TieredCompactionConfig | null;
}

export interface SessionDefaults {
  readonly enabled?: boolean;
  readonly t1TriggerRatio?: number;
  readonly t2PostPassRatio?: number;
  readonly tierLineRatio?: number;
  readonly stopAutoTriggerNearCompaction?: boolean;
}

export const SESSION_DEFAULTS_CONFIG_KEY = 'sessionDefaults';

export interface StoredSessionDefaults {
  readonly enabled?: boolean;
  readonly t1Percent?: number;
  readonly t2Percent?: number;
  readonly t3Percent?: number;
  readonly stopAutoTriggerNearCompaction?: boolean;
}

export const EMPTY_SESSION_DEFAULTS: SessionDefaults = Object.freeze({});

export interface ModelSettingsEntry {
  readonly enabled?: boolean;
  readonly t1Percent?: number;
  readonly t1Tokens?: number;
}

export interface ModelSettings {
  readonly differentiateModels: boolean;
  readonly subagentsInheritParent: boolean;
  readonly models: Readonly<Record<string, ModelSettingsEntry>>;
}

export const MODEL_SETTINGS_CONFIG_KEY = 'modelSettings';

export const EMPTY_MODEL_SETTINGS: ModelSettings = Object.freeze({
  differentiateModels: false,
  subagentsInheritParent: false,
  models: Object.freeze({}),
});

export interface EffectiveSessionPolicy {
  readonly enabled: boolean;
  readonly t1TriggerRatio: number | null;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number;
  readonly t2Tokens: number | null;
  readonly tierLineRatio: number;
  readonly t3Tokens: number | null;
  readonly t3MaxPercent: number | null;
  readonly stopAutoTriggerNearCompaction: boolean;
}

export class SessionPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionPolicyError';
  }
}

export class SessionPolicyUnavailable extends Error {
  constructor() {
    super('cremator: no durable storage root is configured for a session policy');
    this.name = 'SessionPolicyUnavailable';
  }
}

export class SessionPolicyFileUnreadable extends SessionPolicyError {
  constructor(message: string) {
    super(message);
    this.name = 'SessionPolicyFileUnreadable';
  }
}

const EMPTY_POLICY: SessionPolicy = Object.freeze({});
const POLICY_KEYS = new Set(['enabled', 't1TriggerRatio', 'pruneThresholdTokens',
  't2PostPassRatio', 'tierLineRatio', 'stopAutoTriggerNearCompaction']);
const RETIRED_POLICY_KEYS = new Set(['t2MinT1Count', 't3MinT2Count']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === 'ENOENT';
}

const RATIO_MIN = 0.1;

function isRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
    && value >= RATIO_MIN && value < 1;
}

function salvageRatio(value: unknown): number | null {
  return isRatio(value) ? value : null;
}

function isBar(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function sessionPolicyPath(root: string, sessionId: string): string {
  const target = resolveSessionStorage(root, sessionId);
  return join(dirname(target.databasePath), SESSION_POLICY_FILE);
}

export function validateSessionPolicy(value: unknown,
  windowTokens: number | null = null): SessionPolicy {
  if (!isRecord(value)) throw new SessionPolicyError('policy must be a JSON object');
  for (const key of Object.keys(value)) {
    if (RETIRED_POLICY_KEYS.has(key)) continue;
    if (!POLICY_KEYS.has(key)) throw new SessionPolicyError(`unknown policy field: ${key}`);
  }
  const policy: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if ('enabled' in value) {
    if (typeof value['enabled'] !== 'boolean') {
      throw new SessionPolicyError('enabled must be a boolean');
    }
    policy.enabled = value['enabled'];
  }
  if ('t1TriggerRatio' in value) {
    if (!isRatio(value['t1TriggerRatio'])) {
      throw new SessionPolicyError('t1TriggerRatio must be a finite number in [0.1, 1)');
    }
    policy.t1TriggerRatio = value['t1TriggerRatio'];
  }
  if ('pruneThresholdTokens' in value) {
    if (!isBar(value['pruneThresholdTokens'])) {
      throw new SessionPolicyError('pruneThresholdTokens must be a positive safe integer');
    }
    if (windowTokens !== null && value['pruneThresholdTokens'] > windowTokens) {
      throw new SessionPolicyError(`the bar ${String(value['pruneThresholdTokens'])} is above `
        + `this session's context window ${String(windowTokens)}; a bar above the window `
        + 'can never fire');
    }
    policy.pruneThresholdTokens = value['pruneThresholdTokens'];
  }
  if ('t2PostPassRatio' in value) {
    if (!isRatio(value['t2PostPassRatio'])) {
      throw new SessionPolicyError('t2PostPassRatio must be a finite number in [0.1, 1)');
    }
    policy.t2PostPassRatio = value['t2PostPassRatio'];
  }
  if ('tierLineRatio' in value) {
    if (!isRatio(value['tierLineRatio'])) {
      throw new SessionPolicyError('tierLineRatio must be a finite number in [0.1, 1)');
    }
    policy.tierLineRatio = value['tierLineRatio'];
  }
  if ('stopAutoTriggerNearCompaction' in value) {
    if (typeof value['stopAutoTriggerNearCompaction'] !== 'boolean') {
      throw new SessionPolicyError('stopAutoTriggerNearCompaction must be a boolean');
    }
    policy.stopAutoTriggerNearCompaction = value['stopAutoTriggerNearCompaction'];
  }
  return Object.freeze(policy);
}

function isLiveReference(value: unknown): value is { get(): unknown } {
  return value !== null && typeof value === 'object'
    && typeof (value as { get?: unknown }).get === 'function';
}

function wholePercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.floor(value) === value
    && value >= 10 && value <= 99 ? value : null;
}

function sliderPercent(ratio: number): number {
  return Math.min(99, Math.max(10, Math.round(ratio * 100)));
}

export function readSessionDefaults(value: unknown,
  onDropped?: (field: string) => void): SessionDefaults {
  let raw: unknown = value;
  if (isLiveReference(raw)) {
    try {
      raw = raw.get();
    } catch {
      return EMPTY_SESSION_DEFAULTS;
    }
  }
  if (raw === undefined || raw === null) return EMPTY_SESSION_DEFAULTS;
  if (!isRecord(raw)) {
    onDropped?.(SESSION_DEFAULTS_CONFIG_KEY);
    return EMPTY_SESSION_DEFAULTS;
  }
  const defaults: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] === 'boolean') defaults.enabled = raw['enabled'];
    else onDropped?.('enabled');
  }
  if (raw['stopAutoTriggerNearCompaction'] !== undefined) {
    if (typeof raw['stopAutoTriggerNearCompaction'] === 'boolean') {
      defaults.stopAutoTriggerNearCompaction = raw['stopAutoTriggerNearCompaction'];
    } else {
      onDropped?.('stopAutoTriggerNearCompaction');
    }
  }
  for (const [stored, ratio] of [['t1Percent', 't1TriggerRatio'],
    ['t2Percent', 't2PostPassRatio'], ['t3Percent', 'tierLineRatio']] as const) {
    const candidate = raw[stored];
    if (candidate === undefined) continue;
    const percent = wholePercent(candidate);
    if (percent === null) onDropped?.(stored);
    else defaults[ratio] = percent / 100;
  }
  return Object.freeze(defaults);
}

function isModelKey(value: string): boolean {
  const slash = value.indexOf('/');
  return slash > 0 && slash < value.length - 1 && value.indexOf('/', slash + 1) === -1;
}

export function readModelSettings(value: unknown,
  onDropped?: (field: string) => void): ModelSettings {
  let raw: unknown = value;
  if (isLiveReference(raw)) {
    try {
      raw = raw.get();
    } catch {
      return EMPTY_MODEL_SETTINGS;
    }
  }
  if (raw === undefined || raw === null) return EMPTY_MODEL_SETTINGS;
  if (!isRecord(raw)) {
    onDropped?.(MODEL_SETTINGS_CONFIG_KEY);
    return EMPTY_MODEL_SETTINGS;
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'differentiateModels' && key !== 'subagentsInheritParent'
      && key !== 'models') onDropped?.(key);
  }
  let differentiateModels = false;
  if (record['differentiateModels'] !== undefined) {
    if (typeof record['differentiateModels'] === 'boolean') {
      differentiateModels = record['differentiateModels'];
    } else onDropped?.('differentiateModels');
  }
  let subagentsInheritParent = false;
  if (record['subagentsInheritParent'] !== undefined) {
    if (typeof record['subagentsInheritParent'] === 'boolean') {
      subagentsInheritParent = record['subagentsInheritParent'];
    } else onDropped?.('subagentsInheritParent');
  }
  const models: Record<string, ModelSettingsEntry> = {};
  const rawModels = record['models'];
  if (rawModels !== undefined) {
    if (!isRecord(rawModels)) {
      onDropped?.('models');
    } else {
      const entries = rawModels as Record<string, unknown>;
      for (const [key, candidate] of Object.entries(entries)) {
        if (!isModelKey(key)) {
          onDropped?.(`models.${key}`);
          continue;
        }
        if (!isRecord(candidate)) {
          onDropped?.(`models.${key}`);
          continue;
        }
        const entry: { enabled?: boolean; t1Percent?: number; t1Tokens?: number } = {};
        for (const field of Object.keys(candidate)) {
          if (field !== 'enabled' && field !== 't1Percent' && field !== 't1Tokens') {
            onDropped?.(`models.${key}.${field}`);
          }
        }
        const enabled = candidate['enabled'];
        if (enabled !== undefined) {
          if (typeof enabled === 'boolean') entry.enabled = enabled;
          else onDropped?.(`models.${key}.enabled`);
        }
        const percent = candidate['t1Percent'];
        if (percent !== undefined) {
          const whole = wholePercent(percent);
          if (whole === null) onDropped?.(`models.${key}.t1Percent`);
          else entry.t1Percent = whole;
        }
        const tokens = candidate['t1Tokens'];
        if (tokens !== undefined) {
          if (isBar(tokens)) entry.t1Tokens = tokens;
          else onDropped?.(`models.${key}.t1Tokens`);
        }
        models[key] = Object.freeze(entry);
      }
    }
  }
  return Object.freeze({ differentiateModels, subagentsInheritParent,
    models: Object.freeze(models) });
}

export function modelEntryOf(modelSettings: ModelSettings,
  modelKey: string | null): ModelSettingsEntry | null {
  if (!modelSettings.differentiateModels || modelKey === null) return null;
  return modelSettings.models[modelKey] ?? null;
}

export interface SettingsSource {
  readonly policy: SessionPolicy;
  readonly modelKey: string | null;
}

export function boundarySettingsOf(input: {
  readonly session: SettingsSource;
  readonly parent: SettingsSource | null;
  readonly windowTokens: number | null;
  readonly defaults: SessionDefaults;
  readonly modelSettings: ModelSettings;
}, onRefused?: (message: string, source: 'session' | 'model') => void): TriggerPolicyOverrides {
  const source = input.parent ?? input.session;
  return triggerOverridesOf(source.policy, input.windowTokens, input.defaults,
    modelEntryOf(input.modelSettings, source.modelKey), onRefused);
}

export type SettingsLayer = 'session' | 'model' | 'defaults' | 'mixed';

const SETTINGS_VALUE_WORDS = Object.freeze({
  enabled: 'the automatic trigger switch',
  t1: 'the T1 size',
  t2: 'the tier 2 share',
  t3: 'the tier 3 line',
  stop: 'the stop near compaction switch',
});

export interface SettingsLayers {
  readonly layer: SettingsLayer;
  readonly session: readonly string[];
  readonly model: readonly string[];
  readonly defaults: readonly string[];
}

export function settingsLayersOf(policy: SessionPolicy,
  modelEntry: ModelSettingsEntry | null, entrySizeRefused = false): SettingsLayers {
  const session: string[] = [];
  const model: string[] = [];
  const defaults: string[] = [];
  const namesT1 = policy.t1TriggerRatio !== undefined
    || policy.pruneThresholdTokens !== undefined;
  const entryNamesT1 = modelEntry !== null
    && (modelEntry.t1Percent !== undefined || modelEntry.t1Tokens !== undefined);
  if (policy.enabled !== undefined) session.push(SETTINGS_VALUE_WORDS.enabled);
  else if (modelEntry?.enabled !== undefined) model.push(SETTINGS_VALUE_WORDS.enabled);
  else defaults.push(SETTINGS_VALUE_WORDS.enabled);
  if (namesT1) session.push(SETTINGS_VALUE_WORDS.t1);
  else if (entryNamesT1 && !entrySizeRefused) model.push(SETTINGS_VALUE_WORDS.t1);
  else defaults.push(SETTINGS_VALUE_WORDS.t1);
  if (policy.t2PostPassRatio !== undefined) session.push(SETTINGS_VALUE_WORDS.t2);
  else defaults.push(SETTINGS_VALUE_WORDS.t2);
  if (policy.tierLineRatio !== undefined) session.push(SETTINGS_VALUE_WORDS.t3);
  else defaults.push(SETTINGS_VALUE_WORDS.t3);
  if (policy.stopAutoTriggerNearCompaction !== undefined) session.push(SETTINGS_VALUE_WORDS.stop);
  else defaults.push(SETTINGS_VALUE_WORDS.stop);
  const supplied = [session, model, defaults].filter(list => list.length > 0).length;
  const layer: SettingsLayer = supplied !== 1
    ? 'mixed' : session.length > 0 ? 'session' : model.length > 0 ? 'model' : 'defaults';
  return { layer, session, model, defaults };
}

export function settingsLayerOf(policy: SessionPolicy,
  modelEntry: ModelSettingsEntry | null): SettingsLayer {
  return settingsLayersOf(policy, modelEntry).layer;
}

export function sessionDefaultsFromEffective(
  effective: EffectiveSessionPolicy): StoredSessionDefaults {
  const defaults: {
    enabled: boolean;
    t1Percent?: number;
    t2Percent: number;
    t3Percent: number;
    stopAutoTriggerNearCompaction: boolean;
  } = {
    enabled: effective.enabled,
    t2Percent: sliderPercent(effective.t2PostPassRatio),
    t3Percent: sliderPercent(effective.tierLineRatio),
    stopAutoTriggerNearCompaction: effective.stopAutoTriggerNearCompaction,
  };
  if (effective.t1TriggerRatio !== null) {
    defaults.t1Percent = sliderPercent(effective.t1TriggerRatio);
  }
  return Object.freeze(defaults);
}

export function storedDefaultsOf(defaults: SessionDefaults): StoredSessionDefaults {
  const stored: {
    enabled?: boolean;
    t1Percent?: number;
    t2Percent?: number;
    t3Percent?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if (defaults.enabled !== undefined) stored.enabled = defaults.enabled;
  if (defaults.t1TriggerRatio !== undefined) stored.t1Percent = sliderPercent(defaults.t1TriggerRatio);
  if (defaults.t2PostPassRatio !== undefined) stored.t2Percent = sliderPercent(defaults.t2PostPassRatio);
  if (defaults.tierLineRatio !== undefined) stored.t3Percent = sliderPercent(defaults.tierLineRatio);
  if (defaults.stopAutoTriggerNearCompaction !== undefined) {
    stored.stopAutoTriggerNearCompaction = defaults.stopAutoTriggerNearCompaction;
  }
  return Object.freeze(stored);
}

export function sessionDefaultsResetWords(field: string): string {
  if (field === SESSION_DEFAULTS_CONFIG_KEY) {
    return 'Reset every all-sessions default: the stored value is not a set of fields.';
  }
  if (field === 'enabled') {
    return 'Reset the automatic switch to the default: the stored value is not true or false.';
  }
  if (field === 'stopAutoTriggerNearCompaction') {
    return 'Reset the near-compaction stop to the default: the stored value is not true or false.';
  }
  const label = field === 't1Percent' ? 'T1' : field === 't2Percent' ? 'T2' : 'T3';
  return `Reset ${label} to the default: the stored value is not a whole percent from 10 to 99.`;
}

export function repairSessionDefaults(value: unknown): {
  readonly stored: StoredSessionDefaults;
  readonly resets: readonly PolicyReset[];
} {
  const dropped: string[] = [];
  const defaults = readSessionDefaults(value, (field) => { dropped.push(field); });
  const resets: PolicyReset[] = [];
  for (const field of dropped) {
    if (resets.some(reset => reset.field === field)) continue;
    resets.push({ field, message: sessionDefaultsResetWords(field) });
  }
  return { stored: storedDefaultsOf(defaults), resets };
}

export function mergeSessionPolicy(base: SessionPolicy,
  patch: SessionPolicy): SessionPolicy {
  const merged: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = { ...base, ...patch };
  if ('pruneThresholdTokens' in patch) delete merged.t1TriggerRatio;
  else if ('t1TriggerRatio' in patch) delete merged.pruneThresholdTokens;
  return Object.freeze(merged);
}

export function isEmptySessionPolicy(policy: SessionPolicy): boolean {
  return Object.keys(policy).length === 0;
}

export interface PolicyReset {
  readonly field: string;
  readonly message: string;
}

const RATIO_LABELS: Readonly<Record<string, string>> = Object.freeze({
  t1TriggerRatio: 'T1',
  t2PostPassRatio: 'T2',
  tierLineRatio: 'T3',
});

function percentWords(value: number): string {
  return `${String(Math.round(value * 1000) / 10)}%`;
}

function ratioReset(field: string, value: unknown): PolicyReset {
  const label = RATIO_LABELS[field] ?? field;
  const message = typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1
    ? `Reset ${label} to the default: ${percentWords(value)} is below 10%.`
    : `Reset ${label} to the default: the stored value is not a whole percent from 10 to 99.`;
  return { field, message };
}

function salvageSessionPolicy(parsed: unknown, resets: PolicyReset[] = []): SessionPolicy {
  if (!isRecord(parsed)) return EMPTY_POLICY;
  const policy: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if (typeof parsed['enabled'] === 'boolean') policy.enabled = parsed['enabled'];
  else if ('enabled' in parsed) {
    resets.push({ field: 'enabled',
      message: 'Reset the automatic switch to the default: the stored value is not true or false.' });
  }
  if (typeof parsed['stopAutoTriggerNearCompaction'] === 'boolean') {
    policy.stopAutoTriggerNearCompaction = parsed['stopAutoTriggerNearCompaction'];
  } else if ('stopAutoTriggerNearCompaction' in parsed) {
    resets.push({ field: 'stopAutoTriggerNearCompaction',
      message: 'Reset the near-compaction stop to the default: the stored value is not true or false.' });
  }
  const t1TriggerRatio = salvageRatio(parsed['t1TriggerRatio']);
  if (t1TriggerRatio !== null) policy.t1TriggerRatio = t1TriggerRatio;
  else if ('t1TriggerRatio' in parsed) resets.push(ratioReset('t1TriggerRatio', parsed['t1TriggerRatio']));
  if (isBar(parsed['pruneThresholdTokens'])) {
    policy.pruneThresholdTokens = parsed['pruneThresholdTokens'];
  } else if ('pruneThresholdTokens' in parsed) {
    resets.push({ field: 'pruneThresholdTokens',
      message: 'Reset the T1 bar to the default: the stored value is not a positive whole number.' });
  }
  const t2PostPassRatio = salvageRatio(parsed['t2PostPassRatio']);
  if (t2PostPassRatio !== null) policy.t2PostPassRatio = t2PostPassRatio;
  else if ('t2PostPassRatio' in parsed) resets.push(ratioReset('t2PostPassRatio', parsed['t2PostPassRatio']));
  const tierLineRatio = salvageRatio(parsed['tierLineRatio']);
  if (tierLineRatio !== null) policy.tierLineRatio = tierLineRatio;
  else if ('tierLineRatio' in parsed) resets.push(ratioReset('tierLineRatio', parsed['tierLineRatio']));
  return Object.freeze(policy);
}

type PolicyFileState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'readable'; readonly policy: SessionPolicy;
      readonly resets: readonly PolicyReset[] }
  | { readonly kind: 'unreadable'; readonly reason: string };

function fileErrorOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readPolicyFileState(path: string): PolicyFileState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return { kind: 'missing' };
    return { kind: 'unreadable', reason: `the file cannot be read (${fileErrorOf(error)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { kind: 'unreadable', reason: `the file is not valid JSON (${fileErrorOf(error)})` };
  }
  const resets: PolicyReset[] = [];
  const policy = salvageSessionPolicy(parsed, resets);
  return { kind: 'readable', policy, resets };
}

function unreadableAsidePath(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  return `${path}.unreadable-${stamp}`;
}

export function repairSessionPolicyForWindow(policy: SessionPolicy,
  windowTokens: number | null): { readonly policy: SessionPolicy;
    readonly resets: readonly PolicyReset[] } {
  const repaired: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = { ...policy };
  const resets: PolicyReset[] = [];
  for (const field of ['t1TriggerRatio', 't2PostPassRatio', 'tierLineRatio'] as const) {
    const value = repaired[field];
    if (value === undefined) continue;
    if (!isRatio(value)) {
      delete repaired[field];
      resets.push(ratioReset(field, value));
    }
  }
  const bar = repaired.pruneThresholdTokens;
  if (bar !== undefined) {
    if (!isBar(bar)) {
      delete repaired.pruneThresholdTokens;
      resets.push({ field: 'pruneThresholdTokens',
        message: 'Reset the T1 bar to the default: the stored value is not a positive whole number.' });
    } else if (windowTokens !== null && bar > windowTokens) {
      delete repaired.pruneThresholdTokens;
      resets.push({ field: 'pruneThresholdTokens',
        message: `Reset the T1 bar to the default: ${String(bar)} tokens is above the context `
          + `window ${String(windowTokens)}.` });
    } else if (windowTokens !== null && bar < windowTokens * RATIO_MIN) {
      delete repaired.pruneThresholdTokens;
      resets.push({ field: 'pruneThresholdTokens',
        message: `Reset the T1 bar to the default: ${String(bar)} tokens is below 10% of the `
          + `context window ${String(windowTokens)}.` });
    }
  }
  return { policy: resets.length === 0 ? policy : Object.freeze(repaired), resets };
}

function keepUnreadableCopy(path: string): string {
  const aside = unreadableAsidePath(path);
  try {
    copyFileSync(path, aside, constants.COPYFILE_EXCL);
    return aside;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
    const unique = `${aside}-${randomUUID().slice(0, 8)}`;
    copyFileSync(path, unique, constants.COPYFILE_EXCL);
    return unique;
  }
}

export class SessionPolicyStore {
  private readonly cache = new Map<string, { readonly mtimeMs: number;
    readonly policy: SessionPolicy; readonly resets: readonly PolicyReset[] }>();

  readDetailed(root: string, sessionId: string): { readonly policy: SessionPolicy;
    readonly resets: readonly PolicyReset[] } {
    const path = sessionPolicyPath(root, sessionId);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.cache.delete(path);
      return { policy: EMPTY_POLICY, resets: [] };
    }
    const cached = this.cache.get(path);
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      return { policy: cached.policy, resets: cached.resets };
    }
    const state = readPolicyFileState(path);
    const policy = state.kind === 'readable' ? state.policy : EMPTY_POLICY;
    const resets = state.kind === 'readable' ? state.resets : [];
    this.cache.set(path, { mtimeMs, policy, resets });
    return { policy, resets };
  }

  read(root: string, sessionId: string): SessionPolicy {
    return this.readDetailed(root, sessionId).policy;
  }

  write(root: string, sessionId: string, policy: SessionPolicy): void {
    const path = sessionPolicyPath(root, sessionId);
    const existing = readPolicyFileState(path);
    if (existing.kind === 'unreadable') {
      let aside: string | null = null;
      let copyFailure: string | null = null;
      try {
        aside = keepUnreadableCopy(path);
      } catch (error) {
        copyFailure = fileErrorOf(error);
      }
      throw new SessionPolicyFileUnreadable(
        `refusing to save over unreadable ${SESSION_POLICY_FILE}: ${existing.reason}; `
        + (aside === null
          ? `the copy could not be written (${copyFailure ?? 'unknown error'})`
          : `a copy was kept at ${aside}`));
    }
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true });
    const temp = join(directory,
      `.${SESSION_POLICY_FILE}.${String(process.pid)}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
      renameSync(temp, path);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch {  }
      throw error;
    }
    this.cache.delete(path);
  }

  clear(root: string, sessionId: string): void {
    const path = sessionPolicyPath(root, sessionId);
    try {
      rmSync(path);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    this.cache.delete(path);
  }
}

function tokensFor(windowTokens: number, ratio: number): number {
  return Math.max(1, Math.round(windowTokens * ratio));
}

export function effectiveSessionPolicy(policy: SessionPolicy, windowTokens: number | null,
  config: SessionPolicyConfigView,
  defaults: SessionDefaults = EMPTY_SESSION_DEFAULTS,
  modelEntry: ModelSettingsEntry | null = null): EffectiveSessionPolicy {
  const enabled = policy.enabled ?? modelEntry?.enabled
    ?? defaults.enabled ?? SESSION_POLICY_DEFAULTS.enabled;
  const t2PostPassRatio = policy.t2PostPassRatio
    ?? defaults.t2PostPassRatio
    ?? config.tieredCompaction?.t2PostPassRatio
    ?? SESSION_POLICY_DEFAULTS.t2PostPassRatio;
  const tierLineRatio = policy.tierLineRatio
    ?? defaults.tierLineRatio
    ?? config.tieredCompaction?.tierLineRatio
    ?? SESSION_POLICY_DEFAULTS.tierLineRatio;

  const configBar = config.pruneThresholdTokens;
  const tierLineTokens = windowTokens === null || config.tieredCompaction === null
    ? null : tierLineFromShare(windowTokens, tierLineRatio, 'at-or-above');
  const effectiveTierLineRatio = tierLineRatio;
  let t1TriggerRatio: number | null;
  let t1Tokens: number | null;
  if (windowTokens === null) {
    t1TriggerRatio = policy.t1TriggerRatio ?? defaults.t1TriggerRatio ?? null;
    t1Tokens = null;
  } else if (policy.t1TriggerRatio !== undefined) {
    t1TriggerRatio = policy.t1TriggerRatio;
    t1Tokens = tokensFor(windowTokens, policy.t1TriggerRatio);
  } else if (policy.pruneThresholdTokens !== undefined) {
    t1Tokens = policy.pruneThresholdTokens;
    t1TriggerRatio = policy.pruneThresholdTokens / windowTokens;
  } else if (defaults.t1TriggerRatio !== undefined) {
    t1TriggerRatio = defaults.t1TriggerRatio;
    t1Tokens = tokensFor(windowTokens, defaults.t1TriggerRatio);
  } else if (configBar !== null) {
    t1Tokens = configBar;
    t1TriggerRatio = configBar / windowTokens;
  } else {
    t1TriggerRatio = 0.5;
    t1Tokens = tokensFor(windowTokens, 0.5);
  }
  const t3MaxPercent = windowTokens === null || config.tieredCompaction === null
    ? null : 99;

  return Object.freeze({
    enabled,
    t1TriggerRatio,
    t1Tokens,
    t2PostPassRatio,
    t2Tokens: windowTokens === null
      ? null : tierLineFromShare(windowTokens, t2PostPassRatio, 'over'),
    tierLineRatio: effectiveTierLineRatio,
    t3Tokens: tierLineTokens,
    t3MaxPercent,
    stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction
      ?? defaults.stopAutoTriggerNearCompaction
      ?? SESSION_POLICY_DEFAULTS.stopAutoTriggerNearCompaction,
  });
}

export function triggerOverridesOf(policy: SessionPolicy,
  windowTokens: number | null,
  defaults: SessionDefaults = EMPTY_SESSION_DEFAULTS,
  modelEntry: ModelSettingsEntry | null = null,
  onRefused?: (message: string, source: 'session' | 'model') => void): TriggerPolicyOverrides {
  let entryTokens: number | null = null;
  if (modelEntry !== null) {
    if (modelEntry.t1Percent !== undefined) {
      entryTokens = windowTokens === null
        ? modelEntry.t1Tokens ?? null
        : tokensFor(windowTokens, modelEntry.t1Percent / 100);
    } else if (modelEntry.t1Tokens !== undefined) {
      entryTokens = modelEntry.t1Tokens;
    }
  }
  let t1Tokens: number | null;
  if (policy.t1TriggerRatio !== undefined) {
    t1Tokens = windowTokens === null
      ? policy.pruneThresholdTokens ?? null
      : tokensFor(windowTokens, policy.t1TriggerRatio);
  } else if (policy.pruneThresholdTokens !== undefined) {
    const bar = policy.pruneThresholdTokens;
    if (windowTokens !== null && bar > windowTokens) {
      onRefused?.(`the session's T1 bar ${String(bar)} is above its context window `
        + String(windowTokens), 'session');
      t1Tokens = defaults.t1TriggerRatio !== undefined
        ? tokensFor(windowTokens, defaults.t1TriggerRatio) : null;
    } else {
      t1Tokens = bar;
    }
  } else if ((modelEntry !== null
    && (modelEntry.t1Percent !== undefined || modelEntry.t1Tokens !== undefined))) {
    if (entryTokens !== null && windowTokens !== null && entryTokens > windowTokens) {
      onRefused?.(`the model's T1 bar ${String(entryTokens)} is above its context window `
        + String(windowTokens), 'model');
      t1Tokens = defaults.t1TriggerRatio !== undefined && windowTokens !== null
        ? tokensFor(windowTokens, defaults.t1TriggerRatio) : null;
    } else {
      t1Tokens = entryTokens;
    }
  } else if (defaults.t1TriggerRatio !== undefined) {
    t1Tokens = windowTokens === null
      ? null
      : tokensFor(windowTokens, defaults.t1TriggerRatio);
  } else {
    t1Tokens = null;
  }
  return {
    enabled: policy.enabled ?? modelEntry?.enabled
      ?? defaults.enabled ?? SESSION_POLICY_DEFAULTS.enabled,
    t1Tokens,
    t2PostPassRatio: policy.t2PostPassRatio ?? defaults.t2PostPassRatio ?? null,
    tierLineRatio: policy.tierLineRatio ?? defaults.tierLineRatio ?? null,
    stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction
      ?? defaults.stopAutoTriggerNearCompaction
      ?? SESSION_POLICY_DEFAULTS.stopAutoTriggerNearCompaction,
  };
}
