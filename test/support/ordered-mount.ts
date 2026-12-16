import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountContext,
  DshMountEvent, RacoonsJournalRecord, RacoonsPluginConfig, RebuildHandoff,
} from '../../src/plugin.js';
import { createRacoonsPlugin } from '../../src/plugin.js';
import type { FakeSession, JournalLine } from './fake-session.js';
import { ROUTE, oversizedBody, text } from './fake-session.js';

export function issueTieredLlm(): DshLlmService {
  return {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
        yield { type: 'usage', usage: { inputTokens: 4000, outputTokens: 20, cacheReadTokens: 3000 } };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const messages = options.messages as readonly Readonly<Record<string, unknown>>[];
      const last = messages[messages.length - 1];
      const content = Array.isArray(last?.['content'])
        ? last['content'] as readonly Readonly<Record<string, unknown>>[] : [];
      const ask = content.map(block => typeof block['text'] === 'string' ? block['text'] : '').join('\n');
      const indices = [...ask.matchAll(/(?:^|\n)(\d+)\. \[/gu)].map(match => match[1]!);
      yield { type: 'text-delta', index: 0,
        text: indices.length === 0 ? '' : `{${indices.map(index => `"${index}":{"keepall":true}`).join(',')}}` };
      yield { type: 'finish', reason: 'stop' };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 0 };
    },
  };
}

export function issueOversizedTieredLlm(summaryChars: number): DshLlmService {
  const summary = oversizedBody(summaryChars);
  return {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'text-delta', index: 0, text: summary };
        yield { type: 'usage', usage: { inputTokens: 4000, outputTokens: 10, cacheReadTokens: 3000 } };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const messages = options.messages as readonly Readonly<Record<string, unknown>>[];
      const last = messages[messages.length - 1];
      const content = Array.isArray(last?.['content'])
        ? last['content'] as readonly Readonly<Record<string, unknown>>[] : [];
      const ask = content.map(block => typeof block['text'] === 'string' ? block['text'] : '').join('\n');
      const indices = [...ask.matchAll(/(?:^|\n)(\d+)\. \[/gu)].map(match => match[1]!);
      yield { type: 'text-delta', index: 0,
        text: indices.length === 0 ? '' : `{${indices.map(index => `"${index}":{"keepall":true}`).join(',')}}` };
      yield { type: 'finish', reason: 'stop' };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 0 };
    },
  };
}

export function emitIssueUsage(session: FakeSession, billed: number, turn: number, step: number): void {
  session.append('assistant/message', {
    turn, step,
    usage: { inputTokens: billed, outputTokens: 120, cacheReadTokens: 0 },
    message: { id: `usage-${String(turn)}-${String(step)}`, role: 'assistant',
      content: [text('ok')], source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model } },
  });
}

export type OrderedListener = (...args: never[]) => unknown;

export function orderedMount(root: string, journal: JournalLine[], options: {
  readonly rebuildHandoffs?: Map<string, RebuildHandoff>;
  readonly rebuildHostBase?: string;
  readonly onJournal?: (record: JournalLine) => void;
  readonly config?: Partial<RacoonsPluginConfig>;
  readonly llm: DshLlmService;
  readonly services?: (name: string) => unknown;
  readonly judgeRoute?: { readonly provider: string; readonly model: string } | null;
  readonly estimateMessage?: (message: unknown) => number;
}): {
  readonly events: Map<string, OrderedListener[]>;
  apply(): Promise<void>;
  close(): Promise<void>;
} {
  const events = new Map<string, OrderedListener[]>();
  const cleanups: (() => unknown)[] = [];
  const ctx = {
    logger: { warn: () => {} },
    on: (event: string, listener: OrderedListener, options?: { readonly prepend?: boolean }) => {
      const list = events.get(event) ?? [];
      if (options?.prepend === true) list.unshift(listener); else list.push(listener);
      events.set(event, list);
      return () => {
        const at = list.indexOf(listener);
        if (at >= 0) list.splice(at, 1);
      };
    },
    effect: (register: () => (() => unknown) | void) => {
      const fn = register();
      if (typeof fn === 'function') cleanups.push(fn);
    },
    llm: options.llm,
    ...(options.services === undefined ? {} : { get: options.services }),
  } as unknown as DshMountContext;
  const plugin = createRacoonsPlugin({
    ...(options.estimateMessage === undefined ? {} : { estimateMessage: options.estimateMessage }),
    journal: (record: RacoonsJournalRecord) => {
      journal.push(record);
      options.onJournal?.(record);
    },
    ...(options.judgeRoute === undefined ? { judgeRoute: ROUTE }
      : options.judgeRoute === null ? {} : { judgeRoute: options.judgeRoute }),
    ...(options.rebuildHandoffs === undefined ? {} : { rebuildHandoffs: options.rebuildHandoffs }),
    ...(options.rebuildHostBase === undefined ? {} : { rebuildHostBase: options.rebuildHostBase }),
    config: { crematorStorageRoot: root, floorBytes: 1, barBytes: 64,
      ...options.config } as RacoonsPluginConfig,
  });
  return { events,
    apply: async () => { await plugin.apply(ctx, {}); },
    close: async () => {
      for (const fn of [...cleanups].reverse()) await fn();
      cleanups.length = 0;
    } };
}

export function dispatchOrdered(events: Map<string, OrderedListener[]>, event: string,
  payload: unknown, base: () => unknown): Promise<unknown> {
  const list = events.get(event) ?? [];
  const call = (index: number): unknown => {
    if (index >= list.length) return base();
    const listener = list[index] as unknown as
      (payload: unknown, next: () => unknown) => unknown;
    return listener(payload, () => call(index + 1));
  };
  return Promise.resolve(call(0));
}

export function follow(mount: { readonly events: Map<string, OrderedListener[]> },
  session: FakeSession): void {
  session.on((live, event) => {
    for (const listener of mount.events.get('session/event') ?? []) {
      (listener as unknown as (live: FakeSession, event: DshMountEvent) => void)(live, event);
    }
  });
}

