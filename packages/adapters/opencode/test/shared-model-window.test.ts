import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import type {
  OpencodeMessage, OpencodePluginContext, OpencodeSessionContext,
} from '../src/host.js';
import { createOpencodePlugin } from '../src/plugin.js';
import type { OpencodeJournalRecord } from '../src/plugin.js';
import { text, userMessage } from './fixtures.js';

const TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  pruneThresholdTokens: 5_000,
});

function scratchRoot(): string {
  return mkdtempSync(join(tmpdir(), 'opencode-shared-window-'));
}

function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

async function fakeHost(params: {
  readonly directory: string;
  readonly window: number | null;
  readonly sink: (record: OpencodeJournalRecord) => void;
  readonly storageRoot: string;
}): Promise<{
  readonly fireContext: (input: OpencodeSessionContext) => Promise<void>;
  readonly cleanupMount: () => Promise<void>;
}> {
  let contextHook:
    ((input: OpencodeSessionContext) => Promise<void> | void) | null = null;
  const context = {
    location: { directory: params.directory },
    options: {},
    model: {
      get: (_provider: string, _model: string) => params.window === null
        ? undefined : { limit: { context: params.window } },
    },
    session: {
      hook: async (
        name: string,
        callback: (input: never) => Promise<void> | void,
      ) => {
        if (name !== 'context') return {};
        contextHook = callback as unknown as
          (input: OpencodeSessionContext) => Promise<void> | void;
        return {};
      },
      generate: async () => ({ text: '{}' }),
      context: async () => null,
    },
    tool: {
      transform: async (editor: { add: (tool: unknown) => void }) => {
        editor.add({});
        return {};
      },
      hook: async () => ({}),
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: true as const, value: undefined }),
        }),
      }),
    },
  } as unknown as OpencodePluginContext;
  const cleanupMount = await createOpencodePlugin({
    storage: { crematorStorageRoot: params.storageRoot },
    tieredCompaction: TIERED,
    journal: params.sink,
  }).setup(context);
  return {
    fireContext: async input => {
      assert.ok(contextHook !== null, 'the plugin registered the context hook');
      await contextHook(input);
    },
    cleanupMount: async () => { await cleanupMount(); },
  };
}

function contextInput(
  id: string, model: string,
): OpencodeSessionContext & { readonly messages: readonly OpencodeMessage[] } {
  return {
    sessionID: id,
    messages: [userMessage('msg_' + id, [text('hello ' + id)])],
    model: { providerID: 'prov', id: model },
  };
}

test('ISSUE-1317: a second-location session resolves its window from its own catalog',
  async () => {
    const root = scratchRoot();
    const records: OpencodeJournalRecord[] = [];
    const sink = (record: OpencodeJournalRecord) => { records.push(record); };
    const first = await fakeHost({
      directory: join(root, 'location-one'), window: null, sink, storageRoot: root,
    });
    const second = await fakeHost({
      directory: join(root, 'location-two'), window: 240_000, sink, storageRoot: root,
    });
    try {
      await second.fireContext(contextInput('ses_second_loc', 'shared-model'));
      const resolved = records.filter(record => record.kind === 'tier-window-resolved')
        .filter(record => record['sessionId'] === 'ses_second_loc');
      assert.equal(resolved.length, 1, 'exactly one tier window resolution');
      assert.equal(resolved[0]?.['window'], 240_000,
        'the window came from the owning location catalog, not the first one');
      assert.equal(resolved[0]?.['scope'], 'initial');
    } finally {
      await first.cleanupMount();
      await second.cleanupMount();
      cleanupDir(root);
    }
  });

test('ISSUE-1317: same model name at two locations resolves each session to its own window',
  async () => {
    const root = scratchRoot();
    const records: OpencodeJournalRecord[] = [];
    const sink = (record: OpencodeJournalRecord) => { records.push(record); };
    const first = await fakeHost({
      directory: join(root, 'location-one'), window: 100_000, sink, storageRoot: root,
    });
    const second = await fakeHost({
      directory: join(root, 'location-two'), window: 240_000, sink, storageRoot: root,
    });
    try {
      await first.fireContext(contextInput('ses_first_loc', 'shared-model'));
      await second.fireContext(contextInput('ses_second_loc', 'shared-model'));
      const resolved = (sessionId: string): unknown =>
        records.filter(record => record.kind === 'tier-window-resolved')
          .find(record => record['sessionId'] === sessionId)?.['window'];
      assert.equal(resolved('ses_first_loc'), 100_000,
        'the first location session kept its own window');
      assert.equal(resolved('ses_second_loc'), 240_000,
        'the second location session kept its own window');
    } finally {
      await first.cleanupMount();
      await second.cleanupMount();
      cleanupDir(root);
    }
  });

runSuite('packages/adapters/opencode/test/shared-model-window.test.ts');
