import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runSuite, test } from './support/cases.mjs';
import { createRacoonsPlugin } from '../src/plugin.js';
import type { RacoonsJournalRecord } from '../src/plugin.js';
import { installedDshTree } from './dsh-tree.js';
import { createDshSessionServices } from './support/dsh-session-fixture.js';


const WINDOW = 500_000;
const POINT = 400_000;
const PROVIDER = 'sim-provider';
const MODEL = 'sim-model';
const OVERSIZED = 'x'.repeat(12_000);
const registered: Row[] = [];

async function press(host: Host, name: 'cremate' | 'cremate-t2', turn: number, stepNumber: number): Promise<Row> {
  const command = registered.find((entry) => entry['name'] === name);
  assert.ok(command, `the product registered /${name}`);
  const live = host.live;
  const agent = { session: live, options: {},
    followup(message: Row): Promise<void> {
      return preStepWith(host, turn, stepNumber, [message]).then(() => undefined);
    } };
  return await (command['handler'] as (invocation: Row) => Promise<Row>)({
    agent, commandId: `command-${name}`, rawInput: '', signal: new AbortController().signal });
}

const PLUGIN_CONFIG = {
  barBytes: 512, enforcement: 'apply', contextWindowTokens: null, tieredCompaction: true,
  pruneAskScope: 'expanded', pruneThresholdTokens: 100_000,
  entryAskTrigger: { mode: 'off' }, nativeCompactionBackstop: true,
  judgeTimeoutMs: 500,
};

type Row = Record<string, any>;
interface CaseContext { skip(reason: string): void; }
interface RealSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  eventAt(seq: number): Row | undefined;
  append(type: string, data: unknown, options?: Record<string, unknown>): Row;
}
interface Host {
  readonly ctx: Row;
  readonly llm: Row;
  readonly live: RealSession;
  load(path: string): Promise<Row>;
  meter(): number;
  disposes: (() => void)[];
}

