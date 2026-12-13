/**
 * The per-session policy surface for the composer dock (ISSUE-886).
 *
 * Registered on the same `webServer` seam as `/cremator/cremated`:
 *
 *   GET /cremator/policy?session=<id>
 *   PUT /cremator/policy?session=<id>   (POST is accepted too)
 *   GET /cremator/policy?defaults=1     (no session)
 *   PUT /cremator/policy               { "resetDefaults": true }
 *
 * GET answers the stored overrides, the effective numbers in force, the
 * all-sessions defaults and the built-in defaults; PUT merges a partial policy,
 * clears it with `{ "reset": true }`, or copies the session's effective numbers
 * into the all-sessions defaults with `{ "saveAsDefault": true }` (ISSUE-1201).
 * The sessionless `defaults=1` read answers the numbers a session with no saved
 * settings starts from, so the config page draws that same resolution instead of
 * the stored row alone (ISSUE-1259).
 * A sessionless PUT with `{ "resetDefaults": true }` clears the all-sessions
 * defaults whole — the inverse of the save item — and answers that same view
 * (ISSUE-1260).
 * Both answer `cache-control: no-store`. Input errors are
 * 400 JSON bodies, never throws into the host's router; the write is the only
 * side effect and it is the same atomic writer the boundary reads.
 *
 * The host serves a `resource` route for GET and HEAD only (ISSUE-936), so this
 * is a handler route: it owns the node request and response and adapts them to
 * the one Fetch request the handler reads. A write must prove it comes from the
 * page's own origin: its Origin must name the request's Host authority, as the
 * host's own `/api` surface checks; a write without that proof is a 403.
 */
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import type {
  EffectiveSessionPolicy, ModelSettings, SessionDefaults, SessionPolicy, SessionPolicyConfigView,
  SettingsLayer, SettingsLayers, StoredSessionDefaults,
} from './session-policy.js';
import {
  EMPTY_MODEL_SETTINGS, EMPTY_SESSION_DEFAULTS, SESSION_POLICY_DEFAULTS, SessionPolicyError,
  SessionPolicyFileUnreadable, SessionPolicyUnavailable, effectiveSessionPolicy, isEmptySessionPolicy,
  mergeSessionPolicy, modelEntryOf, readModelSettings, sessionDefaultsFromEffective,
  settingsLayersOf, storedDefaultsOf, triggerOverridesOf, validateSessionPolicy,
} from './session-policy.js';
import { RacoonsStorageError, openLedger, resolveSessionStorage,
  withSessionLedgerLock } from './storage.js';
// ISSUE-1377: the route's cold view and the mount's drawn target are one
// function, so a session with no latch draws the same fire the latch would.
import { t1TargetOf } from './host-point.js';

export const POLICY_ROUTE_PATH = '/cremator/policy';

/**
 * ISSUE-1404: the word a journal row's `windowSource` carries for the window in
 * force. One place derives it for every row, so a row cannot claim the host's
 * answer for a number the config gave, or the reverse.
 */
export function windowSourceOf(configuredWindow: number | null,
  inForceWindow: number | null): 'config' | 'host-model-info' | null {
  if (configuredWindow !== null) return 'config';
  return inForceWindow === null ? null : 'host-model-info';
}

/**
 * ADR-0104/0106: the live tier-1 target the dock draws its next-fire line from.
 * `rearmAt` is `min(baseline + threshold, hostPoint, stop)`; `thresholdTokens`
 * stays the stored static bar, `hostPointTokens` is the point that may cap it,
 * and the stop line is derived from the session window the route reports.
 */
export interface PolicyTriggerView {
  readonly rebuildBaseline: boolean;
  readonly baselineTokens: number | null;
  readonly thresholdTokens: number | null;
  readonly hostPointTokens: number | null;
  /**
   * Where the point came from: the mount's documented-defaults formula for the
   * latch, or the host's own numbers when a probe supplied them. The route
   * reports the latch's point, so this is `documented-defaults` today.
   */
  readonly hostPointSource: 'host' | 'documented-defaults';
  readonly rearmAt: number | null;
  readonly rearmCapped: boolean;
  /**
   * ADR-0129: whether the queued tier 2 (the fold) stands, and the point it
   * runs at. With the option on it runs at the host compaction point
   * (`compaction-point`); with the option off it runs at the next tier-1 point
   * (`next-t1-point`, the same number `rearmAt` reports). `foldAtTokens` is
   * null when that point cannot be named for this window, and both are absent
   * from an older mount's answer, which the client reads as "no fold due".
   */
  readonly foldArmed?: boolean;
  readonly foldAtTokens?: number | null;
  readonly foldAtSource?: 'compaction-point' | 'next-t1-point';
  /**
   * ISSUE-1382: tier 1 is stood down by the pass that armed the fold, so the
   * next fire line is not drawn at all. The statement the popover shows in its
   * place names the point the fold runs at (foldAtTokens). Absent while tier 1
   * still fires, so an older mount's answer reads as before.
   */
  readonly stoodDown?: boolean;
  readonly stoodDownAtTokens?: number | null;
  /**
   * ISSUE-1375 / ADR-0140 decision 7: automatic cremate is off for this model,
   * so no automatic pass and no fold run. The next fire is not drawn; the
   * statement in its place says the switch is off rather than naming a fold
   * point that will not run.
   */
  readonly automaticTriggerOff?: boolean;
  /**
   * ADR-0139 decision 5 (owner ruling 2026-12-10): whether the model's own
   * window is known. The lookup is never waited for, so the step after a mount
   * or a model switch has none. `false` comes with `defaultWindowTokens`, the
   * default window the popover shows and marks as the default. Both are absent
   * while the window is known, so an older mount's answer reads as before.
   */
  readonly windowKnown?: boolean;
  readonly defaultWindowTokens?: number;
}

