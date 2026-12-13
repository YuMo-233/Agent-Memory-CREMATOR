/**
 * Model, window and completion-default resolution for one live mount
 * (ISSUE-432, ADR-0071, ADR-0072, ADR-0104, ADR-0139): the floor a model route
 * implies, the host model-info store one mount owns, and the re-arm every
 * resolved window change runs.
 *
 * The state the boundary writes lives here; the mount hands in the config in
 * force, the route reader, the session map and the two seams the resolution
 * calls back into, so nothing below closes over the mount itself.
 */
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

/** Everything this slice reads from its mount, passed explicitly. */
export interface WindowResolutionDeps {
  /** The config in force: a joined apply replaces the object (ISSUE-1395). */
  readonly config: () => ResolvedRacoonsConfig;
  readonly journal: MountJournal;
  readonly llm: DshLlmService | undefined;
  readonly resolveRoute: (host: DshMountSession | null | undefined) => JudgeRoute | null;
  readonly engineConfig: (config: ResolvedRacoonsConfig, floorBytes?: number) => RacoonsConfig;
  readonly sessions: Map<string, RacoonsSessionEntry>;
  readonly targetOf: (sessionId: string) => ResolvedRacoonsStorage | undefined;
  readonly applyBoundaryPolicy: (entry: RacoonsSessionEntry) => void;
}

/** The resolution seams the mount calls, and the one window store it shares. */
export interface WindowResolution {
  readonly modelWindows: Map<string, number>;
  /** ADR-0104: the completion budget stored under each model/window key. */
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
  /**
   * Read-through view of the config in force. A joined apply replaces the
   * resolved object, so every read below must see the window of that row now.
   */
  const config = {
    get floorBytes(): number | null { return deps.config().floorBytes; },
    get contextWindowTokens(): number | null { return deps.config().contextWindowTokens; },
  };

  /** True when the signal exists and is aborted; a helper keeps TS from over-narrowing. */
  function isAborted(signal: AbortSignal | undefined): boolean {
    return signal !== undefined && signal.aborted;
  }

  /**
   * Exact-route context windows resolved from the host's model-info seam
   * (ADR-0071), keyed by `provider\0model`. Successes only: a failed route is
   * retried at the next boundary, and its one journal line per session rides
   * `windowUnresolved`.
   */
  const modelWindows = new Map<string, number>();
  // ADR-0139: the pair an ask is already out for, so it is never sent twice.
  const windowAsksInFlight = new Map<string, Promise<void>>();
  /**
   * ADR-0104: the model-info completion budget for each `provider\0model\0window`
   * key. The open seed and the boundary both read it, so the route, latch and
   * probe share one number, and one configured window resolves it exactly once.
   */
  const modelDefaultMaxTokens = new Map<string, number>();
  /** ADR-0104: concurrent opens of one key await the same host answer. */
  const modelDefaultInFlight = new Map<string, Promise<number>>();
  /**
   * ISSUE-432: re-derive every model-derived per-entry parameter from the live
   * host route. dsh exposes the route by pull (`requestHeader()`), not by a
   * model-change event, so each boundary re-reads it here instead of trusting a
   * mount-time snapshot. The floor is refreshed and stamped with the
   * provider/model it came from; a change is named in `model-refresh`. The
   * window is resolved separately (`refreshBoundaryWindow`, ADR-0071), and the
   * main-wire seed is invalidated at the ask when its own capture names a
   * different model.
   */
  function refreshModelParameters(entry: RacoonsSessionEntry): void {
    const route = resolveRoute(entry.host);
    const provider = route?.provider ?? null;
    const model = route?.model ?? null;
    // An explicit floor wins for every model and carries no model provenance.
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
    // ISSUE-469: the guard reads the engine's own config, so the refreshed
    // floor must reach it too. One config, one floor: the ask gate and the
    // engine cannot disagree about the model the route now names.
  entry.engine.updateConfig(engineConfig(deps.config(), next));
    journal('model-refresh', { sessionId: entry.sessionId, from,
      to: { provider, model, floorBytes: next },
      window: config.contextWindowTokens === null ? 'host-model-info' : 'mount-option',
      seed: 'invalidated-on-model-mismatch' });
  }

