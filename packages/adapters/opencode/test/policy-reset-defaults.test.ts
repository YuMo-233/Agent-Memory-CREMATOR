
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import {
  CREMATE_RPC_METHOD_POLICY_GET,
  CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS,
} from '../src/cremate-rpc.js';
import type { OpencodePluginContext } from '../src/host.js';
import { createOpencodePlugin } from '../src/plugin.js';
import {
  ALL_SESSIONS_DEFAULTS_FILE, OpencodePolicyDefaultsStore,
} from '../src/session-policy-store.js';
import type { StorageSelection } from '../src/storage.js';
import { EMPTY_SESSION_POLICY } from '../src/tier-policy.js';

const WINDOW = 200_000;
const MOUNT_PERCENT = { t1: 50, t2: 40, t3: 40 };

type RpcHandler = (input: unknown) => Promise<unknown>;

function fakeHost(options: Readonly<Record<string, unknown>>): {
  readonly context: OpencodePluginContext;
  call(method: string, input: unknown): Promise<Record<string, unknown>>;
} {
  const handlers = new Map<string, RpcHandler>();
  const context = {
    options,
    location: { directory: 'C:/work/cremator' },
    session: {
      hook: async () => ({}),
      get: async () => ({}),
      generate: async () => ({ text: '' }),
    },
    tool: { transform: async () => ({}), hook: async () => ({}) },
    rpc: {
      register: async (
        _definition: Readonly<Record<string, unknown>>,
        table: Readonly<Record<string, RpcHandler>>,
      ) => {
        for (const [name, handler] of Object.entries(table)) handlers.set(name, handler);
        return {};
      },
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  } as unknown as OpencodePluginContext;
  return {
    context,
    call: async (method, input) => {
      const handler = handlers.get(method);
      if (handler === undefined) throw new Error(`the mount registers no ${method} handler`);
      return await handler(input) as Record<string, unknown>;
    },
  };
}

test('the defaults store clears its record, on a durable root and in memory', () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-reset-'));
  try {
    const durable: StorageSelection = { kind: 'durable', root };
    const store = new OpencodePolicyDefaultsStore();
    store.write(durable, {
      autoPrune: true, t1Percent: 55, t2Percent: 60, t3Percent: 70,
      stopAutoTriggerNearCompaction: null,
    });
    assert.equal(existsSync(join(root, ALL_SESSIONS_DEFAULTS_FILE)), true);
    assert.equal(store.read(durable).t2Percent, 60, 'the record is readable before the reset');
    store.clear(durable);
    assert.equal(existsSync(join(root, ALL_SESSIONS_DEFAULTS_FILE)), false,
      'the reset removes the file, which is the whole record');
    assert.deepEqual(store.read(durable), EMPTY_SESSION_POLICY, 'and nothing is left to read');
    store.clear(durable);
    assert.deepEqual(store.read(durable), EMPTY_SESSION_POLICY);

    const memory: StorageSelection = { kind: 'memory' };
    const held = new OpencodePolicyDefaultsStore();
    held.write(memory, {
      autoPrune: null, t1Percent: 55, t2Percent: null, t3Percent: null,
      stopAutoTriggerNearCompaction: null,
    });
    assert.equal(held.read(memory).t1Percent, 55);
    held.clear(memory);
    assert.deepEqual(held.read(memory), EMPTY_SESSION_POLICY,
      'a memory root forgets the record instead of a file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the RPC clears the defaults, keeps a session record, and a new session starts from the mount', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-reset-rpc-'));
  const host = fakeHost({ crematorTieredCompaction: true, crematorContextWindowTokens: WINDOW });
  const cleanup = await createOpencodePlugin({ storage: { crematorStorageRoot: root } })
    .setup(host.context);
  try {
    await host.call('policy.set', { sessionID: 'ses_one', t2Percent: 60 });
    const saved = await host.call(CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS,
      { sessionID: 'ses_one', fromSession: true });
    assert.equal(saved['ok'], true);
    assert.equal(existsSync(join(root, ALL_SESSIONS_DEFAULTS_FILE)), true);

    const before = await host.call(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: 'ses_two' });
    assert.deepEqual(before['effectivePercent'], { t1: 50, t2: 60, t3: 40 });

    const cleared = await host.call(CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS,
      { sessionID: 'ses_one', clear: true });
    assert.equal(cleared['ok'], true);
    assert.equal(existsSync(join(root, ALL_SESSIONS_DEFAULTS_FILE)), false);
    assert.equal(cleared['defaultPercent'], undefined, 'the answer has no defaults block');

    const after = await host.call(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: 'ses_two' });
    assert.equal(after['defaultPercent'], undefined);
    assert.deepEqual(after['effectivePercent'], MOUNT_PERCENT);

    const own = await host.call(CREMATE_RPC_METHOD_POLICY_GET, { sessionID: 'ses_one' });
    assert.deepEqual(own['storedPercent'], { t2: 60 },
      'the session that saved T2 still has it');
    assert.deepEqual(own['effectivePercent'], { t1: 50, t2: 60, t3: 40 },
      'and still runs under it, now over the mount instead of the defaults');

    const flat = fakeHost({ crematorContextWindowTokens: WINDOW });
    const flatCleanup = await createOpencodePlugin({ storage: { crematorStorageRoot: root } })
      .setup(flat.context);
    try {
      await flat.call(CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS,
        { sessionID: 'ses_one', t2Percent: 55 });
      assert.equal(existsSync(join(root, ALL_SESSIONS_DEFAULTS_FILE)), true);
      const dead = await flat.call(CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS,
        { sessionID: 'ses_one', clear: true });
      assert.equal(dead['ok'], true, 'a flat mount clears too');
      assert.equal(existsSync(join(root, ALL_SESSIONS_DEFAULTS_FILE)), false);
    } finally {
      await flatCleanup();
    }
  } finally {
    await cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

runSuite('packages/adapters/opencode/test/policy-reset-defaults.test.ts');