async function hostOf(t: CaseContext): Promise<Host | null> {
  let packages: string;
  try {
    packages = installedDshTree().packages;
  } catch (error) {
    t.skip(`the installed dsh tree is absent: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  const load = (path: string): Promise<Row> =>
    import(pathToFileURL(join(packages, path)).href) as Promise<Row>;
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => Row };
  const projection = await load('dsh-session-projection/lib/index.js') as Row;
  const meterMod = await load('dsh-token-meter/lib/index.js') as Row;
  const home = mkdtempSync(join(tmpdir(), 'cremator-hijack-manual-pass-'));
  process.env.DSH_HOME = home;
  const ctx = new Context() as Row & Record<string, (...a: unknown[]) => unknown>;
  const services = await createDshSessionServices(ctx, packages);
  ctx.plugin(projection['default']);
  ctx.plugin(meterMod['default']);
  if (typeof ctx.start === 'function') await ctx.start();
  for (const name of ['sessionData', 'sessionProjections', 'tokenMeter']) {
    for (let i = 0; i < 250 && typeof ctx.get?.(name) !== 'object'; i += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
  }
  const { live } = await services.open<RealSession>(`hijack-manual-pass-${randomUUID()}`, join(home, 'work'));

  const llmMod = await load('dsh-llm/lib/index.js') as Row;
  class StubAdapter extends (llmMod['LlmAdapter'] as new () => Row) {
    providerInfo(id: string): Row { return { id, name: `sim ${id}` }; }
    providerRetryPolicy(): undefined { return undefined; }
    imageRequestPricing(): undefined { return undefined; }
    async resolveModel(provider: string, model: string): Promise<Row> {
      return { provider, id: model, name: `sim ${model}`,
        context: { contextWindow: WINDOW } };
    }
    stream(): never { throw new Error('offline stub'); }
  }
  const llm = new (llmMod['LlmRuntime'] as new (c: unknown) => Row)(ctx);
  (llm as unknown as { registerAdapter(p: string[], a: unknown): void })
    .registerAdapter([PROVIDER], new StubAdapter());
  const prunerMod = await load('dsh-compaction-tool-result-pruner/lib/index.js') as Row;
  ctx.plugin(prunerMod['ToolResultPruner']);
  const compactionMod = await load('dsh-compaction-basic/lib/index.js') as Row;
  new (compactionMod['BasicCompactionEngine'] as new (c: unknown, cfg: unknown) => Row)(ctx,
    { auto: true, retainRatio: 0.01 });
  for (let i = 0; i < 100 && typeof ctx.get?.('compaction') !== 'object'; i += 1) {
    await new Promise((done) => setTimeout(done, 20));
  }
  return {
    ctx, llm, live, load, disposes: [],
    meter: () => ((ctx.get('tokenMeter') as unknown as Row)['measure'](live, requestHeaderOf(live)) as Row)['totalTokens'] as number,
  };
}

function requestHeaderOf(live: RealSession): Row {
  return (live as unknown as { requestHeader(): Row }).requestHeader();
}

function step(live: RealSession, turn: number, stepNumber: number, usage: Row, resultText: string): void {
  const at = { turn, step: stepNumber };
  const callId = `call-${turn}-${stepNumber}`;
  live.append('request/header', { reason: 'step',
    header: { config: { provider: PROVIDER, model: MODEL } } });
  live.append('assistant/message', { ...at, stream: [], usage, message: {
    role: 'assistant', id: randomUUID(),
    source: { kind: 'model', provider: PROVIDER, model: MODEL },
    content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
  } }, { surfaceOp: 'append' });
  live.append('tool/result', { ...at, message: {
    role: 'tool', id: randomUUID(), toolCallId: callId, isError: false,
    source: { kind: 'tool' },
    content: [{ type: 'text', text: resultText }],
  } }, { surfaceOp: 'append' });
  live.append('step/end', at);
}

function seed(live: RealSession): void {
  live.append('request/context', { provider: PROVIDER, model: MODEL, contextWindow: WINDOW });
  live.append('turn/start', { turn: 1 });
  live.append('step/start', { turn: 1, step: 1 });
  live.append('system/message', { turn: 1, step: 1, message: {
    id: randomUUID(), role: 'system', content: [{ type: 'text', text: 'You are a careful agent.' }],
    source: { kind: 'system-prompt' },
  } }, { surfaceOp: 'append' });
  live.append('user/message', { role: 'user', id: randomUUID(), source: { kind: 'user' },
    content: [{ type: 'text', text: 'Read the file.' }] }, { surfaceOp: 'append' });
  live.append('user/message', { role: 'user', id: randomUUID(), source: { kind: 'user' },
    content: [{ type: 'text', text: 'Earlier notes. '.repeat(2_000) }] }, { surfaceOp: 'append' });
  step(live, 1, 1, { inputTokens: 397_400, outputTokens: 200, totalTokens: 397_600, cacheReadTokens: 0 },
    OVERSIZED);
}

async function boundary(host: Host, turn: number, stepNumber: number, usage: Row,
  resultText = 'small'): Promise<Row | null> {
  host.live.append('step/start', { turn, step: stepNumber });
  const answer = await preStep(host, turn, stepNumber);
  step(host.live, turn, stepNumber, usage, resultText);
  return answer;
}

async function preStep(host: Host, turn: number, stepNumber: number): Promise<Row | null> {
  return preStepWith(host, turn, stepNumber, []);
}

async function preStepWith(host: Host, turn: number, stepNumber: number, messages: Row[]): Promise<Row | null> {
  const { ctx, live } = host;
  const agent = { session: live, options: {} };
  const { scopeTarget } = await host.load('dsh-scope/lib/index.js') as Row;
  try {
    return await (ctx as unknown as {
      waterfall(target: unknown, name: string, payload: Row, fallback: () => Promise<Row>): Promise<Row>;
    }).waterfall(scopeTarget(agent, agent), 'agent/pre-step', {
      agent, messages, turn, step: stepNumber, signal: new AbortController().signal,
      modelSelection: { provider: PROVIDER, model: MODEL },
    }, () => Promise.resolve({ kind: 'enter', messages: [] })) as Row;
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
}

function typesBetween(live: RealSession, from: number): string[] {
  const types: string[] = [];
  for (let seq = from; seq < live.seq; seq += 1) types.push(String(live.eventAt(seq)?.['type']));
  return types;
}

async function mountProduct(host: Host, home: string): Promise<Row[]> {
  const journal: Row[] = [];
  const ctxLike = Object.create(host.ctx) as Row & Record<string, unknown>;
  const disposes: (() => void)[] = [];
  registered.length = 0;
  ctxLike.commands = { register(command: Row): void { registered.push(command); },
    list(): Row[] { return registered; } };
  ctxLike.effect = (register: () => unknown) => {
    const disposed = register();
    if (typeof disposed === 'function') disposes.push(disposed as () => void);
    return disposed;
  };
  await createRacoonsPlugin({
    storage: { root: join(home, 'storage') },
    journal: (record: RacoonsJournalRecord) => { journal.push(record as unknown as Row); },
    config: PLUGIN_CONFIG,
  } as unknown as Parameters<typeof createRacoonsPlugin>[0]).apply(ctxLike as never, {});
  host.disposes = disposes.reverse();
  return journal;
}

async function removeHome(home: string): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    try { rmSync(home, { recursive: true, force: true }); return; }
    catch { await new Promise((done) => setTimeout(done, 200)); }
  }
}

async function withHost(t: CaseContext, body: (host: Host, journal: Row[], home: string) => Promise<void>,
  prepare?: (host: Host, home: string) => void): Promise<void> {
  const host = await hostOf(t);
  if (host === null) return;
  const home = String(process.env.DSH_HOME);
  let journal: Row[] = [];
  try {
    seed(host.live);
    prepare?.(host, home);
    journal = await mountProduct(host, home);
    await body(host, journal, home);
  } finally {
    for (const dispose of host.disposes) {
      try { dispose(); } catch {  }
    }
    try { await (host.ctx as unknown as { stop?(): Promise<void> }).stop?.(); } catch {  }
    await new Promise((done) => setTimeout(done, 300));
    await removeHome(home);
  }
}

const kinds = (journal: Row[], kind: string): Row[] => journal.filter((row) => row['kind'] === kind);
const billed = (total: number): Row => ({ inputTokens: total - 1_100, outputTokens: 1_100,
  totalTokens: total, cacheReadTokens: 0 });
const trail = (journal: Row[]): string => journal
  .map((row) => `${String(row['kind'])}:${String(row['reason'] ?? row['decision'] ?? row['tierReason'] ?? '')}`)
  .join(',');

function nativeCompaction(host: Host, turn: number): void {
  const start = host.live.append('compaction/start', { compactionId: randomUUID(), turn });
  const end = host.live.append('compaction/end', { compactionId: randomUUID(), turn });
  const emit = (host.ctx as unknown as { emit(name: string, ...a: unknown[]): void });
  emit.emit('session/event', host.live, start);
  emit.emit('session/event', host.live, end);
}

test('a manual tier-1 press over the line, then a host compaction, then a tier 1 due: it fires and the chain starts', async (t) => {
  await withHost(t, async (host, journal) => {
    await boundary(host, 1, 2, billed(397_600));
    host.live.append('step/start', { turn: 1, step: 3 });
    const card = await press(host, 'cremate', 1, 3);
    assert.ok(card['kind'] !== 'error' || !/busy/i.test(String(card['text'])),
      `the press was taken: ${JSON.stringify(card).slice(0, 200)}`);
    const pressBoundary = journal.findIndex((row) => row['kind'] === 'prune-requested');
    assert.ok(pressBoundary >= 0, `the press registered its request: ${trail(journal).slice(-300)}`);
    step(host.live, 1, 3, billed(300_000), 'small');
    await boundary(host, 2, 1, billed(300_000));
    const held = kinds(journal, 'prune-threshold').filter((row) => row['t2Queued'] === true);
    assert.ok(held.length >= 1, `the press's pass armed the hold: ${trail(journal).slice(-400)}`);
    nativeCompaction(host, 2);
    await boundary(host, 2, 2, billed(120_000));
    await boundary(host, 2, 3, billed(220_100));
    await boundary(host, 2, 4, billed(400_100));
    const fired = journal.filter((row) => row['kind'] === 'prune-threshold' && row['crossed'] === true);
    assert.ok(fired.length >= 1, `the later tier 1 fired by itself: ${trail(journal).slice(-600)}`);
    const reading = host.meter();
    assert.ok(reading >= POINT, `the reading ${reading} is at or over the point`);
    await boundary(host, 2, 5, billed(400_100));
    assert.equal(kinds(journal, 'tier-hijack').length, 1,
      `the chain started at the point: ${trail(journal).slice(-600)}`);
  });
});

