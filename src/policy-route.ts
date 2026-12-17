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
import { t1TargetOf } from './host-point.js';

export const POLICY_ROUTE_PATH = '/cremator/policy';

export function windowSourceOf(configuredWindow: number | null,
  inForceWindow: number | null): 'config' | 'host-model-info' | null {
  if (configuredWindow !== null) return 'config';
  return inForceWindow === null ? null : 'host-model-info';
}

export interface PolicyTriggerView {
  readonly rebuildBaseline: boolean;
  readonly baselineTokens: number | null;
  readonly thresholdTokens: number | null;
  readonly hostPointTokens: number | null;
  readonly hostPointSource: 'host' | 'documented-defaults';
  readonly reservedCompletionTokens?: number;
  readonly rearmAt: number | null;
  readonly rearmCapped: boolean;
  readonly foldArmed?: boolean;
  readonly foldAtTokens?: number | null;
  readonly foldAtSource?: 'compaction-point' | 'next-t1-point';
  readonly stoodDown?: boolean;
  readonly stoodDownAtTokens?: number | null;
  readonly automaticTriggerOff?: boolean;
  readonly windowKnown?: boolean;
  readonly defaultWindowTokens?: number;
}

export interface PolicyRouteSession {
  readonly windowTokens: number | null;
  readonly windowProvider?: string | null;
  readonly windowModel?: string | null;
  triggerView?(): PolicyTriggerView | null;
}

export interface PolicyRouteHost {
  readonly sessions: ReadonlyMap<string, PolicyRouteSession>;
  readonly storageRoot: string | null;
  readonly configWindowTokens: number | null;
  readonly tiered: boolean;
  readonly config: SessionPolicyConfigView;
  resolveWindowTokens?(sessionId: string): Promise<number | null>;
  readPolicy(sessionId: string): SessionPolicy;
  readPolicyForWindow?(sessionId: string, windowTokens: number | null): SessionPolicy;
  settingsResets?(sessionId: string, consume: boolean): readonly string[];
  savePolicy(sessionId: string, policy: SessionPolicy | null): void;
  readDefaults?(): SessionDefaults;
  applyPolicyNow?(sessionId: string): void;
  saveDefaults?(defaults: StoredSessionDefaults): Promise<void>;
  repairDefaults?(): Promise<readonly string[]>;
  readModelSettings?(): ModelSettings;
  modelKeys?(): Promise<readonly string[]>;
  readModelKeys?(): readonly string[];
  parentSessionOf?(sessionId: string): string | null;
  saveModelSettings?(settings: ModelSettings): Promise<void>;
}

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

export interface SameOriginHeaders {
  readonly headers: { get(name: string): string | null };
}

function authorityUrl(host: string, scheme: 'http:' | 'https:'): URL | null {
  let url: URL;
  try {
    url = new URL(`${scheme}//${host}`);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  return url;
}

export function hasSameOriginProof(request: SameOriginHeaders): boolean {
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (host === null) return false;
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  // The DSH desktop shell checks Origin, then strips it before forwarding. DSH's own
  // fence accepts an absent Origin; the Host allowlist is enforced at webserver/authorize.
  if (origin === null) return authorityUrl(host, 'http:') !== null;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const scheme = originUrl.protocol === 'https:' ? 'https:'
    : originUrl.protocol === 'http:' ? 'http:' : null;
  if (scheme === null) return false;
  const hostUrl = authorityUrl(host, scheme);
  return hostUrl !== null && originUrl.host === hostUrl.host;
}

const POLICY_WRITE_CLOCK = { nowMs: () => Date.now() };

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
  if (lock.error instanceof SessionPolicyError) {
    if (lock.error instanceof SessionPolicyFileUnreadable) {
      try { warn?.(messageOf(lock.error)); } catch {  }
    }
    return errorResponse(messageOf(lock.error));
  }
  return errorResponse(`refusing to write policy.json without the backup's cross-process lock: `
    + messageOf(lock.error), 500);
}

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

