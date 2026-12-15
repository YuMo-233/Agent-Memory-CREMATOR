import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import {
  baselineStampChanged, createExistingSessionWindowResolver, createHostCompactionProbe,
  createRacoonsMount, resolvePluginConfig, resolveStorage,
} from '../src/plugin.js';
import type {
  DshLlmModelInfo, DshLlmService, DshMountContext, DshMountSession, RacoonsMount,
} from '../src/plugin.js';

interface FakeHeader {
  readonly provider?: string;
  readonly model?: string;
  readonly config?: Readonly<Record<string, unknown>>;
}

function contextOf(
  sessions: readonly { readonly id: string; requestHeader?(): FakeHeader }[] | null,
): DshMountContext {
  return (sessions === null ? {} : { sessions: { list: () => sessions } }) as unknown as DshMountContext;
}

function llmOf(answer: (provider: string, model: string) => unknown, count: () => void = () => {}):
  DshLlmService {
  return {
    resolveModelInfo: async (provider: string, model: string) => {
      count();
      return answer(provider, model);
    },
  } as unknown as DshLlmService;
}

function heldLlm(answer: DshLlmModelInfo): {
  readonly llm: DshLlmService; readonly calls: () => number; readonly land: () => void;
} {
  let calls = 0;
  let release: (() => void) | null = null;
  const llm = {
    resolveModelInfo: () => {
      calls += 1;
      return new Promise<DshLlmModelInfo>((resolve) => { release = () => resolve(answer); });
    },
  } as unknown as DshLlmService;
  return { llm, calls: () => calls, land: () => { release?.(); } };
}

function mountOf(llm: DshLlmService | undefined, records: { kind: string }[] = []): RacoonsMount {
  return createRacoonsMount({
    config: resolvePluginConfig({ pruneThresholdTokens: 60_000 }),
    storage: resolveStorage(undefined),
    ...(llm === undefined ? {} : { llm }),
    journal: (record) => { records.push(record as unknown as { kind: string }); },
  });
}

function resolverOf(mount: RacoonsMount, ctx: DshMountContext, llm: DshLlmService | undefined):
  (sessionId: string) => Promise<number | null> {
  return createExistingSessionWindowResolver(ctx, llm, mount.modelWindows,
    (provider, model) => mount.storedWindowOf(provider, model));
}

function probeOf(mount: RacoonsMount, llm: DshLlmService | undefined, measured: () => void) {
  const meter = { measure: () => { measured(); return { totalTokens: 50_000 }; } };
  const compactor = { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
  const ctx = {
    on: () => undefined,
    get: (name: string) => name === 'tokenMeter' ? meter
      : name === 'compaction' ? compactor : undefined,
  } as DshMountContext;
  return createHostCompactionProbe(ctx, llm,
    (provider, model) => mount.storedWindowOf(provider, model),
    (provider, model) => mount.storedCompletionDefaultOf(provider, model));
}

async function until(holds: () => boolean): Promise<boolean> {
  for (let turns = 0; turns < 400 && !holds(); turns += 1) {
    await new Promise<void>((done) => setImmediate(done));
  }
  return holds();
}

function resolvedRows(records: readonly { kind: string }[]): number {
  return records.filter(row => row.kind === 'window-resolved').length;
}

test('ISSUE-1196 / ADR-0139: an existing session asks the host once for its pair and every later read answers from the store',
  async () => {
    const held = heldLlm({ context: { contextWindow: 128_000 } });
    const mount = mountOf(held.llm);
    try {
      const resolve = resolverOf(mount, contextOf([
        { id: 's1', requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }) },
        { id: 's2', requestHeader: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }) },
      ]), held.llm);
      const key = 'deepseek-official\u0000deepseek-chat';
      assert.equal(await resolve('s1'), null, 'unknown now: the ask is out and is not waited for');
      assert.equal(held.calls(), 1, 'the host is asked once for the pair');
      assert.equal(await resolve('s1'), null, 'the next read is unknown until the answer lands');
      assert.equal(held.calls(), 1, 'a pending ask is not sent again');
      assert.equal(await resolve('s2'), null, 'the second session shares the one ask');
      assert.equal(held.calls(), 1, 'one pair, one ask');
      held.land();
      assert.ok(await until(() => mount.modelWindows.has(key)), 'the answer is stored when it lands');
      assert.equal(await resolve('s1'), 128_000, 'the next read answers with the stored window');
      assert.equal(await resolve('s2'), 128_000, 'the second session reads the same store');
      assert.equal(held.calls(), 1, 'the stored answer is read, not asked for again');
      assert.equal(mount.modelWindows.get(key), 128_000);
    } finally {
      await mount.close();
    }
  });