test('a manual tier-1 press over the line, then the host point at the next boundary: the chain starts', async (t) => {
  await withHost(t, async (host, journal) => {
    await boundary(host, 1, 2, billed(397_600));
    host.live.append('step/start', { turn: 1, step: 3 });
    await press(host, 'cremate', 1, 3);
    step(host.live, 1, 3, billed(400_100), 'small');
    host.live.append('step/start', { turn: 2, step: 1 });
    const reading = host.meter();
    assert.ok(reading >= POINT, `the reading ${reading} is at or over the point`);
    await preStep(host, 2, 1);
    const held = kinds(journal, 'prune-threshold').filter((row) => row['t2Queued'] === true);
    assert.ok(held.length >= 1, `the press's pass armed the hold: ${trail(journal).slice(-400)}`);
    step(host.live, 2, 1, billed(400_100), 'small');
    assert.equal(kinds(journal, 'tier-hijack').length, 1,
      `the chain started with the press's hold standing: ${trail(journal).slice(-500)}`);
    assert.equal(kinds(journal, 'tier-hijack-off').length, 0, 'no gate refusal');
  });
});

test('the live two-step shape: the prune stands the chain down at step 1 and the chain starts at step 2', async (t) => {
  await withHost(t, async (host, journal) => {
    host.live.append('step/start', { turn: 1, step: 2 });
    const before = host.meter();
    assert.ok(before >= POINT, `step 1 reads ${before}, at or over the point`);
    await preStep(host, 1, 2);
    const prune = kinds(journal, 'tier-hijack-prune');
    assert.equal(prune.length, 1, `one prune row: ${trail(journal).slice(-300)}`);
    assert.equal(prune[0]?.['decision'], 'stand-down');
    assert.equal(kinds(journal, 'tier-hijack').length, 0, 'no chain row at step 1');
    step(host.live, 1, 2, { inputTokens: 399_373, outputTokens: 1_103, totalTokens: 400_476, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 3 });
    const reading = host.meter();
    assert.ok(reading >= POINT, `step 2 reads ${reading}, at or over the point`);
    await preStep(host, 1, 3);
    assert.equal(kinds(journal, 'tier-hijack').length, 1,
      `the chain started at step 2: ${trail(journal).slice(-600)}`);
    assert.equal(kinds(journal, 'tier-hijack-off').length, 0, 'no gate refusal');
  });
});

