import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installedDshTree } from '../dsh-tree.js';
import type { Row } from './dsh-hijack-host.js';

export interface DshSessionFixture<Live = Row> {
  readonly sessions: Row;
  readonly data: Row;
  readonly live: Live;
  readonly detach: () => void;
}

export interface DshSessionOptions {
  readonly id: string;
  readonly cwd: string;
  readonly packages?: string;
}

export interface DshSessionServices {
  readonly sessions: Row;
  readonly data: Row;
  open<Live = Row>(id: string, cwd: string): Promise<{ readonly live: Live; readonly detach: () => void }>;
}

export async function createDshSessionServices(ctx: unknown, packages?: string): Promise<DshSessionServices> {
  const base = packages ?? installedDshTree().packages;
  const load = (path: string): Promise<Row> => import(pathToFileURL(join(base, path)).href);
  const { PersistedSessionDataService } = await load('dsh-session-data-persisted/lib/index.js');
  const { SessionStore } = await load('dsh-session-store/lib/index.js');
  const data = new PersistedSessionDataService(ctx) as Row;
  const sessions = new SessionStore(ctx) as Row;
  await new Promise<void>(done => setImmediate(done));
  return {
    sessions, data,
    open: async <Live>(id: string, cwd: string) => {
      const log = await data.create(id, { cwd });
      const live = sessions.prepare(log, { mode: 'create' }) as Live;
      const detach = sessions.enter(live) as () => void;
      sessions.announce(live);
      return { live, detach };
    },
  };
}

export async function openDshSession<Live = Row>(ctx: unknown, options: DshSessionOptions): Promise<DshSessionFixture<Live>> {
  const services = await createDshSessionServices(ctx, options.packages);
  const { live, detach } = await services.open<Live>(options.id, options.cwd);
  return { sessions: services.sessions, data: services.data, live, detach };
}