test('ISSUE-1196: absent session, absent header, a half route, no seam and an answer with no window all stay null',
  async () => {
    const records: { kind: string }[] = [];
    const llm = llmOf((_provider, model) => model === 'zero-model'
      ? { context: { contextWindow: 0 } }
      : { context: { contextWindow: -1 } });
    const mount = mountOf(llm, records);
    const bare = mountOf(undefined);
    try {
      const resolve = resolverOf(mount, contextOf([
        { id: 'no-header' },
        { id: 'no-route', requestHeader: () => ({ provider: 'p' }) },
        { id: 'zero', requestHeader: () => ({ provider: 'p', model: 'zero-model' }) },
        { id: 'negative', requestHeader: () => ({ provider: 'p', model: 'negative-model' }) },
      ]), llm);
      assert.equal(await resolve('missing'), null, 'no host session, no window');
      assert.equal(await resolve('no-header'), null, 'no header, no window');
      assert.equal(await resolve('no-route'), null, 'a half route is not a route');
      assert.equal(await resolve('zero'), null, 'zero is not a window');
      assert.equal(await resolve('negative'), null, 'negative is not a window');
      await new Promise<void>((done) => setImmediate(done));
      assert.equal(await resolve('zero'), null, 'an answer with no window leaves the next read unknown');
      assert.equal(mount.modelWindows.size, 0, 'a failed resolution caches no window');
      assert.equal(resolvedRows(records), 0, 'a failed resolution claims no window');

      const noSeam = resolverOf(bare, contextOf([
        { id: 's1', requestHeader: () => ({ provider: 'p', model: 'm' }) },
      ]), undefined);
      assert.equal(await noSeam('s1'), null, 'no model-info seam, no window');

      const noList = resolverOf(bare, contextOf(null), undefined);
      assert.equal(await noList('s1'), null, 'no session list, no window');
    } finally {
      await mount.close();
      await bare.close();
    }
  });

test('ISSUE-1196 / ADR-0139: a resolver with no answer in the store answers unknown', async () => {
  let asked = 0;
  const llm = llmOf(() => ({ context: { contextWindow: 128_000 } }), () => { asked += 1; });
  const resolve = createExistingSessionWindowResolver(contextOf([
    { id: 's1', requestHeader: () => ({ provider: 'p', model: 'm' }) },
  ]), llm, new Map<string, number>(), () => null);
  assert.equal(await resolve('s1'), null, 'no answer in the store: unknown');
  assert.equal(await resolve('s1'), null, 'and unknown on the next read');
  assert.equal(asked, 0, 'the resolver does not ask the host itself');
});

test('ISSUE-1377: a restored baseline is revalidated against the window and the model it was stamped with', () => {
  const stamp = { windowTokens: 500_000, model: 'glm-5.4' };
  assert.equal(baselineStampChanged(stamp, 500_000, 'glm-5.4'), false,
    'the same window and model: the baseline stands');
  assert.equal(baselineStampChanged(stamp, 300_000, 'glm-5.4'), true,
    'a smaller window overtakes the notches the baseline was measured against');
  assert.equal(baselineStampChanged(stamp, 500_000, 'glm-5.3'), true,
    'another model measures another surface');
  assert.equal(baselineStampChanged({ windowTokens: null, model: null }, 300_000, 'glm-5.4'), false,
    'a file written before the stamp carries no claim to judge');
});

test('ADR-0139: the step probe with a host that never answers settles at once, prices nothing, and reads the answer once stored',
  { timeout: 15_000 }, async () => {
    const records: { kind: string }[] = [];
    const held = heldLlm({ context: { contextWindow: 128_000 }, defaultMaxTokens: 8_192 });
    const mount = mountOf(held.llm, records);
    try {
      let measured = 0;
      const probe = probeOf(mount, held.llm, () => { measured += 1; });
      const session = {
        requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      } as unknown as DshMountSession;
      const started = Date.now();
      const first = await probe(session, { reading: null, windowTokens: null });
      const second = await probe(session, { reading: null, windowTokens: null });
      assert.ok(Date.now() - started < 2_000, 'both calls settle at once: nothing waits for the host');
      assert.deepEqual(first, { found: false, reason: 'host-window-unknown' },
        'the step stands aside and names the unknown window');
      assert.deepEqual(second, first, 'the next step stands aside the same way');
      assert.equal(held.calls(), 1, 'the ask was sent once; a pending ask is not sent again');
      assert.equal(measured, 0, 'no reading is priced while the window is unknown');
      assert.equal(mount.modelWindows.size, 0, 'nothing is stored for a host that has not answered');
      assert.equal(resolvedRows(records), 0, 'no window is claimed while the host is silent');
      held.land();
      assert.ok(await until(() => mount.modelWindows.size === 1), 'the answer is stored when it lands');
      const third = await probe(session, { reading: null, windowTokens: null });
      assert.equal(measured, 1, 'one reading is priced once the window is known');
      assert.equal(held.calls(), 1, 'the stored answer is read, not asked for again');
      assert.equal(resolvedRows(records), 1, 'the landing is named once');
      if (!third.found) {
        assert.fail(`the probe refused a stored window: ${third.reason}`);
        return;
      }
      assert.equal(third.windowTokens, 128_000, "the stored window is the probe's window");
      assert.equal(third.thresholdTokens, 54_272,
        'window less headroom less the completion budget of the same stored answer');
      assert.equal(third.source, 'host');
    } finally {
      await mount.close();
    }
  });

