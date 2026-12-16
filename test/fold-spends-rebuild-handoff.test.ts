import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import type { MountJournal } from '../src/journal-kinds.js';
import { readRebuildHandoff, writeRebuildHandoff } from '../src/mount-state.js';
import type { RebuildHandoffFact } from '../src/mount-state.js';
import { installedDshTree } from './dsh-tree.js';
import { createDshSessionServices } from './support/dsh-session-fixture.js';


const WINDOW = 500_000;
const PROVIDER = 'sim-provider';
const MODEL = 'sim-model';
const OVERSIZED = 'x'.repeat(12_000);
const registered: Row[] = [];

const PLUGIN_CONFIG = {
  barBytes: 512, enforcement: 'apply', contextWindowTokens: null,
  tieredCompaction: { keepReasoningTurns: 1 },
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
  const home = mkdtempSync(join(tmpdir(), 'cremator-fold-handoff-'));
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
  const { live } = await services.open<RealSession>(`fold-spends-handoff-${randomUUID()}`, join(home, 'work'));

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

async function dispatchRequest(host: Host, turn: number, stepNumber: number): Promise<Row | null> {
  const { ctx, live } = host;
  const agent = { session: live, options: {} };
  const { scopeTarget } = await host.load('dsh-scope/lib/index.js') as Row;
  try {
    return await (ctx as unknown as {
      waterfall(target: unknown, name: string, payload: Row, fallback: () => Promise<Row>): Promise<Row>;
    }).waterfall(scopeTarget(agent, agent), 'agent/request', {
      agent, turn, step: stepNumber, signal: new AbortController().signal,
    }, () => Promise.resolve({ provider: PROVIDER, model: MODEL })) as Row;
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
}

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

interface Mounted { readonly journal: RacoonsJournalRecord[]; readonly handoffs: Map<string, RebuildHandoff>; }

async function mountProduct(host: Host, home: string): Promise<Mounted> {
  const journal: RacoonsJournalRecord[] = [];
  const handoffs = new Map<string, RebuildHandoff>();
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
    journal: (record: RacoonsJournalRecord) => { journal.push(record); },
    config: PLUGIN_CONFIG,
    rebuildHandoffs: handoffs,
  } as unknown as Parameters<typeof createRacoonsPlugin>[0]).apply(ctxLike as never, {});
  host.disposes = disposes.reverse();
  return { journal, handoffs };
}

async function removeHome(home: string): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    try { rmSync(home, { recursive: true, force: true }); return; }
    catch { await new Promise((done) => setTimeout(done, 200)); }
  }
}

const kinds = (journal: readonly RacoonsJournalRecord[], kind: string): Row[] =>
  journal.filter((record) => record.kind === kind) as unknown as Row[];
const trail = (journal: readonly RacoonsJournalRecord[]): string => journal
  .map((row) => `${String(row.kind)}:${String((row as Row)['reason'] ?? (row as Row)['decision'] ?? '')}`)
  .join(',');
const billed = (total: number): Row => ({ inputTokens: total - 1_100, outputTokens: 1_100,
  totalTokens: total, cacheReadTokens: 0 });