  /**
   * ADR-0104: the cache key one model-info completion budget belongs to. The
   * window is part of the key, so a window change re-resolves even on the same
   * model; a model switch names a different key by itself.
   */
  function modelDefaultKeyOf(route: JudgeRoute, window: number): string {
    return `${route.provider}\u0000${route.model}\u0000${String(window)}`;
  }

  /**
   * ADR-0104: the model default completion budget at one window, the value the
   * host probe reads from the same stored answer and else 0. One resolution
   * per model/window: the cache answers every later boundary and every other
   * session on the same route, so no boundary adds a host call of its own. A
   * seam that cannot answer leaves 0 — the probe's documented fallback — and
   * no key, so a later boundary may ask once more.
   *
   * ADR-0139: no path waits for the answer, the mount's opening included. A
   * pending ask leaves the value already in force, and the answer is stored for
   * the next boundary.
   */
  async function resolveModelDefault(entry: RacoonsSessionEntry, route: JudgeRoute, window: number,
    signal?: AbortSignal): Promise<{ readonly value: number; readonly key: string | null }> {
    const key = modelDefaultKeyOf(route, window);
    const cached = modelDefaultMaxTokens.get(key);
    if (cached !== undefined) return { value: cached, key };
    const host = deps.llm;
    const resolveInfo = host?.resolveModelInfo;
    if (signal?.aborted === true) return { value: 0, key: null };
    // No seam at all is a stable "the probe will also fall back to 0", not a
    // reason to defer: the point is the same 0 the probe reads.
    if (typeof resolveInfo !== 'function') {
      modelDefaultMaxTokens.set(key, 0);
      return { value: 0, key };
    }
    const pairKey = `${route.provider}\u0000${route.model}`;
    // ADR-0139: a pending ask is never sent twice and never waited for, whichever
    // path sent it. The value already in force is used, and is never zero while a
    // value was ever in force.
    if (modelDefaultInFlight.get(key) !== undefined || windowAsksInFlight.has(pairKey)) {
      return { value: entry.hostDefaultMaxTokens ?? 0, key: null };
    }
    const request = (async (): Promise<number> => {
      const answer = await resolveInfo.call(host, route.provider, route.model, signal);
      const candidate = answer?.defaultMaxTokens;
      const value = typeof candidate === 'number' && Number.isSafeInteger(candidate)
        && candidate >= 0 ? candidate : 0;
      // ADR-0139: one answer per pair fills the one store. The window this
      // answer names is the pair's own, which the step probe reads, so no second
      // ask goes out for the pair.
      const answeredWindow = answer?.context?.contextWindow;
      if (typeof answeredWindow === 'number' && Number.isSafeInteger(answeredWindow)
        && answeredWindow > 0) {
        modelWindows.set(pairKey, answeredWindow);
        modelDefaultMaxTokens.set(modelDefaultKeyOf(route, answeredWindow), value);
      }
      return value;
    })();
    modelDefaultInFlight.set(key, request);
    // ADR-0139: an ask cancelled by the host signal is not pending any more. The
    // next boundary asks again instead of waiting forever on an abandoned one.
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
    // ADR-0139: nothing waits for the answer, the mount's opening included.
    // `settled` stores the value for the next boundary; it is not awaited here.
    void settled;
    return { value: entry.hostDefaultMaxTokens ?? 0, key: null };
  }