function modelSelection(host: Host, reasoningEffort: string): void {
  const row = host.live.append('model/selection',
    { provider: PROVIDER, model: MODEL, reasoningEffort });
  const emit = (host.ctx as unknown as { emit(name: string, ...a: unknown[]): void });
  try { emit.emit('session/event', host.live, row); } catch {  }
}

test('a model/selection on the same route, then the point due before the next request: the chain starts', async (t) => {
  await withHost(t, async (host, journal) => {
    await boundary(host, 1, 2, billed(400_204));
    assert.equal(kinds(journal, 'tier-hijack-prune').length, 1, `one prune row: ${trail(journal).slice(-300)}`);
    modelSelection(host, 'high');
    host.live.append('step/start', { turn: 1, step: 3 });
    const reading = host.meter();
    assert.ok(reading >= POINT, `the reading ${reading} is at or over the point`);
    await preStep(host, 1, 3);
    assert.equal(kinds(journal, 'tier-hijack').length, 1,
      `the chain started after the event: ${trail(journal).slice(-500)}`);
    assert.equal(kinds(journal, 'tier-hijack-off').length, 0, 'no gate refusal');
  });
});

test('a model/selection on the same route, then one request, then the point: the chain starts', async (t) => {
  await withHost(t, async (host, journal) => {
    await boundary(host, 1, 2, billed(400_204));
    modelSelection(host, 'high');
    await boundary(host, 1, 3, billed(400_476));
    host.live.append('step/start', { turn: 1, step: 4 });
    const reading = host.meter();
    assert.ok(reading >= POINT, `the reading ${reading} is at or over the point`);
    await preStep(host, 1, 4);
    assert.ok(kinds(journal, 'tier-hijack').length >= 1,
      `the chain started a request after the event: ${trail(journal).slice(-500)}`);
    assert.equal(kinds(journal, 'tier-hijack-off').length, 0, 'no gate refusal');
  });
});

runSuite(import.meta.url);