export interface PolicyRouteSession {
  readonly windowTokens: number | null;
  /** The provider and model the live entry runs (ISSUE-1375); null until known. */
  readonly windowProvider?: string | null;
  readonly windowModel?: string | null;
  /**
   * The live trigger view. Recomputed on every read, so a window change needs
   * no restart; absent when the mount has no trigger for the session.
   */
  triggerView?(): PolicyTriggerView | null;
}

/** What the route needs from the live mount; no mount internals leak through. */
export interface PolicyRouteHost {
  readonly sessions: ReadonlyMap<string, PolicyRouteSession>;
  readonly storageRoot: string | null;
  readonly configWindowTokens: number | null;
  readonly tiered: boolean;
  readonly config: SessionPolicyConfigView;
  /**
   * ISSUE-1196: lazily resolve the context window of an existing host session
   * from its request header's provider/model, without opening its ledger. Only
   * the policy GET calls it, and only when neither the live entry nor
   * `configWindowTokens` answers. A null (unknown model, absent header, absent
   * model-info seam, non-positive answer) is kept as null: the route never
   * invents a window. The callback caches successes per provider/model.
   */
  resolveWindowTokens?(sessionId: string): Promise<number | null>;
  readPolicy(sessionId: string): SessionPolicy;
  /**
   * ISSUE-1379 / S-4: the session's own settings as the window in force allows
   * them. An invalid value resets alone; absent means the host offers no repair
   * and `readPolicy` answers as stored.
   */
  readPolicyForWindow?(sessionId: string, windowTokens: number | null): SessionPolicy;
  /** Reset words waiting for this session; consumed by the popover's open. */
  settingsResets?(sessionId: string, consume: boolean): readonly string[];
  /** `null` removes `policy.json`. */
  savePolicy(sessionId: string, policy: SessionPolicy | null): void;
  /**
   * ISSUE-1201 / ADR-0114: the all-sessions defaults in force now. The mount
   * reads its config row's live `sessionDefaults` reference, so a value the
   * popover or the config page saved one moment ago is what this answers.
   */
  readDefaults?(): SessionDefaults;
  /**
   * ISSUE-1377 (survey fault 2): apply the file this route just wrote to the
   * live latch now, so a changed bar reaches the next fire without waiting for
   * the next boundary. Absent when no entry is live for the session.
   */
  applyPolicyNow?(sessionId: string): void;
  /**
   * Store the given values in the plugin's own config row through the host's
   * config editor. Absent when the host has no editor (a stub host, or a
   * profile that takes no writes); a rejection is named to the caller. An empty
   * object is the cleared record: no field is a default (ISSUE-1260).
   */
  saveDefaults?(defaults: StoredSessionDefaults): Promise<void>;
  /**
   * ISSUE-1381: reset the row's invalid fields before the page draws them, and
   * answer the plain words for what was reset. Absent means the host takes no
   * such write; the page then names the refused field without resetting it.
   */
  repairDefaults?(): Promise<readonly string[]>;
  /**
   * ISSUE-1375 / ADR-0140: the per-model record in force. The mount reads its
   * config row's live `modelSettings` reference, so a save made one moment ago
   * is what this answers. Absent means nothing was saved.
   */
  readModelSettings?(): ModelSettings;
  /**
   * ISSUE-1375 / ADR-0140 decision 8: the model keys the host's own catalog
   * names, read-only. One ask per GET (the popover's open) and per save; absent
   * means the host exposes no catalog seam and the page shows no list.
   */
  modelKeys?(): Promise<readonly string[]>;
  /** The last list the mount asked for; answers a read that must not list. */
  readModelKeys?(): readonly string[];
  /** The parent `subagent/start` named for this session, or null. */
  parentSessionOf?(sessionId: string): string | null;
  /** Store the per-model record through the host's config editor. */
  saveModelSettings?(settings: ModelSettings): Promise<void>;
}