  /**
   * ADR-0071 / ADR-0072 / ADR-0104: put the depth latch on the routed model's
   * own window. A configured window is authoritative for the window itself,
   * but the host point still subtracts the model's default completion budget,
   * so that one answer is resolved once per model/window even here. Otherwise
   * the exact provider/model answers the host's model-info seam at mount and
   * once per turn for the pair in force (ADR-0139), and the answer is cached.
   * A route change re-resolves, re-arms the latch from the next reading, and
   * persists that state. A lookup that cannot answer writes one
   * `window-unresolved` per route and leaves the latch off; it never invents a
   * number.
   */
  async function refreshBoundaryWindow(entry: RacoonsSessionEntry,
    signal?: AbortSignal, turn?: number): Promise<void> {
    const route = resolveRoute(entry.host);
    if (route === null || route.provider.length === 0 || route.model.length === 0) return;
    // A configured window is authoritative, but a route or window change still
    // re-arms the latch (ADR-0072 decision 5) and the completion default is
    // resolved once for the new model/window.
    const configured = config.contextWindowTokens;
    if (configured !== null) {
      const sameWindow = entry.windowProvider === route.provider
        && entry.windowModel === route.model && entry.windowTokens === configured;
      const key = modelDefaultKeyOf(route, configured);
      if (sameWindow && entry.hostDefaultKey === key) return;
      if (signal?.aborted === true) return;
      // ADR-0139: never wait for the completion default; the probe reads 0 until
      // the answer lands, and no key is stamped so the next boundary re-applies.
      const resolved = await resolveModelDefault(entry, route, configured, signal);
      applyResolvedWindow(entry, route, configured, 'config', resolved.value, resolved.key);
      return;
    }
    const sameRoute = entry.windowProvider === route.provider
      && entry.windowModel === route.model;
    if (signal?.aborted === true) return;
    const key = `${route.provider}\u0000${route.model}`;
    // ISSUE-1395 face 2 / ADR-0139 decision 1 (owner ruling 2026-12-13): the pair
    // in force is asked of the host once per turn, so a window changed in dsh's
    // settings reaches a running session with no restart. A pending ask is not
    // sent again, and a turn asks at most once however many steps it runs.
    askWindowForTurn(entry, route, key, turn, signal);
    const cached = modelWindows.get(key);
    if (cached === undefined) {
      // A host with no model-info seam has no window to learn: the latch stays off
      // and the miss is named once (ADR-0071).
      if (typeof deps.llm?.resolveModelInfo !== 'function') {
        noteWindowUnresolved(entry, route, 'no-model-info-seam',
          'the host exposes no model-info seam');
      }
      // ADR-0139: the pair's answer is not in yet. The product stands aside for
      // this step; the answer is stored when it arrives and the next boundary
      // reads it here from the cache. No default is put in force.
      applyResolvedWindow(entry, route, null, 'unresolved');
      return;
    }
    // An unchanged pair on the same route already carries this number: the ask
    // above may have returned the same answer, and nothing is re-applied.
    if (sameRoute && entry.windowTokens === cached) return;
    // A route another session already resolved still gets this session's own
    // line once, so the record names the window it acted under.
    const defaultKey = modelDefaultKeyOf(route, cached);
    const cachedDefault = modelDefaultMaxTokens.get(defaultKey);
    journal('window-resolved', { sessionId: entry.sessionId,
      provider: route.provider, model: route.model, window: cached,
      source: 'host-model-info-cache' });
    applyResolvedWindow(entry, route, cached, 'host-model-info',
      cachedDefault ?? 0, cachedDefault === undefined ? null : defaultKey);
    entry.lastWindowAsk = key;
  }

  /**
   * ADR-0139 (owner ruling 2026-12-10): the one window store, read without ever
   * waiting. A known pair answers with its window; an unknown pair sends the ask
   * once and answers null, so the caller stands aside exactly as the boundary does.
   */
  function storedWindowOf(provider: string, model: string): number | null {
    const known = modelWindows.get(`${provider}\u0000${model}`);
    if (known !== undefined) return known;
    askWindowOnce(null, { provider, model } as JudgeRoute);
    return null;
  }

  /**
   * ADR-0139: the completion budget the same store holds for one pair, or null
   * until the pair's answer is in. The budget is stored under the window the
   * same answer named, so the pair's window finds it. A read only: nothing is
   * asked and nothing waits.
   */
  function storedCompletionDefaultOf(provider: string, model: string): number | null {
    const window = modelWindows.get(`${provider}\u0000${model}`);
    if (window === undefined) return null;
    return modelDefaultMaxTokens.get(
      modelDefaultKeyOf({ provider, model } as JudgeRoute, window)) ?? null;
  }

