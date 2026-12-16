import { floorForModel } from '@cremator/core';
import type { RacoonsConfig } from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';
import { messageOf } from './llm-ask.js';
import { triggerStateOf } from './mount-latch.js';
import { writePruneRound } from './prune-round-store.js';
import { lowerRetainedPrefixArm } from './tiered-compaction.js';
import type {
  DshLlmService, DshMountSession, RacoonsSessionEntry, ResolvedRacoonsConfig,
} from './plugin.js';
import type { JudgeRoute } from './route.js';
import type { ResolvedRacoonsStorage } from './storage.js';

export interface WindowResolutionDeps {
  readonly config: () => ResolvedRacoonsConfig;
  readonly journal: MountJournal;
  readonly llm: DshLlmService | undefined;
  readonly resolveRoute: (host: DshMountSession | null | undefined) => JudgeRoute | null;
  readonly engineConfig: (config: ResolvedRacoonsConfig, floorBytes?: number) => RacoonsConfig;
  readonly sessions: Map<string, RacoonsSessionEntry>;
  readonly targetOf: (sessionId: string) => ResolvedRacoonsStorage | undefined;
  readonly applyBoundaryPolicy: (entry: RacoonsSessionEntry) => void;
  readonly onBoundaryChange?: (entry: RacoonsSessionEntry) => void;
}

export interface WindowResolution {
  readonly modelWindows: Map<string, number>;
  readonly modelDefaultMaxTokens: Map<string, number>;
  storedWindowOf(provider: string, model: string): number | null;
  storedCompletionDefaultOf(provider: string, model: string): number | null;
  refreshModelParameters(entry: RacoonsSessionEntry): void;
  refreshBoundaryWindow(entry: RacoonsSessionEntry, signal?: AbortSignal,
    turn?: number): Promise<void>;
  resolveModelDefault(entry: RacoonsSessionEntry, route: JudgeRoute, window: number,
    signal?: AbortSignal): Promise<{ readonly value: number; readonly key: string | null }>;
  applyResolvedWindow(entry: RacoonsSessionEntry, route: JudgeRoute,
    window: number | null, source: 'config' | 'host-model-info' | 'unresolved',
    defaultMaxTokens?: number, defaultKey?: string | null): void;
  askWindowOnce(entry: RacoonsSessionEntry | null, route: JudgeRoute,
    signal?: AbortSignal, refresh?: boolean): void;
  takeStoredWindow(entry: RacoonsSessionEntry): boolean;
  modelDefaultKeyOf(route: JudgeRoute, window: number): string;
}