/** Where a failed registration goes: one warn line and one journal line. */
export interface PolicyRouteReporter {
  warn(message: string): void;
  journal(fields: Record<string, unknown>): void;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * ISSUE-1395 / ISSUE-1400: a write that changes the rules a live session reads
 * applies them now, not at the next boundary. A session-scoped write re-applies
 * that one session; a record every session reads (the all-sessions defaults,
 * the per-model record) re-applies every live session, because any of them may
 * resolve a field from it. The latch keeps its counters and baseline: only the
 * rules are replaced. Absent when no entry is live (a stub host).
 */
function applyRulesToLive(host: PolicyRouteHost, sessionId: string | null): void {
  if (host.applyPolicyNow === undefined) return;
  if (sessionId !== null) {
    host.applyPolicyNow(sessionId);
    return;
  }
  for (const id of host.sessions.keys()) host.applyPolicyNow(id);
}

function sessionIdOf(request: Request): string | null {
  try {
    const value = new URL(request.url).searchParams.get('session');
    return value === null || value === '' ? null : value;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The header slice the same-origin proof reads: a Fetch request or the
 * equivalent adapter over a Node request. */
export interface SameOriginHeaders {
  readonly headers: { get(name: string): string | null };
}

/**
 * Whether a write carries the browser's same-origin proof. The host's `/api`
 * route compares the Origin a browser attaches to a non-GET request against
 * the request's Host authority — both parsed as URLs, so case and a
 * scheme-default port never decide it — and refuses an explicit cross-site
 * marker. A missing, `null` or unparsable Origin is no proof at all.
 *
 * This check alone does not stop DNS rebinding: a rebound name reaches the
 * loopback listener with both `Origin` and `Host` naming the attacker's
 * domain. The dsh host's `webserver/authorize` fence runs before any route and
 * is the other layer — it admits only a loopback hostname, the listener's own
 * bind literal, or a declared `trustedHosts` authority.
 */
export function hasSameOriginProof(request: SameOriginHeaders): boolean {
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (origin === null || host === null) return false;
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  // Only http(s) names this listener: the opaque `null` already threw above,
  // and another scheme must not match by hostname alone.
  const scheme = originUrl.protocol === 'https:' ? 'https:'
    : originUrl.protocol === 'http:' ? 'http:' : null;
  if (scheme === null) return false;
  let hostUrl: URL;
  try {
    hostUrl = new URL(`${scheme}//${host}`);
  } catch {
    return false;
  }
  // A bare authority only: a userinfo, path, query or fragment smuggled into
  // Host must not make a foreign URL read as this authority.
  if (hostUrl.username !== '' || hostUrl.password !== ''
    || hostUrl.pathname !== '/' || hostUrl.search !== '' || hostUrl.hash !== '') return false;
  return originUrl.host === hostUrl.host;
}

/** The wall clock an opened ledger needs; a policy write records no event. */
const POLICY_WRITE_CLOCK = { nowMs: () => Date.now() };

/**
 * Run one policy write inside the session ledger's cross-process lock
 * (ISSUE-1118). Two mounts on one root read, merge and republish
 * `policy.json`, so each merge must see the other writer's fact; the durable
 * siblings (`mount-state.json`, `prune-round.json`) take the same lock and
 * `storage.ts` holds its discipline and its bound. The section is synchronous,
 * so no lock spans an await.
 *
 * ISSUE-1126: this route is a writer that can run before any mount of the
 * session opened its ledger, and `withSessionLedgerLock` has no file to
 * serialize on then. The ledger is opened first through the same path a mount
 * opens it, so the lock has the mutex the other mount will also take; a
 * crash-migration shape refuses there instead of being masked by an empty
 * file. A lock that cannot be taken refuses the write by name and publishes
 * nothing; `null` means the section ran.
 */
async function writeUnderSessionLock(storageRoot: string, sessionId: string,
  write: () => void, warn?: (message: string) => void): Promise<Response | null> {
  const target = resolveSessionStorage(storageRoot, sessionId);
  if (!existsSync(target.databasePath)) {
    try {
      const ledger = await openLedger(target, POLICY_WRITE_CLOCK);
      await ledger.close();
    } catch (error) {
      return errorResponse(`refusing to write policy.json without the backup's cross-process lock: `
        + messageOf(error), 500);
    }
  }
  const lock = withSessionLedgerLock(target, write);
  if (lock.ran) return null;
  // The section's own validation refusal is a 400, not a lock failure; the
  // shared helper reports both as `ran: false` with the original error.
  if (lock.error instanceof SessionPolicyError) {
    // ISSUE-1428: an unreadable file is refused by name and logged once; the
    // other validation refusals stay silent because the caller already sees
    // them and no file is at risk.
    if (lock.error instanceof SessionPolicyFileUnreadable) {
      try { warn?.(messageOf(lock.error)); } catch { /* logging only */ }
    }
    return errorResponse(messageOf(lock.error));
  }
  return errorResponse(`refusing to write policy.json without the backup's cross-process lock: `
    + messageOf(lock.error), 500);
}

/**
 * The GET payload. `windowTokens` is the live entry's resolved window when the
 * session is open, else the configured one, else the window the host resolves
 * lazily from the existing session's request header (ISSUE-1196), else null;
 * token counts are null exactly then. `t1BarTokens` is display-only: the unclamped configured-or-policy
 * tier-1 bar the dock draws as its T1 value, null when the payload shows a stored
 * ratio or the window is unknown (ADR-0097 decision 5, amended 2026-12-05). The
 * `effective` block and `trigger.rearmAt` stay the clamped firing numbers, so no
 * display field changes when a tier fires. `defaults` is the built-in three-tier
 * proportion, not the configured values, so the client can always label "reset";
 * `allSessions` is the layer saved in the plugin's own config row (ADR-0114).
 */
/**
 * The session's context window: the live entry's resolved one, else the
 * configured one, else the host's lazy answer for the request header. A failure
 * is "unknown", not a route error, and never a fabricated window.
 */
async function windowOf(host: PolicyRouteHost, sessionId: string): Promise<number | null> {
  let windowTokens = host.sessions.get(sessionId)?.windowTokens ?? host.configWindowTokens;
  if (windowTokens === null && host.resolveWindowTokens !== undefined) {
    try {
      windowTokens = await host.resolveWindowTokens(sessionId);
    } catch {
      windowTokens = null;
    }
  }
  return windowTokens;
}

/**
 * ISSUE-1377 (survey fault 6): the view a session with no live latch gets. It is
 * the same one-function target the latch and the mounted popover use
 * (t1TargetOf), so a fork's line and a live session's line can never disagree.
 * ISSUE-1421 (fault 2): the caller passes the bar it already resolved for the
 * slider (the model entry included) and the policy that resolution ran on, so
 * this view cannot recompute a second bar from a chain that omits the entry.
 */
function coldTriggerViewOf(host: PolicyRouteHost, policy: SessionPolicy,
  windowTokens: number | null, defaultsInForce: SessionDefaults,
  bar: number | null): PolicyTriggerView | null {
  if (!host.tiered) return null;
  // A null bar is the stored-ratio case (the client shows that ratio verbatim);
  // the fallback keeps every other configured/default bar as before.
  const thresholdTokens = bar ?? t1BarTokensOf(policy, windowTokens, host.config, defaultsInForce);
  // ISSUE-1438: the cold target names the same tier line the latch would hold,
  // so an exact-on-line growth point moves one token over here as it does live.
  const tierLineTokens = effectiveSessionPolicy(policy, windowTokens, host.config,
    defaultsInForce).t3Tokens;
  const target = t1TargetOf(null, thresholdTokens, windowTokens, tierLineTokens);
  return {
    rebuildBaseline: false,
    baselineTokens: null,
    thresholdTokens,
    hostPointTokens: null,
    hostPointSource: 'documented-defaults',
    rearmAt: target === null ? null : target.rearmAt,
    rearmCapped: target !== null && target.capped,
  };
}

/**
 * ISSUE-1434 / ADR-0140 decision 5: the parent whose settings this session
 * runs, or null when its own are in force. The GET answers it as
 * `settingsSource: 'parent'`; the PUT refuses a session-scoped write while it
 * is non-null, because no boundary reads the child's own file in that state.
 */
function inheritedParentOf(host: PolicyRouteHost, sessionId: string,
  record: ModelSettings = host.readModelSettings?.() ?? EMPTY_MODEL_SETTINGS): string | null {
  if (!record.subagentsInheritParent) return null;
  return host.parentSessionOf?.(sessionId) ?? null;
}

async function policyView(host: PolicyRouteHost, sessionId: string,
  listModels = false): Promise<unknown> {
  let policy = host.storageRoot === null ? {} : host.readPolicy(sessionId);
  const defaultsInForce = host.readDefaults?.() ?? EMPTY_SESSION_DEFAULTS;
  const entry = host.sessions.get(sessionId);
  const windowTokens = await windowOf(host, sessionId);
  // The window is known now, so the session's own file can be read against it:
  // a value that no longer fits resets alone, before any layer reads it.
  if (host.readPolicyForWindow !== undefined && host.storageRoot !== null) {
    policy = host.readPolicyForWindow(sessionId, windowTokens);
  }
  const record = host.readModelSettings?.() ?? EMPTY_MODEL_SETTINGS;
  const modelKey = modelKeyOf(entry);
  // ISSUE-1375 / ADR-0140 decision 6: with the override on and a parent named,
  // the settings that run are the parent's, so the status line names the
  // parent's layers. The window stays this child's own.
  const parentId = inheritedParentOf(host, sessionId, record);
  const source = parentId === null ? 'session' as const : 'parent' as const;
  const sourceSession = parentId === null ? entry : host.sessions.get(parentId);
  const sourcePolicy = parentId === null || host.storageRoot === null
    ? (parentId === null ? policy : {}) : host.readPolicy(parentId);
  const sourceModelKey = modelKeyOf(sourceSession);
  const sourceEntry = modelEntryOf(record, sourceModelKey);
  // ADR-0140 decision 5: the entry's size is refused only when it is the layer
  // that would fire and it is above the window; the other fields stay in force.
  const sizeRefused = sourceEntry !== null && sourceEntry.t1Percent === undefined
    && sourceEntry.t1Tokens !== undefined && windowTokens !== null
    && sourceEntry.t1Tokens > windowTokens
    && sourcePolicy.t1TriggerRatio === undefined
    && sourcePolicy.pruneThresholdTokens === undefined;
  // ISSUE-1403: the layer split is read after the refusal, so a refused size is
  // named under the layer that supplies it instead of the entry that asked.
  const layers = settingsLayersOf(sourcePolicy, sourceEntry, sizeRefused);
  /**
   * ISSUE-1375 review: the popover's T1 slider and its count show the value in
   * force for the selected model — the model's entry when it has one and the
   * session's file does not, otherwise exactly today's value. The entry is
   * resolved through the same function the trigger uses, so a refused size
   * shows the next layer, never a number nobody chose.
   */
  const entryHasSize = sourceEntry !== null
    && (sourceEntry.t1Percent !== undefined || sourceEntry.t1Tokens !== undefined);
  const entryInForce = entryHasSize && sourcePolicy.t1TriggerRatio === undefined
    && sourcePolicy.pruneThresholdTokens === undefined;
  // ISSUE-1421 (fault 2): resolve the override once. The slider and the cold
  // next-fire line read this one bar, so the entry cannot reach one and not
  // the other.
  const resolvedOverride = triggerOverridesOf(sourcePolicy, windowTokens, defaultsInForce,
    sourceEntry);
  const resolvedTokens = entryInForce ? resolvedOverride.t1Tokens : null;
  // The trigger runs the source's chain: the session's own file, or the
  // parent's when the override is on. The slider shows that same chain, never
  // the child's own numbers beside a parent value that is the one in force.
  const barPolicy = source === 'parent' ? sourcePolicy : policy;
  const todayBar = t1BarTokensOf(barPolicy, windowTokens, host.config, defaultsInForce);
  // A session's own stored ratio is shown verbatim by the client, so the route
  // restates no count for it. A parent's ratio is not the child's stored value,
  // so its count is stated: that is the bar the trigger runs.
  const parentRatioBar = source === 'parent' && windowTokens !== null
    && barPolicy.t1TriggerRatio !== undefined
    ? Math.max(1, Math.round(windowTokens * barPolicy.t1TriggerRatio)) : null;
  const sliderBar = entryInForce && resolvedTokens !== null ? resolvedTokens
    : parentRatioBar ?? todayBar;
  const todayEffective = effectiveSessionPolicy(barPolicy, windowTokens, host.config,
    defaultsInForce, sourceEntry);
  const sliderEffective = entryInForce && resolvedTokens !== null && windowTokens !== null
    ? { ...todayEffective, t1TriggerRatio: resolvedTokens / windowTokens, t1Tokens: resolvedTokens }
    : entryInForce && resolvedTokens !== null
      ? { ...todayEffective, t1Tokens: resolvedTokens }
      : todayEffective;
  // ISSUE-1377 (survey fault 6): a forked session inherits a transcript and no
  // latch, so its view had no next-fire line at all. With no live entry the
  // route answers the cold target the latch itself would have: one bar above
  // zero, capped by the window's stop line, from the same numbers the boundary
  // would install. The mount's own answer always wins when it has one.
  const trigger = entry?.triggerView?.() ?? coldTriggerViewOf(host, barPolicy, windowTokens,
    defaultsInForce, sliderBar);
  return {
    sessionId,
    windowTokens,
    t1BarTokens: sliderBar,
    tiered: host.tiered,
    // A subagent with the override on runs the parent's file, so the answer
    // carries no stored reading of the child's own: every tier row reads the
    // effective block, which is the parent's (ISSUE-1375 review).
    policy: source === 'parent' ? {} : policy,
    effective: sliderEffective,
    allSessions: storedDefaultsOf(defaultsInForce),
    defaults: SESSION_POLICY_DEFAULTS,
    trigger,
    rearmAt: trigger?.rearmAt ?? null,
    // ISSUE-1375 / ADR-0140: the popover's model controls and its one status
    // line read the same live record the boundary resolves through.
    modelSettings: record,
    modelKeys: await modelKeysOf(host, listModels),
    modelKey,
    settingsSource: source,
    settingsLayer: layers.layer,
    settingsStatus: settingsStatusOf(source, layers, sizeRefused),
    // ISSUE-1379 / S-4: what a load reset, in plain words. The first open after
    // a reset is the read that consumes them (the host clears the queue then).
    resets: host.settingsResets?.(sessionId, listModels) ?? [],
  };
}

/** The `provider/model` key a live session runs, or null while unknown. */
function modelKeyOf(session: PolicyRouteSession | undefined): string | null {
  if (session === undefined) return null;
  const provider = session.windowProvider ?? null;
  const model = session.windowModel ?? null;
  return provider === null || model === null ? null : `${provider}/${model}`;
}

/**
 * ADR-0140 decision 8: the list is asked at three moments and no others — the
 * mount, the answer to a `modelSettings` save, and the popover's open. This
 * host keeps the one copy: a list request refreshes it, every other read (a
 * slider save, a reset, a config-page read) answers from it and never lists.
 */
async function modelKeysOf(host: PolicyRouteHost,
  list: boolean): Promise<readonly string[]> {
  if (list && host.modelKeys !== undefined) {
    try {
      const keys = await host.modelKeys();
      return keys;
    } catch { /* the last list still answers */ }
  }
  return host.readModelKeys?.() ?? [];
}

/** The words one layer gets on the status line (ISSUE-1375). */
function layerWordsOf(source: 'session' | 'parent',
  layer: 'session' | 'model' | 'defaults'): string {
  if (layer === 'session') {
    return source === 'parent' ? "the parent session's own saved settings"
      : "this session's own saved settings";
  }
  if (layer === 'model') {
    return source === 'parent' ? "the parent session's model entry" : "this model's entry";
  }
  return 'the all-sessions defaults';
}

/** `a`, `a and b`, or `a, b and c`: the plain list the status line reads. */
function listWords(values: readonly string[]): string {
  if (values.length <= 1) return values.join('');
  return `${values.slice(0, -1).join(', ')} and ${values[values.length - 1] ?? ''}`;
}

/**
 * The plain words the popover's one status line shows (ISSUE-1375). One layer
 * keeps its sentence; ISSUE-1403: a `mixed` record names what each layer
 * supplies, so the owner edits the layer that holds the value they mean.
 */
export function settingsStatusOf(source: 'session' | 'parent',
  layers: SettingsLayers, refused: boolean): string {
  let text: string;
  if (layers.layer !== 'mixed') {
    text = `In force: ${layerWordsOf(source, layers.layer)}`;
  } else {
    const parts: string[] = [];
    for (const [layer, values] of [
      ['session', layers.session], ['model', layers.model], ['defaults', layers.defaults],
    ] as const) {
      if (values.length === 0) continue;
      parts.push(`${layerWordsOf(source, layer)} for ${listWords(values)}`);
    }
    text = `In force: ${parts.join('; ')}`;
  }
  // ADR-0140 decision 5: a refused size moves the size to the next layer, so the
  // line says which size was refused and why, beside the layer that supplied it.
  return refused ? `${text}, the model entry's T1 size refused: above the window` : text;
}

/**
 * The numbers a session with no saved settings starts from (ISSUE-1259). It is
 * the same resolution the popover reads for a session, with no session's own
 * record and no host point: the all-sessions defaults, then the row config, then
 * the shipped values. The config page draws its fields from this, so a page and
 * a new session cannot disagree about what the session runs under; the page's
 * own stored row is a write target, not the value in force.
 *
 * The window is the configured one, the same fallback `policyView` uses for a
 * session that has not opened yet. An unknown window leaves `t1TriggerRatio`
 * null unless a default names it, so the page is told a percent it cannot show
 * rather than a percentage no session would run at.
 */
async function defaultsView(host: PolicyRouteHost, listModels = false): Promise<unknown> {
  // ISSUE-1381: a value hand-edited out of range is reset to its default before
  // the page reads the row, so the page and the next boundary agree. Only the
  // invalid field is removed; every valid default stays.
  const resets = host.repairDefaults === undefined ? [] : await host.repairDefaults();
  const defaultsInForce = host.readDefaults?.() ?? EMPTY_SESSION_DEFAULTS;
  const windowTokens = host.configWindowTokens;
  return {
    windowTokens,
    tiered: host.tiered,
    policy: {},
    effective: effectiveSessionPolicy({}, windowTokens, host.config, defaultsInForce),
    allSessions: storedDefaultsOf(defaultsInForce),
    defaults: SESSION_POLICY_DEFAULTS,
    // ISSUE-1375 / ADR-0140: the config page draws the record from the same
    // live value it edits since ISSUE-1414, so the page cannot show a stale
    // copy.
    modelSettings: host.readModelSettings?.() ?? EMPTY_MODEL_SETTINGS,
    modelKeys: await modelKeysOf(host, listModels),
    resets,
  };
}

/** True when the popover named this read as its open (ADR-0140 decision 8). */
function openRequested(request: Request): boolean {
  try {
    return new URL(request.url).searchParams.get('open') === '1';
  } catch {
    return false;
  }
}

/** True for the sessionless defaults read: `?defaults=1` and no session named. */
function defaultsRequested(request: Request): boolean {
  if (sessionIdOf(request) !== null) return false;
  try {
    return new URL(request.url).searchParams.get('defaults') === '1';
  } catch {
    return false;
  }
}

/**
 * The tier-1 bar the dock draws. ADR-0112: nothing clamps it — the T3 line no
 * longer touches the displayed T1. An unknown window has no bar, a stored ratio
 * is shown verbatim by the client and is not restated, else the policy's
 * absolute bar, the configured bar, then the latch's half-window default.
 * Presentation only: no firing number, latch or trigger reads it.
 */
function t1BarTokensOf(policy: SessionPolicy, windowTokens: number | null,
  config: SessionPolicyConfigView,
  defaults: SessionDefaults = EMPTY_SESSION_DEFAULTS): number | null {
  if (windowTokens === null) return null;
  if (policy.t1TriggerRatio !== undefined) return null;
  // A default ratio is a share in force too, and the dock still names the count
  // it fires at: report the tokens that share resolves to, so a session with no
  // file of its own keeps the T1 count the panel shows otherwise (ADR-0114
  // decision 3).
  if (policy.pruneThresholdTokens === undefined && defaults.t1TriggerRatio !== undefined) {
    return Math.max(1, Math.round(windowTokens * defaults.t1TriggerRatio));
  }
  return policy.pruneThresholdTokens ?? config.pruneThresholdTokens
    ?? Math.max(1, Math.round(windowTokens * 0.5));
}

/** Answer one policy request. Every failure is a typed JSON response. */
export async function handlePolicyRequest(host: PolicyRouteHost,
  request: Request, reporter?: PolicyRouteReporter): Promise<Response> {
  if (request.method === 'GET') {
    // ISSUE-1259: the row config page's read. No session is named because the
    // question is what a session with no saved settings starts from, and the
    // answer is a read: nothing is written.
    if (defaultsRequested(request)) {
      try {
        return jsonResponse(await defaultsView(host));
      } catch (error) {
        return errorResponse(messageOf(error));
      }
    }
    const sessionId = sessionIdOf(request);
    if (sessionId === null) return errorResponse('session is required');
    try {
      return jsonResponse(await policyView(host, sessionId, openRequested(request)));
    } catch (error) {
      return errorResponse(messageOf(error));
    }
  }
  if (request.method !== 'PUT' && request.method !== 'POST') {
    return errorResponse('method not allowed', 405);
  }
  // A write is refused for every reason a page could fire it from another
  // origin; the check comes before the body and the store are touched.
  if (!hasSameOriginProof(request)) {
    return errorResponse('a write needs a same-origin Origin header', 403);
  }
  const sessionId = sessionIdOf(request);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse('the request body is not valid JSON');
  }
  if (!isRecord(body)) return errorResponse('the request body must be a JSON object');
  /**
   * ISSUE-1260 / ADR-0114 decision 6: the one write that clears the saved
   * all-sessions defaults. It names no session on purpose — the record is one
   * per config row, and the page that carries the control has no session to
   * name. It is the same `saveDefaults` write the save item uses, given an empty
   * object, which is no record at all (no field is a default), so every session
   * reads the row config's own chain again. A session's own `policy.json` is
   * never touched. The answer is the sessionless `?defaults=1` view, so the page
   * repaints the resolution it already draws instead of a second copy of it.
   */
  if ('resetDefaults' in body) {
    if (body['resetDefaults'] !== true) return errorResponse('resetDefaults must be true');
    if (Object.keys(body).length !== 1) {
      return errorResponse('resetDefaults cannot be combined with other fields');
    }
    const clear = host.saveDefaults;
    if (clear === undefined) {
      return errorResponse('this host cannot store the all-sessions defaults');
    }
    const beforeDefaults = storedDefaultsOf(host.readDefaults?.() ?? EMPTY_SESSION_DEFAULTS);
    try {
      await clear({});
    } catch (error) {
      return errorResponse(messageOf(error));
    }
    // ISSUE-1395 / ISSUE-1400: a live session that read a field from the record
    // that just went away resolves it again now, not at the next boundary.
    if (Object.keys(beforeDefaults).length > 0) applyRulesToLive(host, null);
    return jsonResponse(await defaultsView(host));
  }
  /**
   * ISSUE-1375 / ADR-0140, edited from the row config page since ISSUE-1414:
   * the per-model record is one per config row, not one per session. The page
   * that owns the editing names no session, so this write is read before the
   * session requirement: the storage, the validation and the write path are
   * exactly the ones the popover used, only the answer differs. The record is
   * stored as written and nothing is clamped; the boundary refuses an
   * oversized size alone (keeping the entry's other fields in force).
   */
  if ('modelSettings' in body) {
    if (Object.keys(body).length !== 1) {
      return errorResponse('modelSettings cannot be combined with other fields');
    }
    const save = host.saveModelSettings;
    if (save === undefined) return errorResponse('this host cannot store the per-model settings');
    const beforeModelSettings = host.readModelSettings?.() ?? EMPTY_MODEL_SETTINGS;
    const dropped: string[] = [];
    const record = readModelSettings(body['modelSettings'], field => dropped.push(field));
    if (dropped.length > 0) {
      return errorResponse(`modelSettings has a field that is not a setting: ${dropped.join(', ')}`);
    }
    try {
      await save(record);
    } catch (error) {
      return errorResponse(messageOf(error));
    }
    // ISSUE-1395 / ISSUE-1400: the record applies to a model, not a session, so
    // every live session re-resolves its rules from it at the save. An
    // unchanged record is left alone: nothing is re-read and nothing re-arms.
    if (!isDeepStrictEqual(beforeModelSettings, record)) applyRulesToLive(host, null);
    // The answer is the GET view, so the page repaints the record it just
    // wrote and re-asks the host's model list (ADR-0140 decision 8's save
    // moment). A session named answers that session's view, the shape the
    // popover repainted; the page names no session, so it answers the
    // sessionless defaults view, which carries the record and the model list
    // the page draws.
    if (sessionId === null) return jsonResponse(await defaultsView(host, true));
    return jsonResponse(await policyView(host, sessionId, true));
  }
  if (sessionId === null) return errorResponse('session is required');
  // ISSUE-1434 / ADR-0140 decision 5: while the parent's settings are in force
  // the child's own file is read by nothing, so a save here would store a value
  // the next read replaces. The popover disables every such control; this is
  // the guard a stale page or a hand-made request meets. `saveAsDefault` is not
  // this session's file — it writes the row's global record — so it stays open.
  if (!('saveAsDefault' in body) && inheritedParentOf(host, sessionId) !== null) {
    return errorResponse(
      "this session inherits the parent session's settings; its own settings are read-only");
  }
  const storageRoot = host.storageRoot;
  if (storageRoot === null) {
    return errorResponse('no durable storage root is configured for a session policy');
  }
  try {
    if ('reset' in body) {
      if (body['reset'] !== true) return errorResponse('reset must be true');
      if (Object.keys(body).length !== 1) {
        return errorResponse('reset cannot be combined with other fields');
      }
      let beforePolicy: SessionPolicy = {};
      const refused = await writeUnderSessionLock(storageRoot, sessionId, () => {
        beforePolicy = host.readPolicy(sessionId);
        host.savePolicy(sessionId, null);
      });
      if (refused !== null) return refused;
      // ISSUE-1395 / ISSUE-1400: the popover's Reset changes the rules a live
      // latch reads, so the latch takes the cleared record now. An already
      // empty record is not a change and is not re-applied.
      if (!isEmptySessionPolicy(beforePolicy)) applyRulesToLive(host, sessionId);
      return jsonResponse(await policyView(host, sessionId));
    }
    // ISSUE-1201: copy this session's effective numbers into the plugin's own
    // config row, so a session with no saved settings of its own starts there.
    // The values are read exactly as the GET reads them, then rounded to the
    // whole percent the config page's controls show.
    if ('saveAsDefault' in body) {
      if (body['saveAsDefault'] !== true) {
        return errorResponse('saveAsDefault must be true');
      }
      if (Object.keys(body).length !== 1) {
        return errorResponse('saveAsDefault cannot be combined with other fields');
      }
      const save = host.saveDefaults;
      if (save === undefined) {
        return errorResponse('this host cannot store the all-sessions defaults');
      }
      const beforeDefaults = storedDefaultsOf(host.readDefaults?.() ?? EMPTY_SESSION_DEFAULTS);
      const current = await policyView(host, sessionId) as { effective: EffectiveSessionPolicy };
      const values = sessionDefaultsFromEffective(current.effective);
      try {
        await save(values);
      } catch (error) {
        // The client prefixes its own "Not saved as default: ", so the message
        // here is the host's reason alone; two prefixes read as one stutter.
        return errorResponse(messageOf(error));
      }
      // ISSUE-1395 / ISSUE-1400: every session with no saved field of its own
      // reads the record this item just wrote, so every live latch takes it now.
      // A copy that changed nothing leaves every latch exactly as it was.
      if (!isDeepStrictEqual(beforeDefaults, values)) applyRulesToLive(host, null);
      const view = await policyView(host, sessionId) as Record<string, unknown>;
      return jsonResponse({ ...view, savedAsDefault: values });
    }
    // ISSUE-1377: the window this session runs under is the one the save is
    // checked against, so a bar above it is refused by name here.
    const patch = validateSessionPolicy(body, await windowOf(host, sessionId));
    const refused = await writeUnderSessionLock(storageRoot, sessionId, () => {
      const stored = host.readPolicy(sessionId);
      const merged = mergeSessionPolicy(stored, patch);
      // ADR-0112: T2 and T3 measure different things, so a T2 share above the
      // T3 share is stored exactly as written and a stale inverted pair is left
      // untouched. Only the per-field range is validated above.
      if (isEmptySessionPolicy(merged)) host.savePolicy(sessionId, null);
      else host.savePolicy(sessionId, merged);
    }, message => reporter?.warn(message));
    if (refused !== null) return refused;
    // ISSUE-1377 (survey fault 2): the latch takes the changed bar now, so the
    // popover's next fire and the trigger's next fire are the same number.
    host.applyPolicyNow?.(sessionId);
    return jsonResponse(await policyView(host, sessionId));
  } catch (error) {
    if (error instanceof SessionPolicyError || error instanceof SessionPolicyUnavailable
      || error instanceof RacoonsStorageError) {
      return errorResponse(messageOf(error));
    }
    return errorResponse(messageOf(error), 500);
  }
}

/** The Node request's headers, as the Fetch request carries them. */
function nodeHeadersOf(request: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

/** The body a write carries; a read's is never consumed. */
async function bodyOf(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

/**
 * One Node request as the Fetch request the handler reads. The URL keeps the
 * client's Host authority, because the same-origin proof compares the Origin
 * against it.
 */
async function fetchRequestOf(request: IncomingMessage): Promise<Request> {
  const headers = nodeHeadersOf(request);
  const method = request.method ?? 'GET';
  const init: RequestInit = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    const body = await bodyOf(request);
    // A plain Uint8Array over a fresh ArrayBuffer: Node's Buffer carries a
    // generic backing store the Fetch BodyInit union does not admit.
    if (body !== undefined) init.body = Uint8Array.from(body);
  }
  return new Request(`http://${headers['host'] ?? 'localhost'}${request.url ?? '/'}`, init);
}

/** Answer the node response from the Fetch response; HEAD carries no body. */
async function answerNode(response: ServerResponse, method: string | undefined,
  answer: Response): Promise<void> {
  const headers: Record<string, string> = {};
  answer.headers.forEach((value, name) => { headers[name] = value; });
  response.writeHead(answer.status, headers);
  if (method === 'HEAD') {
    response.end();
    return;
  }
  response.end(Buffer.from(await answer.arrayBuffer()));
}

/**
 * The handler the host calls for every method on the path. A request the Fetch
 * layer cannot represent (a forbidden method, a client that dropped its body)
 * still gets a typed JSON answer, never a throw into the host's router.
 */
function policyRouteHandler(host: PolicyRouteHost,
  reporter?: PolicyRouteReporter): (request: IncomingMessage,
  response: ServerResponse) => Promise<void> {
  return async (request, response) => {
    try {
      const answered = await handlePolicyRequest(host, await fetchRequestOf(request), reporter);
      await answerNode(response, request.method, answered);
    } catch {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      try {
        await answerNode(response, request.method, errorResponse('the request could not be read'));
      } catch { /* the client is gone */ }
    }
  };
}

/**
 * Register the route when the host has a webserver. Returns the disposer, or
 * `null` when the host offers no registrar; the caller stays silent on `null`
 * because a profile without a browser is not an error. A registrar that throws
 * is named through the reporter (ISSUE-958) instead of reading as a host with
 * no web server.
 */
export function registerPolicyRoute(webServer: unknown, host: PolicyRouteHost,
  reporter?: PolicyRouteReporter): (() => void) | null {
  if (typeof webServer !== 'object' || webServer === null) return null;
  const register = (webServer as { register?: unknown }).register;
  if (typeof register !== 'function') return null;
  try {
    const dispose: unknown = (register as (this: unknown, route: {
      kind: 'prefix';
      path: string;
      handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
    }) => unknown).call(webServer, {
      kind: 'prefix',
      path: POLICY_ROUTE_PATH,
      handler: policyRouteHandler(host, reporter),
    });
    return typeof dispose === 'function' ? dispose as () => void : () => {};
  } catch (error) {
    const reason = messageOf(error);
    try { reporter?.warn(`endpoint registration failed for ${POLICY_ROUTE_PATH}: ${reason}`); }
    catch { /* logging only */ }
    try { reporter?.journal({ route: POLICY_ROUTE_PATH, reason }); }
    catch { /* a sink must never alter outcomes */ }
    return null;
  }
}
