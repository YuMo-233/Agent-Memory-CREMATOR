/**
 * Same-origin write surface for the popover's manual presses (ADR-0132).
 *
 * A command handler runs outside an agent turn, so a press whose chat already
 * has a turn open never reaches the command seam. The route is the third road
 * such a press holds: it resolves the live agent the named session id belongs
 * to and runs the same `/cremate` (or `/cremate-t2`) line the command seam
 * would, so the marker turn the command queues is opened in that chat. The
 * answer is the host's settled command execution (`{ commandId, result }`),
 * which names a refusal the command card already worded. A session id with no
 * live agent answers 404 and runs nothing.
 *
 * `POST /cremator/cremate` with `{ "sessionId": "<id>", "tier": "t1" | "t2" }`.
 * The rung defaults to `t1`; any other tier value is refused by name. The
 * write carries the same same-origin proof `/cremator/policy` requires.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hasSameOriginProof } from './policy-route.js';

export const CREMATE_ROUTE_PATH = '/cremator/cremate';

/** The refusal a session id with no live agent answers (HTTP 404). */
export const CREMATE_ROUTE_NO_SESSION = 'No live session found for cremate.';

/** The refusal when the host resolved no command for the line (HTTP 500). */
export const CREMATE_ROUTE_UNRESOLVED =
  'The host did not resolve the cremation command for this session.';

/** The live-agent lookup and command seam the route runs on. */
export interface CremateRouteHost {
  /** The live agent a session id names, or undefined when none is live. */
  agentFor(sessionId: string): unknown;
  /**
   * Run one slash-command line against that exact agent, the way the host's
   * command seam does. Resolves to the host's command execution, or undefined
   * when the line did not resolve.
   */
  execute(agent: unknown, line: string, signal: AbortSignal): Promise<unknown>;
}

/** Where a failed registration goes: one warn line and one journal line. */
export interface CremateRouteReporter {
  warn(message: string): void;
  journal(fields: Record<string, unknown>): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One JSON answer: a failure carries `ok: false` and the reason, never a throw. */
function answer(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

/** The body a press carries as text; a read error is an empty body here. */
async function bodyTextOf(request: IncomingMessage): Promise<string | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  }
}

/** The Node request's headers as the same-origin check reads them. */
function headersOf(request: IncomingMessage): { get(name: string): string | null } {
  return {
    get(name: string): string | null {
      const value = request.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

/**
 * Answer one press. Every failure is a typed JSON answer with `ok: false`, so
 * the page can tell a refusal from a host that never answered; nothing here
 * throws into the host's router.
 */
export async function handleCremateRequest(host: CremateRouteHost,
  request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST') {
    answer(response, 405, { ok: false, error: 'method not allowed' });
    return;
  }
  // A press starts work, so it is refused for every reason a page could fire
  // it from another origin; the check comes before the body and the agent.
  if (!hasSameOriginProof({ headers: headersOf(request) })) {
    answer(response, 403, { ok: false, error: 'a write needs a same-origin Origin header' });
    return;
  }
  const text = await bodyTextOf(request);
  if (text === null) {
    answer(response, 400, { ok: false, error: 'the request body could not be read' });
    return;
  }
  let body: unknown;
  try { body = JSON.parse(text); }
  catch {
    answer(response, 400, { ok: false, error: 'the request body is not valid JSON' });
    return;
  }
  if (!isRecord(body)) {
    answer(response, 400, { ok: false, error: 'the request body must be a JSON object' });
    return;
  }
  const sessionId = body['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    answer(response, 400, { ok: false, error: 'sessionId is required' });
    return;
  }
  const tier = body['tier'];
  if (tier !== undefined && tier !== 't1' && tier !== 't2') {
    answer(response, 400, { ok: false, error: 'tier must be "t1" or "t2"' });
    return;
  }
  const agent = host.agentFor(sessionId);
  if (agent === undefined || agent === null) {
    answer(response, 404, { ok: false, error: CREMATE_ROUTE_NO_SESSION });
    return;
  }
  let execution: unknown;
  try {
    // The rung's own registered command. A route has no host-owned request
    // signal, so the line gets one it cannot abort; the mount's own request
    // bookkeeping still reports the pass's outcome through the execution.
    execution = await host.execute(agent,
      tier === 't2' ? '/cremate-t2' : '/cremate', new AbortController().signal);
  } catch (error) {
    answer(response, 500, { ok: false, error: messageOf(error) });
    return;
  }
  if (execution === undefined) {
    answer(response, 500, { ok: false, error: CREMATE_ROUTE_UNRESOLVED });
    return;
  }
  answer(response, 200, { ok: true, value: execution });
}

/**
 * Register the route when the host has a webserver. Returns the disposer, or
 * `null` when the host offers no registrar; the caller stays silent on `null`
 * because a profile without a browser is not an error. A registrar that throws
 * is named through the reporter instead of reading as a host with no web
 * server.
 */
export function registerCremateRoute(webServer: unknown, host: CremateRouteHost,
  reporter?: CremateRouteReporter): (() => void) | null {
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
      path: CREMATE_ROUTE_PATH,
      handler: async (request, response) => {
        try {
          await handleCremateRequest(host, request, response);
        } catch (error) {
          if (response.headersSent) {
            response.destroy();
            return;
          }
          try {
            answer(response, 500, { ok: false, error: messageOf(error) });
          } catch { /* the client is gone */ }
        }
      },
    });
    return typeof dispose === 'function' ? dispose as () => void : () => {};
  } catch (error) {
    const reason = messageOf(error);
    try { reporter?.warn(`endpoint registration failed for ${CREMATE_ROUTE_PATH}: ${reason}`); }
    catch { /* logging only */ }
    try { reporter?.journal({ route: CREMATE_ROUTE_PATH, reason }); }
    catch { /* a sink must never alter outcomes */ }
    return null;
  }
}
