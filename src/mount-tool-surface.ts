/**
 * The optional tools surface of one live mount (ISSUE-430, ISSUE-443, ISSUE-454,
 * ISSUE-1450, ISSUE-1455): recall, covering and forget, registered once per mount
 * and shared by every apply holder. The caller hands in the mount, the host
 * context and the just-in-time session lookup; nothing here reads apply-local
 * state, so the wiring stays in `plugin.ts`.
 */
import type { RecallId } from '@cremator/core';
import { DSH_TOOL_SPECS } from './tools.js';
import type { DshRecallCovering, DshToolHost, DshToolSources } from './tools.js';
import type {
  DshMountContext, DshMountSession, RacoonsMount, RacoonsSessionEntry,
} from './plugin.js';

/** The registration hooks a tool share reports through (`shareMountTools`). */
export interface ToolRegistrationHooks {
  /** Attempt the one registration; returns its disposer. */
  readonly register: () => () => void;
  /** The first holder registered the inventory. */
  readonly registered: () => void;
  /** A later holder shares the live registration. */
  readonly shared: () => void;
  /** The owning holder unloaded and the registration passed to a remaining one. */
  readonly holderReleased: (remaining: number) => void;
  /** A registration attempt was refused; the mount stays fail-open. */
  readonly error: (error: unknown) => void;
}

export interface ToolSurfaceDeps {
  readonly mount: RacoonsMount;
  readonly ctx: DshMountContext;
  /** The tool registry the plugin options name, when they name one. */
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

/**
 * Register the mount's recall/covering/forget inventory, or wait for the optional
 * tools service without blocking the rest of the mount.
 */
export function registerMountToolSurface(deps: ToolSurfaceDeps): void {
  const { mount, ctx, warn, resolveLiveEntry, recallCoveringOf } = deps;
  const { shareMountTools, registerPluginTools, resolveToolHost } = deps;

  // Both handlers need a session, resolved lazily at call time: the
  // registration must not depend on a session existing when the plugin
  // mounts. `forget` answers from the session's own live snapshot and
  // queues the request for that session's next boundary; `recall` reads the
  // ledger of the one live session.
  const toolSources: DshToolSources = {
    recall: async (id, context) => {
      const entry = resolveLiveEntry(mount, ctx, context, 'recall');
      // ISSUE-435: the ledger read is a tracked boundary, drained
      // before this entry's ledger closes.
      return mount.runToolWork(entry.sessionId,
        () => entry.adapter.recall(id as RecallId));
    },
    // ISSUE-1315: the coverage proof is read from the session's own log, the
    // one store that survives a restart, so a later mount names the same
    // covering fold or summary the splice wrote. The walker is fail-open and
    // answers null when it cannot prove coverage.
    covering: (id, context) => {
      const entry = resolveLiveEntry(mount, ctx, context, 'recall');
      return entry.host === null ? null : recallCoveringOf(entry.host, id);
    },
    forget: async (request, context) => {
      const entry = resolveLiveEntry(mount, ctx, context, 'forget');
      return mount.runToolWork(entry.sessionId, () => entry.adapter.forget(request));
    },
  };
  // The inventory this mount tries to advertise, named in each outcome
  // (ISSUE-454 / ISSUE-1450): a pending line can be followed by registration
  // when the optional service becomes available.
  const offered = DSH_TOOL_SPECS.map(spec => spec.name);
  const emitAbsentToolHost = (): void => {
    // A context without Cordis injection can only report the one lookup it
    // made; normal Cordis mounts wait below without blocking the mount.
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
      // Both tools register as soon as the optional service is available,
      // whatever the session has stored: the owner ruled the recall tool
      // stays in the list and nothing offers it (ruling 2026-12-07,
      // ADR-0084 decision 5).
      // ISSUE-1455: the mount owns one registration, not one per apply. A
      // joined holder shares the live inventory; the scope that made it hands
      // over to the next holder when it unloads, and only the last removes it.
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
      // The service-scoped apply owns this share. When Cordis unloads or
      // replaces that service, its effect releases the share first.
      scope.effect?.(() => () => { release(); }, 'racoons.tools');
    } catch (error) {
      // ISSUE-443: registration is all-or-nothing and stays fail-open.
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
    // Keep tools optional: pruning and the rest of the mount start now.
    // Cordis runs this callback when the service appears and scopes its
    // cleanup to that service, so a cold start does not lose the tools.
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