function tailPage(live: RealSession): number {
  const at = (seq: number): Row | undefined => live.eventAt(seq);
  let count = 0;
  let turns = 0;
  for (let seq = live.seq - 1; seq >= 0; seq -= 1) {
    const event = at(seq);
    if (event === undefined) continue;
    const type = String(event['type']);
    if (type === 'turn/start') {
      if (count >= 50 && turns >= 2) return count;
      turns += 1;
      if (turns >= 2 && count >= 50) return count;
      continue;
    }
    if (type !== 'user/message' && type !== 'assistant/message') continue;
    if (event['surfaceOp'] !== 'append') continue;
    count += 1;
  }
  return count;
}
test('a landed manual fold spends the pending tier-1 batch: one replacement message, no reprint', async (t) => {
  const host = await hostOf(t);
  if (host === null) return;
  const home = String(process.env.DSH_HOME);
  try {
    seed(host.live);
    const mounted = await mountProduct(host, home);
    await boundary(host, 1, 2, billed(397_600));
    let nodeSeq = -1;
    for (let seq = 0; seq < host.live.seq; seq += 1) {
      const event = host.live.eventAt(seq);
      if (String(event?.['type']) !== 'user/message') continue;
      if (JSON.stringify(event?.['data'] ?? {}).includes('Earlier notes')) nodeSeq = seq;
    }
    assert.ok(nodeSeq >= 0, 'the seeded user message stands on the surface');
    const verdict = { unitId: 'unit-earlier-notes', kind: 'assistant-reasoning' as const,
      action: 'forgetall' as const, keepWhole: false, nodeSeq,
      digest: sha256Sync(toBytes('Earlier notes.')) };
    const batch: RebuildHandoff = { verdicts: [verdict], removedUnits: new Map() };
    mounted.handoffs.set(host.live.id, batch);
    const storageRoot = join(home, 'storage');
    const target = resolveSessionStorage(resolveStorage({ root: storageRoot }, undefined).root ?? storageRoot,
      host.live.id);
    const durable: MountJournal = (kind, fields) => {
      mounted.journal.push({ ...fields, kind } as unknown as RacoonsJournalRecord);
    };
    const fact: RebuildHandoffFact = { sessionId: host.live.id, verdicts: [verdict], removedUnits: [] };
    assert.equal(writeRebuildHandoff(target, fact, durable), true, 'the batch is stored as the durable fact');
    assert.ok(readRebuildHandoff(target, durable, host.live.id) !== null, 'the fact reads back before the fold');

    host.live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    host.live.append('turn/start', { turn: 2 });
    host.live.append('step/start', { turn: 2, step: 1 });
    step(host.live, 2, 1, billed(90_000), 'small');
    host.live.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    host.live.append('turn/start', { turn: 3 });
    host.live.append('step/start', { turn: 3, step: 1 });
    host.live.append('user/message', { role: 'user', id: randomUUID(), source: { kind: 'user' },
      content: [{ type: 'text', text: 'the current question' }] }, { surfaceOp: 'append' });
    const tailSeq = host.live.seq - 1;
    mounted.handoffs.set(host.live.id, { verdicts: [{ ...verdict, nodeSeq: tailSeq }],
      removedUnits: new Map() });
    const tailFact: RebuildHandoffFact = { sessionId: host.live.id,
      verdicts: [{ ...verdict, nodeSeq: tailSeq }], removedUnits: [] };
    assert.equal(writeRebuildHandoff(target, tailFact, durable), true,
      'the batch is stored against the node the fold keeps');
    const seqBeforePress = host.live.seq;
    host.live.append('step/start', { turn: 3, step: 1 });
    const card = await press(host, 'cremate-t2', 3, 1);
    const seqAfterFold = host.live.seq;
    assert.equal(kinds(mounted.journal, 't2-folded').length, 1,
      `the press folded: ${JSON.stringify(card).slice(0, 200)} / ${trail(mounted.journal).slice(-400)}`);
    assert.equal(String(card['kind']), 'success',
      `the card reports the fold: ${JSON.stringify(card).slice(0, 300)}`);

    const wrote = (kind: string): Row[] => {
      const rows: Row[] = [];
      for (let seq = seqBeforePress; seq < seqAfterFold; seq += 1) {
        const event = host.live.eventAt(seq);
        if (String(event?.['type']) === kind) rows.push(event as Row);
      }
      return rows;
    };
    const replacements = wrote('user/message').filter((event) => {
      const op = (event['surfaceOp'] as Row | undefined);
      return op !== undefined && typeof op === 'object' && op['op'] === 'replace';
    });
    assert.equal(replacements.length, 1,
      `the fold wrote one replacement message (found ${replacements.length})`);
    assert.equal(wrote('compaction/start').length, 1, 'the fold wrote the bracket start');
    assert.equal(wrote('compaction/summary').length, 1, 'the fold wrote the bracket summary');
    assert.equal(wrote('compaction/end').length, 1, 'the fold wrote the bracket end');
    const copies = [];
    for (let seq = seqBeforePress; seq < seqAfterFold; seq += 1) {
      const event = host.live.eventAt(seq);
      const data = (event?.['data'] ?? {}) as Row;
      if (data['crematorCopy'] === true) copies.push(seq);
    }
    assert.deepEqual(copies, [], 'the fold wrote no copy of any rebuilt row');

    assert.equal(mounted.handoffs.has(host.live.id), false,
      'the fold spends the in-memory batch');
    assert.equal(readRebuildHandoff(target, durable, host.live.id), null,
      'the fold clears the durable batch, so a reopen cannot re-arm it');
    const dispatch = await dispatchRequest(host, 3, 1);
    assert.equal(host.live.seq, seqAfterFold,
      `the request after the fold appends nothing: ${JSON.stringify(dispatch).slice(0, 200)}`);
    for (const kind of ['rebuild-applied', 'rebuild-withheld', 'rebuild-refused']) {
      assert.equal(kinds(mounted.journal, kind).length, 0,
        `no ${kind} line after the fold: ${trail(mounted.journal).slice(-400)}`);
    }

    assert.ok(tailPage(host.live) >= 2,
      `the tail page holds append-origin rows (${tailPage(host.live)})`);
  } finally {
    for (const dispose of host.disposes) {
      try { dispose(); } catch {  }
    }
    try { await (host.ctx as unknown as { stop?(): Promise<void> }).stop?.(); } catch {  }
    await new Promise((done) => setTimeout(done, 300));
    await removeHome(home);
  }
});

runSuite(import.meta.url);
