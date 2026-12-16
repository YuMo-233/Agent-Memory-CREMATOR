import type { RecallId } from '@cremator/core';
import { DSH_TOOL_SPECS } from './tools.js';
import type { DshRecallCovering, DshToolHost, DshToolSources } from './tools.js';
import type {
  DshMountContext, DshMountSession, RacoonsMount, RacoonsSessionEntry,
} from './plugin.js';

export interface ToolRegistrationHooks {
  readonly register: () => () => void;
  readonly registered: () => void;
  readonly shared: () => void;
  readonly holderReleased: (remaining: number) => void;
  readonly error: (error: unknown) => void;
}

export interface ToolSurfaceDeps {
  readonly mount: RacoonsMount;
  readonly ctx: DshMountContext;
  readonly configuredToolHost: DshToolHost | undefined;
  readonly warn: (message: string) => void;
  readonly resolveLiveEntry: (mount: RacoonsMount, ctx: DshMountContext,
    context: unknown, tool: 'forget' | 'recall') => RacoonsSessionEntry;
  readonly recallCoveringOf: (session: DshMountSession,
    id: RecallId) => DshRecallCovering | null;
  readonly shareMountTools: (mount: RacoonsMount, toolHost: DshToolHost,
    scope: DshMountContext, hooks: ToolRegistrationHooks) => () => void;
  readonly registerPluginTools: (host: DshToolHost, sources: DshToolSources) => () => void;
  readonly resolveToolHost: (ctx: DshMountContext,
    tools: DshToolHost | undefined) => DshToolHost | undefined;
}

export function registerMountToolSurface(deps: ToolSurfaceDeps): void {
  const { mount, ctx, warn, resolveLiveEntry, recallCoveringOf } = deps;
  const { shareMountTools, registerPluginTools, resolveToolHost } = deps;

  const toolSources: DshToolSources = {
    recall: async (id, context) => {
      const entry = resolveLiveEntry(mount, ctx, context, 'recall');
      return mount.runToolWork(entry.sessionId,
        () => entry.adapter.recall(id as RecallId));
    },
    covering: (id, context) => {
      const entry = resolveLiveEntry(mount, ctx, context, 'recall');
      return entry.host === null ? null : recallCoveringOf(entry.host, id);
    },
    forget: async (request, context) => {
      const entry = resolveLiveEntry(mount, ctx, context, 'forget');
      return mount.runToolWork(entry.sessionId, () => entry.adapter.forget(request));
    },
  };
  const offered = DSH_TOOL_SPECS.map(spec => spec.name);
  const emitAbsentToolHost = (): void => {
    mount.emitJournal('tool-registration', { status: 'absent', registered: 0,
      offered, reason: 'no-tools-service' });
  };
  const emitToolRegistrationError = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    mount.emitJournal('tool-registration-error', { registered: 0,
      offered, allOrNothing: true, message });
    warn('tool registration: ' + message);
  };
  const registerTools = (toolHost: DshToolHost, scope: DshMountContext): void => {
    try {
      const release = shareMountTools(mount, toolHost, scope, {
        register: () => registerPluginTools(toolHost, toolSources),
        registered: () => {
          mount.emitJournal('tool-registration', { status: 'registered',
            registered: offered.length, offered });
        },
        shared: () => {
          mount.emitJournal('tool-registration', { status: 'registered',
            registered: offered.length, offered, reason: 'shared-registration' });
        },
        holderReleased: (remaining) => {
          mount.emitJournal('tool-registration', { status: 'registered',
            registered: offered.length, offered, reason: 'holder-released',
            holders: remaining });
        },
        error: emitToolRegistrationError,
      });
      scope.effect?.(() => () => { release(); }, 'racoons.tools');
    } catch (error) {
      emitToolRegistrationError(error);
    }
  };
  const configured = deps.configuredToolHost;
  const availableToolHost = resolveToolHost(ctx, configured);
  if (configured !== undefined || availableToolHost !== undefined
    || typeof ctx.inject !== 'function') {
    if (availableToolHost === undefined) emitAbsentToolHost();
    else registerTools(availableToolHost, ctx);
  } else {
    if (availableToolHost === undefined) {
      mount.emitJournal('tool-registration', { status: 'pending', registered: 0,
        offered, reason: 'waiting-for-tools-service' });
    }
    try {
      ctx.inject(['tools'], scoped => {
        const toolHost = resolveToolHost(scoped, undefined);
        if (toolHost === undefined) emitAbsentToolHost();
        else registerTools(toolHost, scoped);
      });
    } catch (error) {
      emitToolRegistrationError(error);
    }
  }
}