export function createWindowResolution(deps: WindowResolutionDeps): WindowResolution {
  const { journal, resolveRoute, engineConfig, sessions, applyBoundaryPolicy } = deps;
  const config = {
    get floorBytes(): number | null { return deps.config().floorBytes; },
    get contextWindowTokens(): number | null { return deps.config().contextWindowTokens; },
  };

  function isAborted(signal: AbortSignal | undefined): boolean {
    return signal !== undefined && signal.aborted;
  }

  const modelWindows = new Map<string, number>();
  const windowAsksInFlight = new Map<string, Promise<void>>();
  const modelDefaultMaxTokens = new Map<string, number>();
  const modelDefaultInFlight = new Map<string, Promise<number>>();
  function refreshModelParameters(entry: RacoonsSessionEntry): void {
    const route = resolveRoute(entry.host);
    const provider = route?.provider ?? null;
    const model = route?.model ?? null;
    if (config.floorBytes !== null && config.floorBytes !== undefined) {
      entry.floorProvider = null;
      entry.floorModel = null;
      return;
    }
    const next = floorForModel(model ?? undefined);
    if (provider === entry.floorProvider && model === entry.floorModel
      && next === entry.floorBytes) return;
    const from = { provider: entry.floorProvider, model: entry.floorModel,
      floorBytes: entry.floorBytes };
    entry.floorProvider = provider;
    entry.floorModel = model;
    entry.floorBytes = next;
  entry.engine.updateConfig(engineConfig(deps.config(), next));
    journal('model-refresh', { sessionId: entry.sessionId, from,
      to: { provider, model, floorBytes: next },
      window: config.contextWindowTokens === null ? 'host-model-info' : 'mount-option',
      seed: 'invalidated-on-model-mismatch' });
  }

  function modelDefaultKeyOf(route: JudgeRoute, window: number): string {
    return `${route.provider}\u0000${route.model}\u0000${String(window)}`;
  }

  async function resolveModelDefault(entry: RacoonsSessionEntry, route: JudgeRoute, window: number,
    signal?: AbortSignal): Promise<{ readonly value: number; readonly key: string | null }> {
    const key = modelDefaultKeyOf(route, window);
    const cached = modelDefaultMaxTokens.get(key);
    if (cached !== undefined) return { value: cached, key };
    const host = deps.llm;
    const resolveInfo = host?.resolveModelInfo;
    if (signal?.aborted === true) return { value: 0, key: null };
    if (typeof resolveInfo !== 'function') {
      modelDefaultMaxTokens.set(key, 0);
      return { value: 0, key };
    }
    const pairKey = `${route.provider}\u0000${route.model}`;
    if (modelDefaultInFlight.get(key) !== undefined || windowAsksInFlight.has(pairKey)) {
      return { value: entry.hostDefaultMaxTokens ?? 0, key: null };
    }
    const request = (async (): Promise<number> => {
      const answer = await resolveInfo.call(host, route.provider, route.model, signal);
      const candidate = answer?.defaultMaxTokens;
      const value = typeof candidate === 'number' && Number.isSafeInteger(candidate)
        && candidate >= 0 ? candidate : 0;
      const answeredWindow = answer?.context?.contextWindow;
      if (typeof answeredWindow === 'number' && Number.isSafeInteger(answeredWindow)
        && answeredWindow > 0) {
        modelWindows.set(pairKey, answeredWindow);
        modelDefaultMaxTokens.set(modelDefaultKeyOf(route, answeredWindow), value);
      }
      return value;
    })();
    modelDefaultInFlight.set(key, request);
    if (signal !== undefined) {
      const drop = (): void => { modelDefaultInFlight.delete(key); };
      const alreadyAborted: boolean = signal.aborted;
      if (alreadyAborted) drop();
      else signal.addEventListener('abort', drop, { once: true });
    }
    const settled: Promise<number> = request.then((value): number => {
      modelDefaultMaxTokens.set(key, value);
      return value;
    }, (error: unknown): number => {
      if (!isAborted(signal)) {
        noteWindowUnresolved(entry, route, 'model-info-failed', messageOf(error));
      }
      return entry.hostDefaultMaxTokens ?? 0;
    }).finally(() => {
      modelDefaultInFlight.delete(key);
    });
    void settled;
    return { value: entry.hostDefaultMaxTokens ?? 0, key: null };
  }

  async function refreshBoundaryWindow(entry: RacoonsSessionEntry,
    signal?: AbortSignal, turn?: number): Promise<void> {
    const route = resolveRoute(entry.host);
    if (route === null || route.provider.length === 0 || route.model.length === 0) return;
    const configured = config.contextWindowTokens;
    if (configured !== null) {
      const sameWindow = entry.windowProvider === route.provider
        && entry.windowModel === route.model && entry.windowTokens === configured;
      const key = modelDefaultKeyOf(route, configured);
      if (sameWindow && entry.hostDefaultKey === key) return;
      if (signal?.aborted === true) return;
      const resolved = await resolveModelDefault(entry, route, configured, signal);
      applyResolvedWindow(entry, route, configured, 'config', resolved.value, resolved.key);
      return;
    }
    const sameRoute = entry.windowProvider === route.provider
      && entry.windowModel === route.model;
    if (signal?.aborted === true) return;
    const key = `${route.provider}\u0000${route.model}`;
    askWindowForTurn(entry, route, key, turn, signal);
    const cached = modelWindows.get(key);
    if (cached === undefined) {
      if (typeof deps.llm?.resolveModelInfo !== 'function') {
        noteWindowUnresolved(entry, route, 'no-model-info-seam',
          'the host exposes no model-info seam');
      }
      applyResolvedWindow(entry, route, null, 'unresolved');
      return;
    }
    if (sameRoute && entry.windowTokens === cached) return;
    const defaultKey = modelDefaultKeyOf(route, cached);
    const cachedDefault = modelDefaultMaxTokens.get(defaultKey);
    journal('window-resolved', { sessionId: entry.sessionId,
      provider: route.provider, model: route.model, window: cached,
      source: 'host-model-info-cache' });
    applyResolvedWindow(entry, route, cached, 'host-model-info',
      cachedDefault ?? 0, cachedDefault === undefined ? null : defaultKey);
    entry.lastWindowAsk = key;
  }

  function storedWindowOf(provider: string, model: string): number | null {
    const known = modelWindows.get(`${provider}\u0000${model}`);
    if (known !== undefined) return known;
    askWindowOnce(null, { provider, model } as JudgeRoute);
    return null;
  }

  function storedCompletionDefaultOf(provider: string, model: string): number | null {
    const window = modelWindows.get(`${provider}\u0000${model}`);
    if (window === undefined) return null;
    return modelDefaultMaxTokens.get(
      modelDefaultKeyOf({ provider, model } as JudgeRoute, window)) ?? null;
  }

  function takeStoredWindow(entry: RacoonsSessionEntry): boolean {
    const route = resolveRoute(entry.host);
    if (route === null || route.provider.length === 0 || route.model.length === 0) return false;
    const configured = config.contextWindowTokens;
    if (configured !== null) {
      if (entry.windowProvider !== route.provider || entry.windowModel !== route.model
        || entry.windowTokens !== configured) return false;
      const key = modelDefaultKeyOf(route, configured);
      if (entry.hostDefaultKey === key) return false;
      const stored = modelDefaultMaxTokens.get(key);
      if (stored === undefined) return false;
      applyResolvedWindow(entry, route, configured, 'config', stored, key);
      return true;
    }
    const stored = modelWindows.get(`${route.provider}\u0000${route.model}`);
    if (stored === undefined) return false;
    if (entry.windowProvider === route.provider && entry.windowModel === route.model
      && entry.windowTokens === stored) return false;
    const storedKey = modelDefaultKeyOf(route, stored);
    const storedDefault = modelDefaultMaxTokens.get(storedKey);
    applyResolvedWindow(entry, route, stored, 'host-model-info',
      storedDefault ?? 0, storedDefault === undefined ? null : storedKey);
    return true;
  }

  function completionDefaultAskOutFor(pairKey: string): boolean {
    const prefix = `${pairKey}\u0000`;
    for (const key of modelDefaultInFlight.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  function askWindowOnce(entry: RacoonsSessionEntry | null, route: JudgeRoute,
    signal?: AbortSignal, refresh = false): void {
    const key = `${route.provider}\u0000${route.model}`;
    if ((!refresh && modelWindows.has(key)) || windowAsksInFlight.has(key)) return;
    if (completionDefaultAskOutFor(key)) return;
    const host = deps.llm;
    const resolveInfo = host?.resolveModelInfo;
    if (typeof resolveInfo !== 'function') {
      if (entry !== null) {
        noteWindowUnresolved(entry, route, 'no-model-info-seam',
          'the host exposes no model-info seam');
      }
      return;
    }
    const ask = resolveInfo as (provider: string, model: string,
      given?: AbortSignal) => Promise<{ readonly context?: { readonly contextWindow?: unknown };
      readonly defaultMaxTokens?: unknown } | undefined>;
    const pending = (async (): Promise<void> => {
      try {
        const answer = await ask.call(host, route.provider, route.model, signal);
        const window = answer?.context?.contextWindow;
        if (typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0) {
          if (entry === null) return;
          if (modelWindows.has(key)) return;
          noteWindowUnresolved(entry, route, 'no-positive-context-window',
            'the host model-info answer had no positive contextWindow');
          applyResolvedWindow(entry, route, null, 'unresolved');
          return;
        }
        const defaultKey = modelDefaultKeyOf(route, window);
        const rawDefault = answer?.defaultMaxTokens;
        const defaultMaxTokens = typeof rawDefault === 'number'
          && Number.isSafeInteger(rawDefault) && rawDefault >= 0 ? rawDefault : 0;
        const previous = modelWindows.get(key);
        modelWindows.set(key, window);
        modelDefaultMaxTokens.set(defaultKey, defaultMaxTokens);
        const configured = config.contextWindowTokens;
        if (configured !== null) {
          modelDefaultMaxTokens.set(modelDefaultKeyOf(route, configured), defaultMaxTokens);
        }
        entry?.windowUnresolved.delete(key);
        if (entry !== null) entry.lastWindowAsk = key;
        const changed = previous !== undefined && previous !== window;
        if (previous === undefined || changed) {
          journal('window-resolved', { sessionId: entry?.sessionId ?? '',
            provider: route.provider, model: route.model, window,
            source: 'host-model-info' });
        }
        if (changed && config.contextWindowTokens === null) {
          for (const live of sessions.values()) {
            if (live.windowProvider !== route.provider || live.windowModel !== route.model
              || live.windowTokens !== previous) continue;
            applyResolvedWindow(live, route, window, 'host-model-info',
              defaultMaxTokens, defaultKey);
            applyBoundaryPolicy(live);
          }
        }
      } catch (error) {
        if (isAborted(signal)) return;
        if (entry === null) return;
        if (modelWindows.has(key)) return;
        noteWindowUnresolved(entry, route, 'model-info-failed', messageOf(error));
        applyResolvedWindow(entry, route, null, 'unresolved');
      } finally {
        windowAsksInFlight.delete(key);
      }
    })();
    windowAsksInFlight.set(key, pending);
    if (signal !== undefined) {
      const drop = (): void => { windowAsksInFlight.delete(key); };
      if (signal.aborted === true) drop();
      else signal.addEventListener('abort', drop, { once: true });
    }
  }

  function askWindowForTurn(entry: RacoonsSessionEntry, route: JudgeRoute, key: string,
    turn: number | undefined, signal?: AbortSignal): void {
    if (turn === undefined || entry.windowAskTurn === turn) return;
    entry.windowAskTurn = turn;
    askWindowOnce(entry, route, signal, true);
  }

  function noteWindowUnresolved(entry: RacoonsSessionEntry, route: JudgeRoute,
    reason: string, message: string): void {
    const key = `${route.provider}\u0000${route.model}`;
    if (entry.windowUnresolved.has(key)) return;
    entry.windowUnresolved.add(key);
    journal('window-unresolved', { sessionId: entry.sessionId,
      provider: route.provider, model: route.model, reason, message });
  }

  function applyResolvedWindow(entry: RacoonsSessionEntry, route: JudgeRoute,
    window: number | null, source: 'config' | 'host-model-info' | 'unresolved',
    defaultMaxTokens = 0, defaultKey: string | null = null): void {
    const from = { provider: entry.windowProvider, model: entry.windowModel,
      window: entry.windowTokens };
    const switched = from.provider !== null
      && (from.provider !== route.provider || from.model !== route.model);
    const windowChanged = from.window !== window;
    entry.hostDefaultMaxTokens = defaultMaxTokens;
    entry.hostDefaultKey = defaultKey;
    entry.windowTokens = window;
    entry.windowProvider = route.provider;
    entry.windowModel = route.model;
    if (from.window !== window) entry.pruneTrigger.setWindowTokens(window);
    if (!switched && !windowChanged) return;
    deps.onBoundaryChange?.(entry);
    if (from.window !== null) entry.pruneTrigger.noteColdBoundary();
    lowerRetainedPrefixArm(entry);
    entry.billedPromptTokens = null;
    entry.lastAssistantOutputTokens = null;
    entry.latchBaselineScale = null;
    const target = deps.targetOf(entry.sessionId);
    if (target !== undefined) {
      writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
        triggerStateOf(entry));
    }
    if (switched) {
      journal('model-switch', { sessionId: entry.sessionId, from,
        to: { provider: route.provider, model: route.model, window },
        windowSource: source });
    } else {
      journal('window-changed', { sessionId: entry.sessionId,
        from: from.window, to: window, windowSource: source });
    }
  }

  return {
    modelWindows, modelDefaultMaxTokens, storedWindowOf, storedCompletionDefaultOf,
    refreshModelParameters,
    refreshBoundaryWindow, resolveModelDefault, applyResolvedWindow, askWindowOnce,
    takeStoredWindow, modelDefaultKeyOf,
  };
}
