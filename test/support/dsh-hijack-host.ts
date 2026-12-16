import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installedDshTree } from '../dsh-tree.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export interface CaseContext {
  after(dispose: () => void | Promise<void>): void;
  skip(reason: string): void;
}
export interface RealSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  eventAt(seq: number): Row | undefined;
  append(type: string, data: unknown, options?: Record<string, unknown>): Row;
}
export interface Host {
  readonly ctx: Row;
  readonly home: string;
  readonly agent: Row;
  readonly live: RealSession;
  load(path: string): Promise<Row>;
  meter(): number;
  publishPruner(): Promise<void>;
}

let packages: string | undefined;

export async function createDshHost(t: CaseContext, options: {
  provider: string;
  modelWindow: () => Promise<number | undefined>;
  pruner: boolean;
  preset: boolean;
}): Promise<Host | null> {
  try {
    packages ??= installedDshTree().packages;
  } catch (error) {
    t.skip(`the installed dsh tree is absent: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  const base = packages;
  const load = (path: string): Promise<Row> => import(pathToFileURL(join(base, path)).href);
  const { Context } = await load('cordis/lib/index.js');
  const { SessionStore } = await load('dsh-session-store/lib/index.js');
  const { PersistedSessionDataService } = await load('dsh-session-data-persisted/lib/index.js');
  const { SessionProjectionRegistry } = await load('dsh-session-projection/lib/index.js');
  const { TokenMeter } = await load('dsh-token-meter/lib/index.js');
  const { LlmAdapter, LlmRuntime } = await load('dsh-llm/lib/index.js');
  const { ToolResultPruner } = await load('dsh-compaction-tool-result-pruner/lib/index.js');
  const { BasicCompactionEngine } = await load('dsh-compaction-basic/lib/index.js');
  mkdirSync('scratchpad', { recursive: true });
  const home = mkdtempSync(join(process.cwd(), 'scratchpad', 'cremator-hijack-host-point-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const ctx: Row = new Context();
  t.after(() => ctx.fiber.dispose());
  const sessions = new SessionStore(ctx);
  const data = new PersistedSessionDataService(ctx);
  ctx.plugin(SessionProjectionRegistry);
  ctx.plugin(TokenMeter);
  const llm = new LlmRuntime(ctx);
  class StubAdapter extends LlmAdapter {
    providerInfo(id: string): Row { return { id, name: `sim ${id}` }; }
    providerRetryPolicy(): undefined { return undefined; }
    imageRequestPricing(): undefined { return undefined; }
    async resolveModel(provider: string, model: string): Promise<Row> {
      const contextWindow = await options.modelWindow();
      return { provider, id: model, name: `sim ${model}`,
        ...(contextWindow === undefined ? {} : { context: { contextWindow } }) };
    }
    stream(): never { throw new Error('offline stub'); }
  }
  llm.registerAdapter([options.provider], new StubAdapter());
  const scope = options.preset ? ctx.isolate('compaction').isolate('toolResultPruner') : ctx;
  const publishPruner = async (): Promise<void> => {
    if (scope.get('toolResultPruner') === undefined) new ToolResultPruner(scope);
  };
  if (options.pruner) await publishPruner();
  await new Promise<void>(done => setImmediate(done));
  new BasicCompactionEngine(scope, { auto: true, retainRatio: 0.01 });
  await new Promise<void>(done => setImmediate(done));
  const log = await data.create(`hijack-host-point-${randomUUID()}`, { cwd: join(home, 'work') });
  const live = sessions.prepare(log, { mode: 'create' });
  t.after(sessions.enter(live));
  sessions.announce(live);
  const agent = { session: live, options: {}, ctx: scope };
  if (options.preset) {
    ctx.provide('agentPresets', { serviceFor: (current: unknown, key: string) =>
      current === agent ? scope.get(key) : undefined });
  }
  return {
    ctx, home, agent, live, load, publishPruner,
    meter: () => ctx.get('tokenMeter').measure(live, live.requestHeader()).totalTokens,
  };
}
