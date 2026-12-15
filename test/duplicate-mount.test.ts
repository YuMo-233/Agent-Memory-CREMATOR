
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshMountContext } from '../src/plugin.js';
import { createRacoonsPlugin } from '../src/plugin.js';
import { joinMountRecords } from '../src/mount-records.js';
import { CREMATED_ROUTE_PATH } from '../src/cremated-route.js';
import { CREMATE_ROUTE_PATH } from '../src/cremate-route.js';
import { POLICY_ROUTE_PATH } from '../src/policy-route.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-dsh-duplicate-'));
}

interface FakeHost {
  readonly ctx: DshMountContext;
  close(): Promise<void>;
}

function fakeHost(): FakeHost {
  const cleanups: (() => unknown)[] = [];
  const ctx = {
    logger: { warn: () => {} },
    on: () => () => {},
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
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

type Line = Record<string, unknown> & { kind: string };

function journalLines(sink: Line[]): (line: unknown) => void {
  return (line) => { sink.push(line as Line); };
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

class CollidingWebServer extends StubWebServer {
  readonly failPath: string;
  constructor(failPath: string) {
    super();
    this.failPath = failPath;
  }
  register(route: StubRoute): () => void {
    if (route.path === this.failPath) {
      throw new Error(`duplicate route ${route.kind} ${route.path}`);
    }
    return super.register(route);
  }
}

class StubToolHost {
  readonly tools = new Map<string, { name: string }>();
  register(tool: { name: string }): () => void {
    if (this.tools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
    this.tools.set(tool.name, tool);
    return () => { this.tools.delete(tool.name); };
  }
}

interface ToolHost {
  readonly ctx: DshMountContext;
  openTools(): void;
  close(): Promise<void>;
}

function toolHost(registry: StubToolHost, available = true, warnings?: string[]): ToolHost {
  const cleanups: (() => unknown)[] = [];
  const deferred: ((scope: DshMountContext) => unknown)[] = [];
  let live = available;
  const effect = (register: () => unknown) => {
    const disposer = register();
    if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
  };
  const scope = () => ({
    get: (name: string) => name === 'tools' && live ? registry : undefined,
    effect,
  }) as unknown as DshMountContext;
  const ctx = {
    logger: { warn: (message: string) => { warnings?.push(message); } },
    on: () => () => {},
    effect,
    get: (name: string) => name === 'tools' && live ? registry : undefined,
    inject: (deps: readonly string[], callback: (scope: DshMountContext) => unknown) => {
      if (deps.includes('tools')) deferred.push(callback);
      return () => {};
    },
  } as unknown as DshMountContext;
  return {
    ctx,
    openTools: () => {
      live = true;
      for (const callback of deferred.splice(0)) {
        const disposer = callback(scope());
        if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
      }
    },
    close: async () => {
      for (const disposer of [...cleanups].reverse()) await disposer();
      cleanups.length = 0;
    },
  };
}

function webHost(server: StubWebServer, warnings?: string[]): FakeHost {
  const cleanups: (() => unknown)[] = [];
  const scoped = {
    get: (name: string) => name === 'webServer' ? server : undefined,
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
  } as unknown as DshMountContext;
  const ctx = {
    logger: { warn: (message: string) => { warnings?.push(message); } },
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

function nodeRequest(method: string, url: string, headers: Record<string, string>): IncomingMessage {
  const request = { method, url, headers, async *[Symbol.asyncIterator]() {  } };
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

async function servePolicy(server: StubWebServer): Promise<number> {
  const route = server.routes.get(`prefix ${POLICY_ROUTE_PATH}`);
  assert.ok(route !== undefined, 'the policy route is registered');
  const handler = route.handler;
  assert.ok(handler !== undefined, 'the policy route is handler-shaped');
  const { response, answer } = nodeResponse();
  await handler(nodeRequest('GET', '/cremator/policy?session=s1',
    { host: '127.0.0.1:3080' }), response);
  return answer.status;
}

async function serveCremated(server: StubWebServer): Promise<number> {
  const route = server.routes.get(`prefix ${CREMATED_ROUTE_PATH}`);
  assert.ok(route !== undefined, 'the counter route is registered');
  const resource = route.resource;
  assert.ok(resource !== undefined, 'the counter route is resource-shaped');
  return (await resource(new Request('http://127.0.0.1:3080/cremator/cremated?session=s1'))).status;
}

function routeKeys(): string[] {
  return [`prefix ${CREMATED_ROUTE_PATH}`, `prefix ${CREMATE_ROUTE_PATH}`,
    `prefix ${POLICY_ROUTE_PATH}`].sort();
}

test('ISSUE-577: a second apply joins the live mount — one mount, one ledger — '
  + 'and the last release closes it', async () => {
  const dir = scratch();
  const lines: Line[] = [];
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') },
    journal: journalLines(lines) });
  const first = fakeHost();
  const second = fakeHost();
  try {
    await plugin.apply(first.ctx, {});
    await plugin.apply(second.ctx, {});

    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 1,
      'one mount object, one ledger — the second apply did not build a second');
    const joined = lines.filter(line => line['kind'] === 'mount-shared');
    assert.equal(joined.length, 1, 'the join is journaled by name');
    assert.equal(joined[0]?.['status'], 'reused');
    assert.equal(joined[0]?.['scope'], 'process');
    assert.equal(joined[0]?.['shares'], 2, 'two holders now hold the one mount');

    await first.close();
    const third = fakeHost();
    await plugin.apply(third.ctx, {});
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 1,
      "the first holder's unload did not close the mount the second still uses");
    assert.equal(lines.filter(line => line['kind'] === 'mount-shared').at(-1)?.['shares'], 2,
      'the third apply joined the same live mount after the first departed');
    await third.close();
    await second.close();
    const fourth = fakeHost();
    await plugin.apply(fourth.ctx, {});
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 2,
      'after the last release a new apply mounts afresh');
    await fourth.close();
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-498: the same root with a differing knob joins, never a second mount', async () => {
  const dir = scratch();
  const root = join(dir, 'racoons');
  const lines: Line[] = [];
  const plugin = createRacoonsPlugin({ storage: { root }, journal: journalLines(lines) });
  const first = fakeHost();
  const second = fakeHost();
  try {
    await plugin.apply(first.ctx, {});
    await plugin.apply(second.ctx, { barBytes: 2_048, judgeTimeoutMs: 1_000 });
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 1,
      'a differing knob does not make a distinct mount on one root');
    assert.equal(lines.filter(line => line['kind'] === 'mount-shared').length, 1,
      'the differing-knob apply joined and said so');
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-498: one directory spelled two ways, or in another case, joins; '
  + 'a distinct root mounts on its own', async () => {
  const dir = scratch();
  const root = join(dir, 'racoons');
  mkdirSync(root, { recursive: true });
  const lines: Line[] = [];
  const first = createRacoonsPlugin({ storage: { root }, journal: journalLines(lines) });
  const host = fakeHost();
  const hosts: FakeHost[] = [];
  await first.apply(host.ctx, {});
  try {
    const variants = [root + sep, root + sep + '.', root + sep + 'sub' + sep + '..'];
    if (process.platform === 'win32') {
      variants.push(root + '.', root + ' ', '\\\\?\\' + root);
    }
    mkdirSync(join(dir, 'case-probe'));
    if (existsSync(join(dir, 'CASE-PROBE'))) variants.push(root.toUpperCase());
    for (const variant of variants) {
      const variantHost = fakeHost();
      hosts.push(variantHost);
      await createRacoonsPlugin({ storage: { root: variant },
        journal: journalLines(lines) }).apply(variantHost.ctx, {});
    }
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 1,
      'every spelling opens the same one mount and ledger');
    assert.equal(lines.filter(line => line['kind'] === 'mount-shared').length,
      variants.length, 'every spelling joined that mount');
    const otherHost = fakeHost();
    hosts.push(otherHost);
    await createRacoonsPlugin({ storage: { root: join(dir, 'other') },
      journal: journalLines(lines) }).apply(otherHost.ctx, {});
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 2,
      'a distinct root mounts on its own');
  } finally {
    for (const variantHost of hosts.reverse()) await variantHost.close();
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-498: a memory apply is not tracked, so two identical applies coexist', async () => {
  const lines: Line[] = [];
  const first = createRacoonsPlugin({ storage: { databasePath: ':memory:' },
    journal: journalLines(lines) });
  const second = createRacoonsPlugin({ storage: { databasePath: ':memory:' },
    journal: journalLines(lines) });
  const firstHost = fakeHost();
  const secondHost = fakeHost();
  try {
    await first.apply(firstHost.ctx, {});
    await second.apply(secondHost.ctx, {});
    assert.equal(lines.filter(line => line['kind'] === 'mounted').length, 2,
      'a memory root has no durable identity and is never joined');
  } finally {
    await firstHost.close();
    await secondHost.close();
  }
});

test('ISSUE-1085: a live pid keeps its record regardless of age', () => {
  const dir = scratch();
  const root = join(dir, 'racoons');
  try {
    const recordsDir = join(root, 'mounts');
    mkdirSync(recordsDir, { recursive: true });
    writeFileSync(join(recordsDir, 'old-live.json'),
      JSON.stringify({ pid: process.pid, atMs: Date.now() - 120_000, token: 'old-live' }), 'utf8');
    writeFileSync(join(recordsDir, 'dead.json'),
      JSON.stringify({ pid: 2_147_483_647, atMs: Date.now(), token: 'dead' }), 'utf8');
    joinMountRecords(root);
    const names = readdirSync(recordsDir);
    assert.equal(names.includes('old-live.json'), true,
      'a live pid keeps a record older than 60 s');
    assert.equal(names.includes('dead.json'), false,
      'a dead pid record is swept');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ISSUE-940: a joined mount keeps its web routes when the first holder unloads', async () => {
  const dir = scratch();
  const server = new StubWebServer();
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') } });
  const first = webHost(server);
  const second = webHost(server);
  try {
    await plugin.apply(first.ctx, {});
    await plugin.apply(second.ctx, {});
    assert.deepEqual([...server.routes.keys()].sort(), routeKeys(),
      'the first holder registered both routes once; the join did not collide');
    assert.equal(await servePolicy(server), 200,
      'the policy route answers while both holders are live');

    await first.close();
    assert.deepEqual([...server.routes.keys()].sort(), routeKeys(),
      "the first holder's unload took no route from the holder that remains");
    assert.equal(await servePolicy(server), 200,
      'the remaining holder still reads the policy route');
    assert.equal(await serveCremated(server), 200,
      'the remaining holder still reads the counter route');
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-1421: a joined apply\'s adopted window reaches a cold policy read', async () => {
  const dir = scratch();
  const server = new StubWebServer();
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') } });
  const first = webHost(server);
  const second = webHost(server);
  try {
    await plugin.apply(first.ctx, { contextWindowTokens: 500_000 });
    await plugin.apply(second.ctx, { contextWindowTokens: 200_000 });
    const route = server.routes.get(`prefix ${POLICY_ROUTE_PATH}`);
    assert.ok(route !== undefined, 'the policy route is registered');
    const handler = route.handler;
    assert.ok(handler !== undefined, 'the policy route is handler-shaped');
    const { response, answer } = nodeResponse();
    await handler(nodeRequest('GET', '/cremator/policy?session=cold',
      { host: '127.0.0.1:3080' }), response);
    assert.equal(answer.status, 200);
    const body = JSON.parse(answer.body) as Record<string, unknown>;
    assert.equal(body['windowTokens'], 200_000,
      'the route reads the window the joined apply adopted, not its registration copy');
    const effective = body['effective'] as Record<string, unknown>;
    assert.equal(effective['t1Tokens'], 100_000,
      'the effective count is a share of the adopted window');
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ISSUE-940: the last holder's unload removes the mount's web routes", async () => {
  const dir = scratch();
  const server = new StubWebServer();
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') } });
  const first = webHost(server);
  const second = webHost(server);
  try {
    await plugin.apply(first.ctx, {});
    await plugin.apply(second.ctx, {});
    assert.equal(server.routes.size, 3, 'every route is registered once for the mount');
    await first.close();
    assert.equal(server.routes.size, 3, "the first holder's unload leaves every route in place");
    await second.close();
    assert.equal(server.routes.size, 0, "the last holder's unload removes every route");
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-958: a route collision at mount is named once in the warn log and the journal', async () => {
  const dir = scratch();
  const lines: Line[] = [];
  const warnings: string[] = [];
  const server = new CollidingWebServer(POLICY_ROUTE_PATH);
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') },
    journal: journalLines(lines) });
  const host = webHost(server, warnings);
  try {
    await plugin.apply(host.ctx, {});
    assert.equal(warnings.length, 1, 'one warn line for the thrown registration');
    assert.match(warnings[0] ?? '', /registration failed for \/cremator\/policy/u);
    assert.match(warnings[0] ?? '', /duplicate route/u);
    const journaled = lines.filter(line => line['kind'] === 'route-registration-error');
    assert.equal(journaled.length, 1, 'one journal line for the thrown registration');
    assert.equal(journaled[0]?.['route'], POLICY_ROUTE_PATH);
    assert.match(String(journaled[0]?.['reason']), /duplicate route/u);
    assert.deepEqual([...server.routes.keys()],
      [`prefix ${CREMATED_ROUTE_PATH}`, `prefix ${CREMATE_ROUTE_PATH}`],
      'the counter route and the cremate route still registered; the failed policy route did not');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-974: a counter route collision at mount is named once in the warn log and the journal', async () => {
  const dir = scratch();
  const lines: Line[] = [];
  const warnings: string[] = [];
  const server = new CollidingWebServer(CREMATED_ROUTE_PATH);
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') },
    journal: journalLines(lines) });
  const host = webHost(server, warnings);
  try {
    await plugin.apply(host.ctx, {});
    assert.equal(warnings.length, 1, 'one warn line for the thrown registration');
    assert.match(warnings[0] ?? '', /registration failed for \/cremator\/cremated/u);
    assert.match(warnings[0] ?? '', /duplicate route/u);
    const journaled = lines.filter(line => line['kind'] === 'route-registration-error');
    assert.equal(journaled.length, 1, 'one journal line for the thrown registration');
    assert.equal(journaled[0]?.['route'], CREMATED_ROUTE_PATH);
    assert.match(String(journaled[0]?.['reason']), /duplicate route/u);
    assert.deepEqual([...server.routes.keys()],
      [`prefix ${POLICY_ROUTE_PATH}`, `prefix ${CREMATE_ROUTE_PATH}`],
      'the policy route and the cremate route still registered; the failed counter route did not');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-1455: a joined mount holds one tool registration and keeps it when the first holder unloads', async () => {
  const dir = scratch();
  const lines: Line[] = [];
  const registry = new StubToolHost();
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') },
    journal: journalLines(lines) });
  const first = toolHost(registry);
  const second = toolHost(registry);
  try {
    await plugin.apply(first.ctx, {});
    await plugin.apply(second.ctx, {});
    assert.deepEqual([...registry.tools.keys()].sort(), ['forget', 'necromancy'],
      'the joined mount holds one copy of each tool');
    const rows = lines.filter(line => line['kind'] === 'tool-registration');
    assert.deepEqual(rows.map(row => row['reason']),
      [undefined, 'shared-registration'],
      'the first holder registered the inventory; the second shares it');
    assert.equal(lines.filter(line => line['kind'] === 'tool-registration-error').length, 0,
      'no duplicate-registration failure reached the journal');

    await first.close();
    assert.deepEqual([...registry.tools.keys()].sort(), ['forget', 'necromancy'],
      "the first holder's unload took no tool from the remaining holder");
    const released = lines.filter(line => line['kind'] === 'tool-registration').at(-1);
    assert.equal(released?.['reason'], 'holder-released',
      'the handover is journaled by name');
    assert.equal(released?.['holders'], 1, 'one holder remains');

    await second.close();
    assert.equal(registry.tools.size, 0, "the last holder's unload removes the tools");
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-1455: the delayed tools service registers once for two holders', async () => {
  const dir = scratch();
  const lines: Line[] = [];
  const registry = new StubToolHost();
  const plugin = createRacoonsPlugin({ storage: { root: join(dir, 'racoons') },
    journal: journalLines(lines) });
  const first = toolHost(registry, false);
  const second = toolHost(registry, false);
  try {
    await plugin.apply(first.ctx, {});
    await plugin.apply(second.ctx, {});
    assert.equal(lines.filter(line => line['kind'] === 'tool-registration'
      && line['reason'] === 'waiting-for-tools-service').length, 2,
      'both holders wait for the one service');

    first.openTools();
    second.openTools();
    assert.deepEqual([...registry.tools.keys()].sort(), ['forget', 'necromancy'],
      'the delayed service carries one copy of each tool for both holders');
    const registered = lines.filter(line => line['kind'] === 'tool-registration'
      && line['status'] === 'registered');
    assert.equal(registered.filter(row => row['reason'] === undefined).length, 1,
      'the first arriving holder registers once');
    assert.equal(registered.filter(row => row['reason'] === 'shared-registration').length, 1,
      'the second holder shares that registration');
    assert.equal(lines.filter(line => line['kind'] === 'tool-registration-error').length, 0,
      'the duplicate-name host saw one registration only');
  } finally {
    await first.close();
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

runSuite("test/duplicate-mount.test.ts");

