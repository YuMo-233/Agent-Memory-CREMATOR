import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshMountContext } from '../src/plugin.js';
import { createRacoonsPlugin } from '../src/plugin.js';
import { CREMATE_ROUTE_NO_SESSION, CREMATE_ROUTE_PATH } from '../src/cremate-route.js';

const SITE = '127.0.0.1:3080';

interface StubRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler?: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
}

class StubWebServer {
  readonly routes = new Map<string, StubRoute>();
  register(route: StubRoute): () => void {
    const key = `${route.kind} ${route.path}`;
    if (this.routes.has(key)) throw new Error(`duplicate route ${key}`);
    this.routes.set(key, route);
    return () => { this.routes.delete(key); };
  }
}

interface CommandCall {
  readonly agent: unknown;
  readonly line: string;
  readonly attachments: readonly unknown[];
  readonly signal: AbortSignal;
}

interface RouteHost {
  readonly ctx: DshMountContext;
  close(): Promise<void>;
}

function routeHost(server: StubWebServer, options: {
  agents: Map<string, unknown>;
  calls: CommandCall[];
  execution: unknown;
}): RouteHost {
  const cleanups: (() => unknown)[] = [];
  const scoped = {
    get: (name: string) => name === 'webServer' ? server : undefined,
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
  } as unknown as DshMountContext;
  const ctx = {
    logger: { warn: () => {} },
    on: () => () => {},
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
    inject: (_deps: readonly string[], callback: (ctx: DshMountContext) => unknown) => {
      callback(scoped);
      return () => {};
    },
    commands: {
      register: () => () => {},
      execute: (agent: unknown, line: string, attachments: readonly unknown[],
        signal: AbortSignal) => {
        options.calls.push({ agent, line, attachments, signal });
        return Promise.resolve(options.execution);
      },
    },
    agents: { get: (id: string) => options.agents.get(id) },
  } as unknown as DshMountContext;
  return {
    ctx,
    close: async () => {
      for (const disposer of [...cleanups].reverse()) await disposer();
      cleanups.length = 0;
    },
  };
}

function nodeRequest(method: string, url: string, headers: Record<string, string>,
  body?: string): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(body)];
  const request = {
    method, url, headers,
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
  return request as unknown as IncomingMessage;
}

function nodeResponse(): { response: ServerResponse; answer: { status: number; body: string } } {
  const answer = { status: 0, body: '' };
  const response = {
    writeHead(status: number) { answer.status = status; return response; },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') answer.body += chunk;
      else if (chunk instanceof Uint8Array) answer.body += Buffer.from(chunk).toString('utf8');
    },
    destroy() {  },
    setHeader() {  },
  } as unknown as ServerResponse;
  return { response, answer };
}

function sameOrigin(): Record<string, string> {
  return { host: SITE, origin: `http://${SITE}`, 'content-type': 'application/json' };
}

function cremateHandler(server: StubWebServer):
  (request: IncomingMessage, response: ServerResponse) => void | Promise<void> {
  const route = server.routes.get(`prefix ${CREMATE_ROUTE_PATH}`);
  assert.ok(route !== undefined, 'the cremate route is registered');
  const handler = route.handler;
  assert.ok(handler !== undefined, 'the cremate route is handler-shaped');
  return handler;
}

test('ADR-0132: the route runs the rung line against the live agent ctx.agents names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-dsh-cremate-route-'));
  const server = new StubWebServer();
  const calls: CommandCall[] = [];
  const execution = { commandId: 'command-1', result: { kind: 'success', text: 'queued' } };
  const subagent = { session: { id: 'subagent-7' }, followup: () => {} };
  const host = routeHost(server, {
    agents: new Map([['subagent-7', subagent]]),
    calls,
    execution,
  });
  try {
    await createRacoonsPlugin({ storage: { root: join(dir, 'racoons') } }).apply(host.ctx, {});
    const handler = cremateHandler(server);

    const tier2 = nodeResponse();
    await handler(nodeRequest('POST', CREMATE_ROUTE_PATH, sameOrigin(),
      JSON.stringify({ sessionId: 'subagent-7', tier: 't2' })), tier2.response);
    assert.equal(tier2.answer.status, 200, 'a live agent answers 200');
    assert.deepEqual(JSON.parse(tier2.answer.body), { ok: true, value: execution },
      'the answer is the host command execution, wrapped in ok/value');
    assert.equal(calls.length, 1, 'the command line ran once');
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.agent, subagent,
      'the exact live Agent the registry returned is the one the line runs against');
    assert.equal(call.line, '/cremate-t2', 'the tier-2 press runs the tier-2 command');
    assert.deepEqual(call.attachments, [], 'a press carries no submitted attachment');
    assert.ok(call.signal instanceof AbortSignal, 'the line gets a real cancellation signal');

    const tier1 = nodeResponse();
    await handler(nodeRequest('POST', CREMATE_ROUTE_PATH, sameOrigin(),
      JSON.stringify({ sessionId: 'subagent-7', tier: 't1' })), tier1.response);
    assert.equal(tier1.answer.status, 200);
    assert.equal(calls[1]?.line, '/cremate', 'the tier-1 press runs the tier-1 command');
    assert.equal(calls[1]?.agent, subagent, 'the same live Agent serves the second press');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ADR-0132: a session id with no live agent answers 404 and runs nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-dsh-cremate-missing-'));
  const server = new StubWebServer();
  const calls: CommandCall[] = [];
  const host = routeHost(server, { agents: new Map(), calls, execution: { commandId: 'c' } });
  try {
    await createRacoonsPlugin({ storage: { root: join(dir, 'racoons') } }).apply(host.ctx, {});
    const handler = cremateHandler(server);
    const { response, answer } = nodeResponse();
    await handler(nodeRequest('POST', CREMATE_ROUTE_PATH, sameOrigin(),
      JSON.stringify({ sessionId: 'ghost-session', tier: 't1' })), response);
    assert.equal(answer.status, 404, 'a session id with no live agent is a 404');
    assert.deepEqual(JSON.parse(answer.body),
      { ok: false, error: CREMATE_ROUTE_NO_SESSION },
      'the refusal names the missing live session');
    assert.equal(calls.length, 0, 'no command line runs without a live agent');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ADR-0132: the route refuses a foreign Origin and accepts an absent one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-dsh-cremate-origin-'));
  const server = new StubWebServer();
  const calls: CommandCall[] = [];
  const host = routeHost(server, {
    agents: new Map([['subagent-7', { session: { id: 'subagent-7' } }]]),
    calls,
    execution: { commandId: 'c' },
  });
  try {
    await createRacoonsPlugin({ storage: { root: join(dir, 'racoons') } }).apply(host.ctx, {});
    const handler = cremateHandler(server);
    const { response, answer } = nodeResponse();
    await handler(nodeRequest('POST', CREMATE_ROUTE_PATH,
      { host: SITE, origin: 'http://evil.example', 'content-type': 'application/json' },
      JSON.stringify({ sessionId: 'subagent-7', tier: 't1' })), response);
    assert.equal(answer.status, 403, 'a foreign Origin is refused');
    const missing = nodeResponse();
    await handler(nodeRequest('POST', CREMATE_ROUTE_PATH,
      { host: SITE, 'content-type': 'application/json' },
      JSON.stringify({ sessionId: 'subagent-7', tier: 't1' })), missing.response);
    assert.equal(missing.answer.status, 200, 'an absent Origin (DSH desktop shell) is accepted');
    assert.equal(calls.length, 1, 'the accepted write runs the command');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

runSuite(import.meta.url);