function coldTriggerViewOf(host: PolicyRouteHost, policy: SessionPolicy,
  windowTokens: number | null, defaultsInForce: SessionDefaults,
  bar: number | null): PolicyTriggerView | null {
  if (!host.tiered) return null;
  const thresholdTokens = bar ?? t1BarTokensOf(policy, windowTokens, host.config, defaultsInForce);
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
  if (host.readPolicyForWindow !== undefined && host.storageRoot !== null) {
    policy = host.readPolicyForWindow(sessionId, windowTokens);
  }
  const record = host.readModelSettings?.() ?? EMPTY_MODEL_SETTINGS;
  const modelKey = modelKeyOf(entry);
  const parentId = inheritedParentOf(host, sessionId, record);
  const source = parentId === null ? 'session' as const : 'parent' as const;
  const sourceSession = parentId === null ? entry : host.sessions.get(parentId);
  const sourcePolicy = parentId === null || host.storageRoot === null
    ? (parentId === null ? policy : {}) : host.readPolicy(parentId);
  const sourceModelKey = modelKeyOf(sourceSession);
  const sourceEntry = modelEntryOf(record, sourceModelKey);
  const sizeRefused = sourceEntry !== null && sourceEntry.t1Percent === undefined
    && sourceEntry.t1Tokens !== undefined && windowTokens !== null
    && sourceEntry.t1Tokens > windowTokens
    && sourcePolicy.t1TriggerRatio === undefined
    && sourcePolicy.pruneThresholdTokens === undefined;
  const layers = settingsLayersOf(sourcePolicy, sourceEntry, sizeRefused);
  const entryHasSize = sourceEntry !== null
    && (sourceEntry.t1Percent !== undefined || sourceEntry.t1Tokens !== undefined);
  const entryInForce = entryHasSize && sourcePolicy.t1TriggerRatio === undefined
    && sourcePolicy.pruneThresholdTokens === undefined;
  const resolvedOverride = triggerOverridesOf(sourcePolicy, windowTokens, defaultsInForce,
    sourceEntry);
  const resolvedTokens = entryInForce ? resolvedOverride.t1Tokens : null;
  const barPolicy = source === 'parent' ? sourcePolicy : policy;
  const todayBar = t1BarTokensOf(barPolicy, windowTokens, host.config, defaultsInForce);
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
  const trigger = entry?.triggerView?.() ?? coldTriggerViewOf(host, barPolicy, windowTokens,
    defaultsInForce, sliderBar);
  return {
    sessionId,
    windowTokens,
    t1BarTokens: sliderBar,
    tiered: host.tiered,
    policy: source === 'parent' ? {} : policy,
    effective: sliderEffective,
    allSessions: storedDefaultsOf(defaultsInForce),
    defaults: SESSION_POLICY_DEFAULTS,
    trigger,
    rearmAt: trigger?.rearmAt ?? null,
    modelSettings: record,
    modelKeys: await modelKeysOf(host, listModels),
    modelKey,
    settingsSource: source,
    settingsLayer: layers.layer,
    settingsStatus: settingsStatusOf(source, layers, sizeRefused),
    resets: host.settingsResets?.(sessionId, listModels) ?? [],
  };
}

function modelKeyOf(session: PolicyRouteSession | undefined): string | null {
  if (session === undefined) return null;
  const provider = session.windowProvider ?? null;
  const model = session.windowModel ?? null;
  return provider === null || model === null ? null : `${provider}/${model}`;
}

async function modelKeysOf(host: PolicyRouteHost,
  list: boolean): Promise<readonly string[]> {
  if (list && host.modelKeys !== undefined) {
    try {
      const keys = await host.modelKeys();
      return keys;
    } catch {  }
  }
  return host.readModelKeys?.() ?? [];
}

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

function listWords(values: readonly string[]): string {
  if (values.length <= 1) return values.join('');
  return `${values.slice(0, -1).join(', ')} and ${values[values.length - 1] ?? ''}`;
}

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
  return refused ? `${text}, the model entry's T1 size refused: above the window` : text;
}

