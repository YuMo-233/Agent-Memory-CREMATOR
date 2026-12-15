import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type {
  DshMountContext, DshMountEvent, DshMountSession, RacoonsJournalRecord, RacoonsPluginConfig,
} from '../../src/plugin.js';
import { createRacoonsPlugin } from '../../src/plugin.js';
import { PRUNE_COMMAND } from '../../src/prune.js';
import type { FakeSession, JournalLine } from './fake-session.js';
import { FORGET, REQUEST_TOOLS, ROUTE, fakeLlm, text } from './fake-session.js';

export interface RegisteredTool { readonly name: string; execute(args: unknown): Promise<unknown> }

export interface FakeMount {
  readonly listeners: Map<string, (...args: never[]) => unknown>;
  readonly tools: RegisteredTool[];
  readonly journal: JournalLine[];
  wire(sessionId: string): void;
  apply(): Promise<void>;
  close(): Promise<void>;
}

export function fakeMount(root: string, journal: JournalLine[],
  estimateMessage?: (message: unknown) => number): FakeMount {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const tools: RegisteredTool[] = [];
  const cleanups: (() => unknown)[] = [];
  const ctx: DshMountContext = {
    logger: { warn: () => {} },
    tools: { register: (tool: unknown) => { tools.push(tool as RegisteredTool); return () => {}; } } as never,
    on: (event, listener) => { listeners.set(event, listener); return () => listeners.delete(event); },
    effect: (register) => { const fn = register(); if (typeof fn === 'function') cleanups.push(fn); },
    llm: fakeLlm([FORGET]),
  };
  const plugin = createRacoonsPlugin({ journal: (record: RacoonsJournalRecord) => journal.push(record),
    judgeRoute: ROUTE,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    config: { crematorStorageRoot: root, floorBytes: 1,
      barBytes: 64, contextWindowTokens: 200_000 } });
  return { listeners, tools, journal,
    wire: (sessionId) => { dispatchWire(listeners, sessionId); },
    apply: async () => { await plugin.apply(ctx, {}); },
    close: async () => {
      for (const fn of [...cleanups].reverse()) await fn();
      cleanups.length = 0;
    } };
}

export function dispatchWire(listeners: Map<string, (...args: never[]) => unknown>, sessionId: string): void {
  const listener = listeners.get('llm/stream') as
    ((options: unknown, next: () => unknown) => unknown) | undefined;
  assert.ok(listener !== undefined, 'the mount installed its llm/stream observer');
  listener({ sessionId, provider: ROUTE.provider, model: ROUTE.model,
    system: 'MAIN SYSTEM PROMPT',
    tools: REQUEST_TOOLS,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'read big.txt' }] }] },
  () => (async function* empty() {})());
}

export async function preStep(listeners: Map<string, (...args: never[]) => unknown>,
  session: DshMountSession): Promise<void> {
  const listener = listeners.get('agent/pre-step') as
    ((payload: unknown, next: () => unknown) => Promise<unknown>) | undefined;
  assert.ok(listener !== undefined, 'the mount installed its pre-step hook');
  await listener({ agent: { session }, messages: [], turn: 1, step: 1, signal: {} },
    async () => ({ kind: 'enter', messages: [] }));
}

export function attach(mount: FakeMount, session: FakeSession): void {
  session.on((s, event) => {
    const listener = mount.listeners.get('session/event');
    if (listener !== undefined) (listener as (session: FakeSession, event: DshMountEvent) => void)(s, event);
  });
}

export function requestPrune(session: FakeSession): void {
  session.append('user/message', { content: [text(PRUNE_COMMAND)],
    source: { kind: 'user' }, role: 'user', id: 'user-prune' }, { surfaceOp: 'append' });
}

export const kinds = (journal: readonly JournalLine[], kind: string): JournalLine[] =>
  journal.filter(line => line.kind === kind);

export function liveSurfaceTexts(session: FakeSession): string[] {
  const texts: string[] = [];
  for (const seq of session.surface?.nodes ?? []) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    const data = event.data as { message?: { content?: readonly { text?: string }[] } };
    texts.push(data.message?.content?.map(block => block.text ?? '').join('') ?? '');
  }
  return texts;
}

export function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