test('ADR-0139: the existing-session resolver with a host that never answers settles at once, answers unknown, and reads the answer once stored',
  { timeout: 15_000 }, async () => {
    const held = heldLlm({ context: { contextWindow: 128_000 } });
    const mount = mountOf(held.llm);
    try {
      const resolve = resolverOf(mount, contextOf([
        { id: 's1', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
      ]), held.llm);
      const started = Date.now();
      assert.equal(await resolve('s1'), null, 'unknown now: the ask is out and is not waited for');
      assert.equal(await resolve('s1'), null, 'unknown on the next read too');
      assert.ok(Date.now() - started < 2_000, 'both reads settle at once: nothing waits for the host');
      assert.equal(held.calls(), 1, 'the ask was sent once; a pending ask is not sent again');
      assert.equal(mount.modelWindows.size, 0, 'nothing is stored for a host that has not answered');
      held.land();
      assert.ok(await until(() => mount.modelWindows.size === 1), 'the answer is stored when it lands');
      assert.equal(await resolve('s1'), 128_000, 'the next read answers with the stored window');
      assert.equal(held.calls(), 1, 'the stored answer is read, not asked for again');
    } finally {
      await mount.close();
    }
  });

test("the probe reads the session's preset-scoped compaction when the root has none", async () => {
  const session = {
    id: 's1',
    requestHeader: () => ({ config: {
      provider: 'sim-provider', model: 'sim-model', maxTokens: 100_000,
    } }),
  } as unknown as DshMountSession;
  const agent = { session };
  const compactor = { config: {
    thresholdRatio: 0.9, headroomTokens: 10_000,
    modelPolicies: [{ provider: 'sim-provider', model: 'sim-model',
      thresholdRatio: 0.8, headroomTokens: 65_536 }],
  } };
  const ctx = {
    get: (name: string) => name === 'tokenMeter'
      ? { measure: () => ({ totalTokens: 35_013 }) }
      : name === 'agents'
        ? { get: (id: string) => id === session.id ? agent : undefined }
        : name === 'agentPresets'
          ? { serviceFor: (live: unknown, service: string) =>
            live === agent && service === 'compaction' ? compactor : undefined }
          : undefined,
  } as unknown as DshMountContext;
  const point = await createHostCompactionProbe(ctx, undefined, () => 200_000)(
    session, { reading: null, windowTokens: null });
  assert.equal(point.found, true);
  if (!point.found) return;
  assert.equal(point.source, 'host', 'the scoped service is the host, not a fallback');
  assert.equal(point.windowTokens, 200_000);
  assert.equal(point.thresholdTokens, 34_464,
    'the scoped thresholdRatio, headroom and matching model policy set the point');
});

test('ISSUE-1461: a missing compactor keeps the output reserve on the local reading', async () => {
  const config = { provider: 'sim-provider', model: 'sim-model', maxTokens: 256_000 as number | undefined };
  const session = { id: 'fallback', requestHeader: () => ({ config }) } as unknown as DshMountSession;
  const ctx = { get: (name: string) => name === 'tokenMeter'
    ? { measure: () => ({ totalTokens: 81_000 }) } : undefined } as unknown as DshMountContext;
  const probe = createHostCompactionProbe(ctx, undefined, () => 400_000, () => 88_000);
  const local = { reading: 79_206, windowTokens: 400_000 };
  const expected = { ...local, found: true, source: 'fallback', reason: 'no-host-compaction-config' };
  assert.deepEqual(await probe(session, local), { ...expected, thresholdTokens: 78_464 });
  config.maxTokens = undefined;
  assert.deepEqual(await probe(session, local), { ...expected, thresholdTokens: 246_464 });
});

runSuite('test/policy-window.test.ts');