async function defaultsView(host: PolicyRouteHost, listModels = false): Promise<unknown> {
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
    modelSettings: host.readModelSettings?.() ?? EMPTY_MODEL_SETTINGS,
    modelKeys: await modelKeysOf(host, listModels),
    resets,
  };
}

function openRequested(request: Request): boolean {
  try {
    return new URL(request.url).searchParams.get('open') === '1';
  } catch {
    return false;
  }
}

function defaultsRequested(request: Request): boolean {
  if (sessionIdOf(request) !== null) return false;
  try {
    return new URL(request.url).searchParams.get('defaults') === '1';
  } catch {
    return false;
  }
}

function t1BarTokensOf(policy: SessionPolicy, windowTokens: number | null,
  config: SessionPolicyConfigView,
  defaults: SessionDefaults = EMPTY_SESSION_DEFAULTS): number | null {
  if (windowTokens === null) return null;
  if (policy.t1TriggerRatio !== undefined) return null;
  if (policy.pruneThresholdTokens === undefined && defaults.t1TriggerRatio !== undefined) {
    return Math.max(1, Math.round(windowTokens * defaults.t1TriggerRatio));
  }
  return policy.pruneThresholdTokens ?? config.pruneThresholdTokens
    ?? Math.max(1, Math.round(windowTokens * 0.5));
}

export async function handlePolicyRequest(host: PolicyRouteHost,
  request: Request, reporter?: PolicyRouteReporter): Promise<Response> {
  if (request.method === 'GET') {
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
    if (Object.keys(beforeDefaults).length > 0) applyRulesToLive(host, null);
    return jsonResponse(await defaultsView(host));
  }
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
    if (!isDeepStrictEqual(beforeModelSettings, record)) applyRulesToLive(host, null);
    if (sessionId === null) return jsonResponse(await defaultsView(host, true));
    return jsonResponse(await policyView(host, sessionId, true));
  }
  if (sessionId === null) return errorResponse('session is required');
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
      if (!isEmptySessionPolicy(beforePolicy)) applyRulesToLive(host, sessionId);
      return jsonResponse(await policyView(host, sessionId));
    }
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
      const t1Unresolved = values.t1Percent === undefined;
      const saved = t1Unresolved ? { ...beforeDefaults, ...values } : values;
      try {
        await save(saved);
      } catch (error) {
        return errorResponse(messageOf(error));
      }
      if (!isDeepStrictEqual(beforeDefaults, saved)) applyRulesToLive(host, null);
      const view = await policyView(host, sessionId) as Record<string, unknown>;
      return jsonResponse({
        ...view,
        savedAsDefault: saved,
        ...(t1Unresolved ? { savedAsDefaultStatus:
          'Saved as all sessions default, except T1: this session sets an absolute T1 bar and '
            + 'its context window is unknown, so no percent was resolved and the existing T1 '
            + 'default is unchanged' } : {}),
      });
    }
    const patch = validateSessionPolicy(body, await windowOf(host, sessionId));
    const refused = await writeUnderSessionLock(storageRoot, sessionId, () => {
      const stored = host.readPolicy(sessionId);
      const merged = mergeSessionPolicy(stored, patch);
      if (isEmptySessionPolicy(merged)) host.savePolicy(sessionId, null);
      else host.savePolicy(sessionId, merged);
    }, message => reporter?.warn(message));
    if (refused !== null) return refused;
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

function nodeHeadersOf(request: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

async function bodyOf(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

async function fetchRequestOf(request: IncomingMessage): Promise<Request> {
  const headers = nodeHeadersOf(request);
  const method = request.method ?? 'GET';
  const init: RequestInit = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    const body = await bodyOf(request);
    if (body !== undefined) init.body = Uint8Array.from(body);
  }
  return new Request(`http://${headers['host'] ?? 'localhost'}${request.url ?? '/'}`, init);
}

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
      } catch {  }
    }
  };
}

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
    catch {  }
    try { reporter?.journal({ route: POLICY_ROUTE_PATH, reason }); }
    catch {  }
    return null;
  }
}
