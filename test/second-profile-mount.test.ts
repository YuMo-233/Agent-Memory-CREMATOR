
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshMountContext, RacoonsPluginConfig } from '../src/plugin.js';
import { createRacoonsPlugin } from '../src/plugin.js';
import { POLICY_ROUTE_PATH } from '../src/policy-route.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-dsh-profile-'));
}

interface StubRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler?: (request: IncomingMessage, response: ServerResponse,
    peer?: unknown) => void | Promise<void>;
  resource?: (request: Request) => Promise<Response> | Response;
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

interface ProfileHost {
  readonly ctx: DshMountContext;
  close(): Promise<void>;
}

function profileHost(server: StubWebServer, name: string): ProfileHost {
  const cleanups: (() => unknown)[] = [];
  const scoped = {
    get: (key: string) => key === 'webServer' ? server : undefined,
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
  } as unknown as DshMountContext;
  const ctx = {
    logger: { warn: () => {} },
    get: (key: string) => key === 'profileContext'
      ? { name, dir: `profiles/${name}` } : undefined,
    on: () => () => {},
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
    inject: (_deps: readonly string[], callback: (ctx: DshMountContext) => unknown) => {
      callback(scoped);
      return () => {};
    },
  } as unknown as DshMountContext;
  return {
    ctx,
    close: async () => {
      for (const disposer of [...cleanups].reverse()) await disposer();
      cleanups.length = 0;
    },
  };
}

async function defaultsOf(server: StubWebServer): Promise<Record<string, unknown>> {
  const route = server.routes.get(`prefix ${POLICY_ROUTE_PATH}`);
  assert.ok(route !== undefined, 'the policy route is registered');
  const handler = route.handler;
  assert.ok(handler !== undefined, 'the policy route is handler-shaped');
  const answer = { status: 0, body: '' };
  const response = {
    writeHead(status: number) { answer.status = status; return response; },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') answer.body += chunk;
      else if (chunk instanceof Uint8Array) answer.body += Buffer.from(chunk).toString('utf8');
    },
    destroy() {},
    setHeader() {},
  } as unknown as ServerResponse;
  const request = { method: 'GET', url: '/cremator/policy?defaults=1',
    headers: { host: '127.0.0.1:3080' },
    async *[Symbol.asyncIterator]() {  } } as unknown as IncomingMessage;
  await handler(request, response);
  assert.equal(answer.status, 200);
  return JSON.parse(answer.body) as Record<string, unknown>;
}

test('ISSUE-1378: a second profile on one root mounts on its own and shows its own settings', async () => {
  const dir = scratch();
  const firstServer = new StubWebServer();
  const secondServer = new StubWebServer();
  const lines: Record<string, unknown>[] = [];
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') },
    journal: line => { lines.push(line as Record<string, unknown>); } });
  const first = profileHost(firstServer, 'profile-a');
  const second = profileHost(secondServer, 'profile-b');
  try {
    const firstRow = { contextWindowTokens: 100_000,
      sessionDefaults: { t1Percent: 10 } } as unknown as RacoonsPluginConfig;
    const secondRow = { contextWindowTokens: 200_000,
      sessionDefaults: { t1Percent: 40 } } as unknown as RacoonsPluginConfig;
    await plugin.apply(first.ctx, firstRow);
    await plugin.apply(second.ctx, secondRow);
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 2,
      'one mount per profile, not one mount shared by both');
    assert.equal(lines.filter(line => line['kind'] === 'mount-shared').length, 0,
      "the second profile does not join the first profile's mount");
    const mine = await defaultsOf(secondServer);
    assert.equal(mine['windowTokens'], 200_000,
      "the second profile reads its own window, never the first profile's");
    assert.deepEqual(mine['allSessions'], { t1Percent: 40 },
      'the second profile reads its own saved defaults');
    const other = await defaultsOf(firstServer);
    assert.equal(other['windowTokens'], 100_000, 'the first profile keeps its own window');
    assert.deepEqual(other['allSessions'], { t1Percent: 10 },
      'the first profile keeps its own saved defaults');
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

runSuite('test/second-profile-mount.test.ts');