  /**
   * ADR-0139: put on the entry what the one store already holds for its route,
   * the way the next step would. A read only: nothing is asked and nothing
   * waits. Answers whether the entry took an answer it did not have in force.
   */
  function takeStoredWindow(entry: RacoonsSessionEntry): boolean {
    const route = resolveRoute(entry.host);
    if (route === null || route.provider.length === 0 || route.model.length === 0) return false;
    const configured = config.contextWindowTokens;
    if (configured !== null) {
      // The entry's own route and window. A route change is the next step's to take.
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
    // ISSUE-1395 face 2: a re-ask may have changed the answer since this entry
    // last took it, so only the same route's same number is a non-answer.
    if (entry.windowProvider === route.provider && entry.windowModel === route.model
      && entry.windowTokens === stored) return false;
    const storedKey = modelDefaultKeyOf(route, stored);
    const storedDefault = modelDefaultMaxTokens.get(storedKey);
    applyResolvedWindow(entry, route, stored, 'host-model-info',
      storedDefault ?? 0, storedDefault === undefined ? null : storedKey);
    return true;
  }

  /**
   * ADR-0139: whether the ask for a configured window's completion budget is
   * out for this pair (`provider\u0000model`). That ask's keys carry the window
   * after the pair, so the pair's keys share one prefix.
   */
  function completionDefaultAskOutFor(pairKey: string): boolean {
    const prefix = `${pairKey}\u0000`;
    for (const key of modelDefaultInFlight.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * ADR-0139 (owner rulings 2026-12-10 and 2026-12-13): asking once per
   * provider-and-model pair is the default shape, not a fixed rule; the pair in
   * force may be asked once more per turn with `refresh`, so a changed answer
   * reaches a running session. The answer is stored when it arrives. No path
   * waits for it, so no timer exists. A pending ask is not sent again; a
   * rejected ask is journaled once and the next boundary asks again.
   */
  function askWindowOnce(entry: RacoonsSessionEntry | null, route: JudgeRoute,
    signal?: AbortSignal, refresh = false): void {
    const key = `${route.provider}\u0000${route.model}`;
    // ISSUE-1395 face 2: a refreshed ask may repeat a known pair, because the host
    // may have changed its answer; a pending ask is still never sent twice.
    if ((!refresh && modelWindows.has(key)) || windowAsksInFlight.has(key)) return;
    // ADR-0139: a configured window's ask for the same pair is the pair's one ask.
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
          // ISSUE-1395 face 2: a failed re-ask leaves the window already in force.
          if (modelWindows.has(key)) return;
          noteWindowUnresolved(entry, route, 'no-positive-context-window',
            'the host model-info answer had no positive contextWindow');
          // An answer with no window leaves the latch off (ADR-0071) and the
          // default is not a claim: the next boundary asks again.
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
        // ADR-0139: a configured window runs on the same answer. The host names
        // the completion budget per model, not per window, so it is stored under
        // the configured window too and no second ask goes out for the pair.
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
        // ISSUE-1395 face 2: a refreshed ask that names a different window is a
        // new surface for every running session on this pair. Each takes it
        // through the same re-arm path a window change already takes, so its
        // baseline, stop lines and host point follow the number before its next
        // boundary. A configured window is authoritative and never replaced.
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
        // ISSUE-1395 face 2: a failed re-ask keeps the known window in force; the
        // next turn asks again.
        if (modelWindows.has(key)) return;
        noteWindowUnresolved(entry, route, 'model-info-failed', messageOf(error));
        // ADR-0071 stays true: a rejected ask invents no window and leaves the
        // latch off; the default written a moment ago is withdrawn, and the next
        // boundary asks again.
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

  /**
   * ISSUE-1395 face 2 / ADR-0139 decision 1 (owner ruling 2026-12-13): ask the
   * host for the pair in force once per turn. A turn with several steps spends
   * one host round trip; a manual pass carries no turn and adds none. The ask
   * never waits: the boundary reads whatever the one store holds right after.
   */
  function askWindowForTurn(entry: RacoonsSessionEntry, route: JudgeRoute, key: string,
    turn: number | undefined, signal?: AbortSignal): void {
    if (turn === undefined || entry.windowAskTurn === turn) return;
    entry.windowAskTurn = turn;
    askWindowOnce(entry, route, signal, true);
  }

  /** Record one route's unresolved line, once per session (ADR-0071). */
  function noteWindowUnresolved(entry: RacoonsSessionEntry, route: JudgeRoute,
    reason: string, message: string): void {
    const key = `${route.provider}\u0000${route.model}`;
    if (entry.windowUnresolved.has(key)) return;
    entry.windowUnresolved.add(key);
    journal('window-unresolved', { sessionId: entry.sessionId,
      provider: route.provider, model: route.model, reason, message });
  }

  /**
   * Install one resolved (or unresolved) window on the entry and the latch.
   * A route CHANGE re-arms the latch from the next reading and persists it
   * (ADR-0072); the first resolution only enables the window. ISSUE-1390: a
   * resolved window that replaces another one re-arms it the same way, in the
   * same branch and the same call, because both mean the numbers the latch
   * holds were measured on a surface that no longer exists.
   */
  function applyResolvedWindow(entry: RacoonsSessionEntry, route: JudgeRoute,
    window: number | null, source: 'config' | 'host-model-info' | 'unresolved',
    defaultMaxTokens = 0, defaultKey: string | null = null): void {
    const from = { provider: entry.windowProvider, model: entry.windowModel,
      window: entry.windowTokens };
    const switched = from.provider !== null
      && (from.provider !== route.provider || from.model !== route.model);
    /*
     * ISSUE-1390 / ISSUE-921: a RESOLVED window replacing another one is a new
     * surface for the same reason a model switch is. The baseline, the verdict
     * measured against the post-pass line and every ratio-derived bar were
     * measured under the old window, and setWindowTokens alone re-judges none of
     * them, so a session that starts at 500k and drops to 200k kept a verdict
     * nothing could clear.
     *
     * ISSUE-1395 / ISSUE-1401: a window going from null to a real value is a
     * change too. The session had no window and now it has one, so every number
     * the latch holds was measured on a surface this one replaces. Null on both
     * sides is the only non-change.
     *
     * ISSUE-1395: a changed window re-arms the ladder even when the route stayed
     * the same. Every line the latch draws (the bar's cap, the post-pass line,
     * the 70% stop line, the host point) is a share of this window, so a number
     * measured under the old window cannot judge a reading under the new one:
     * the next reading is the cold baseline and fires nothing.
     */
    const windowChanged = from.window !== window;
    entry.hostDefaultMaxTokens = defaultMaxTokens;
    entry.hostDefaultKey = defaultKey;
    entry.windowTokens = window;
    entry.windowProvider = route.provider;
    entry.windowModel = route.model;
    if (from.window !== window) entry.pruneTrigger.setWindowTokens(window);
    // ISSUE-1404 / ADR-0139 decision 5: no default window is ever put in force,
    // so a window in force is the model's own or the configured one. The view's
    // default mark is the unknown-window state alone, and `source` only names
    // which window this was, on the row below and in the mount's own rows.
    // One re-arm for either reason: a route change and a window change can
    // arrive on the same boundary, and it runs once with no reading between.
    if (!switched && !windowChanged) return;
    /*
     * ISSUE-1401: a first resolution (from null) has no surface to be cold from.
     * `noteColdBoundary` would clear a queue or verdict a windowless session
     * legitimately holds (ADR-0130's fallback bar) and overwrite a restored
     * latch's reason, so it runs only when a window was already in force. The
     * arm still lowers below: it was measured against "no window".
     */
    if (from.window !== null) entry.pruneTrigger.noteColdBoundary();
    // ISSUE-1401: a new model is a new token scale under the same window, so the
    // arm's over-the-share verdict was measured in the scale of the model just
    // left. Lower it instead of leaving the hijack stood down on a number no
    // later boundary re-checks.
    lowerRetainedPrefixArm(entry);
    // ISSUE-1095 / ISSUE-921: the parked billed row was produced by the model
    // just left. Kept, the switch boundary's reading consumes it as the new
    // model's depth, so the cold baseline is set from another model's surface.
    // Drop the row and the baseline-scale marker behind it with the re-arm: the
    // first reading is all local, and the first fresh row under the new model
    // re-learns the scale (ISSUE-921's rule on this adapter).
    entry.billedPromptTokens = null;
    entry.lastAssistantOutputTokens = null;
    entry.latchBaselineScale = null;
    const target = deps.targetOf(entry.sessionId);
    if (target !== undefined) {
      writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
        triggerStateOf(entry));
    }
    // ISSUE-1390: a window-only change is not a switch. The resolution path's
    // own `window-resolved` row already names the number, so this row stays the
    // model's record and is written only when the model actually changed.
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
