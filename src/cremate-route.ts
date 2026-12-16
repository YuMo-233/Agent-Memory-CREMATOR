import type { IncomingMessage, ServerResponse } from 'node:http';
import { hasSameOriginProof } from './policy-route.js';

export const CREMATE_ROUTE_PATH = '/cremator/cremate';

export const CREMATE_ROUTE_NO_SESSION = 'No live session found for cremate.';

export const CREMATE_ROUTE_UNRESOLVED =
  'The host did not resolve the cremation command for this session.';

export interface CremateRouteHost {
  agentFor(sessionId: string): unknown;
  execute(agent: unknown, line: string, signal: AbortSignal): Promise<unknown>;
}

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

function answer(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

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

function headersOf(request: IncomingMessage): { get(name: string): string | null } {
  return {
    get(name: string): string | null {
      const value = request.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

export async function handleCremateRequest(host: CremateRouteHost,
  request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST') {
    answer(response, 405, { ok: false, error: 'method not allowed' });
    return;
  }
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
          } catch {  }
        }
      },
    });
    return typeof dispose === 'function' ? dispose as () => void : () => {};
  } catch (error) {
    const reason = messageOf(error);
    try { reporter?.warn(`endpoint registration failed for ${CREMATE_ROUTE_PATH}: ${reason}`); }
    catch {  }
    try { reporter?.journal({ route: CREMATE_ROUTE_PATH, reason }); }
    catch {  }
    return null;
  }
}
