import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runSuite, test } from './support/cases.mjs';
import { createRacoonsPlugin, pointReadingOf, resolveSessionStorage } from '../src/plugin.js';
import type { RacoonsJournalRecord } from '../src/plugin.js';
import { createDshHost } from './support/dsh-hijack-host.js';
import type { CaseContext, Host, RealSession, Row } from './support/dsh-hijack-host.js';

const WINDOW = 500_000;
const POINT = 400_000;
const PROVIDER = 'sim-provider';
const MODEL = 'sim-model';
const OVERSIZED = 'x'.repeat(12_000);
let routeHasWindow = true;
let answerAfterMs = 0;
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
function overThePoint(host: Host, stepNumber: number): void {
  step(host.live, 1, stepNumber, { inputTokens: 399_000, outputTokens: 1_100, totalTokens: 400_100, cacheReadTokens: 0 }, 'small');
  host.live.append('step/start', { turn: 1, step: stepNumber + 1 });
}

const PLUGIN_CONFIG = {
  barBytes: 512, enforcement: 'apply', contextWindowTokens: WINDOW, tieredCompaction: true,
  pruneAskScope: 'expanded', pruneThresholdTokens: 100_000,
  entryAskTrigger: { mode: 'off' }, nativeCompactionBackstop: true,
  judgeTimeoutMs: 500,
};

const HOST_WINDOW = { ...PLUGIN_CONFIG, contextWindowTokens: null };

async function hostOf(t: CaseContext, pruner = true, preset = false): Promise<Host | null> {
  return createDshHost(t, { provider: PROVIDER, pruner, preset,
    modelWindow: async () => {
      if (answerAfterMs > 0) await new Promise(done => setTimeout(done, answerAfterMs));
      return routeHasWindow ? (preset ? 400_000 : WINDOW) : undefined;
    },
  });
}

function step(live: RealSession, turn: number, stepNumber: number, usage: Row, resultText: string, maxTokens?: number): void {
  const at = { turn, step: stepNumber };
  const callId = `call-${turn}-${stepNumber}`;
  live.append('request/header', { reason: 'step',
    header: { config: { provider: PROVIDER, model: MODEL, ...(maxTokens ? { maxTokens } : {}) } } });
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

function seed(live: RealSession, preset = false): void {
  live.append('request/context', { provider: PROVIDER, model: MODEL, contextWindow: preset ? 400_000 : WINDOW });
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
  const inputTokens = preset ? 70_000 : 397_400;
  step(live, 1, 1, { inputTokens, outputTokens: 200, totalTokens: inputTokens + 200, cacheReadTokens: 0 },
    preset ? 'small' : OVERSIZED, preset ? 256_000 : undefined);
  if (!preset) live.append('step/start', { turn: 1, step: 2 });
}

async function preStep(host: Host, turn: number, stepNumber: number): Promise<Row | null> {
  return preStepWith(host, turn, stepNumber, []);
}

async function preStepWith(host: Host, turn: number, stepNumber: number, messages: Row[]): Promise<Row | null> {
  const { ctx, agent } = host;
  const { scopeTarget } = await host.load('dsh-scope/lib/index.js') as Row;
  return ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', {
    agent, messages, turn, step: stepNumber, signal: new AbortController().signal,
    modelSelection: { provider: PROVIDER, model: MODEL },
  }, () => Promise.resolve({ kind: 'enter', messages: [] })) as Promise<Row>;
}

function typesBetween(live: RealSession, from: number): string[] {
  const types: string[] = [];
  for (let seq = from; seq < live.seq; seq += 1) types.push(String(live.eventAt(seq)?.['type']));
  return types;
}

async function mountProduct(t: CaseContext, host: Host, home: string,
  config: Row = PLUGIN_CONFIG): Promise<Row[]> {
  const journal: Row[] = [];
  const ctxLike = Object.create(host.ctx) as Row & Record<string, unknown>;
  registered.length = 0;
  ctxLike.commands = { register(command: Row): void { registered.push(command); },
    list(): Row[] { return registered; } };
  ctxLike.effect = (register: () => unknown) => {
    const disposed = register();
    if (typeof disposed === 'function') t.after(disposed as () => void);
    return disposed;
  };
  await createRacoonsPlugin({
    storage: { root: join(home, 'storage') },
    journal: (record: RacoonsJournalRecord) => { journal.push(record as unknown as Row); },
    config,
  } as unknown as Parameters<typeof createRacoonsPlugin>[0]).apply(ctxLike as never, {});
  return journal;
}

async function withHost(t: CaseContext, body: (host: Host, journal: Row[], home: string) => Promise<void>,
  product = true, prepare?: (host: Host, home: string) => void,
  config: Row = PLUGIN_CONFIG,
  pruner: 'present' | 'late' | 'absent' = 'present', preset = false): Promise<void> {
  routeHasWindow = true;
  answerAfterMs = 0;
  const host = await hostOf(t, pruner === 'present', preset);
  if (host === null) return;
  const { home } = host;
  seed(host.live, preset);
  prepare?.(host, home);
  const journal = product ? await mountProduct(t, host, home, config) : [];
  await body(host, journal, home);
}

const kinds = (journal: Row[], kind: string): Row[] => journal.filter((row) => row['kind'] === kind);

test('ISSUE-1461: the preset host point takes the jump before native compaction', async (t) => {
  await withHost(t, async (host, journal) => {
    assert.equal(host.ctx.get('compaction'), undefined);
    assert.equal(host.ctx.get('toolResultPruner'), undefined);
    assert.ok(host.meter() < 78_464);
    await preStep(host, 1, 2);
    host.live.append('step/start', { turn: 1, step: 2 });
    step(host.live, 1, 2,
      { inputTokens: 75_000, outputTokens: 1_000, totalTokens: 76_000, cacheReadTokens: 0 },
      OVERSIZED, 256_000);
    const before = host.meter();
    assert.ok(before >= 78_464 && before < 100_000);
    const from = host.live.seq;
    await preStep(host, 1, 3);
    const prune = kinds(journal, 'tier-hijack-prune').at(-1);
    assert.equal(prune?.['source'], 'host');
    assert.equal(prune?.['thresholdTokens'], 78_464);
    assert.ok(host.meter() < 78_464);
    assert.deepEqual(typesBetween(host.live, from), ['compaction/prune', 'tool/result']);
    host.live.append('step/start', { turn: 1, step: 3 });
    step(host.live, 1, 3,
      { inputTokens: 79_000, outputTokens: 1_000, totalTokens: 80_000, cacheReadTokens: 0 },
      'small', 256_000);
    assert.ok(host.meter() >= 78_464 && host.meter() < 100_000);
    await preStep(host, 1, 4);
    assert.equal(kinds(journal, 'tier-hijack').length, 1);
    const t1 = journal.findIndex(row => row['kind'] === 'tier-hijack-t1');
    const native = journal.findIndex(row => row['kind'] === 'native-compaction');
    assert.ok(t1 >= 0 && (native === -1 || t1 < native), 'tier 1 ran before any native compaction');
  }, true, undefined, HOST_WINDOW, 'present', true);
});

test('ISSUE-1466: a lower reply limit takes effect at the next header in a resumed session', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    for (const [index, totalTokens] of [78_974, 79_130, 78_603, 78_469, 81_478].entries()) {
      const n = index + 2;
      host.live.append('step/start', { turn: 1, step: n });
      step(host.live, 1, n,
        { inputTokens: totalTokens - 500, outputTokens: 500, totalTokens, cacheReadTokens: 0 },
        'small', 88_000);
      assert.ok(host.meter() >= 78_464 && host.meter() < 100_000);
      await preStep(host, 1, n + 1);
      assert.equal(kinds(journal, 'prune-threshold').at(-1)?.['hostPoint'], 246_464);
    }
    assert.equal(kinds(journal, 'tier-hijack-t1').length, 0);
    assert.equal(kinds(journal, 'native-compaction').length, 0);
  }, true, undefined, HOST_WINDOW, 'present', true);
});

test('a model whose automatic cremate is off stands the whole chain out at the host point',
  { timeout: 20000 }, async (t) => {
    const config = {
      ...PLUGIN_CONFIG,
      modelSettings: {
        differentiateModels: true, subagentsInheritParent: false,
        models: { [`${PROVIDER}/${MODEL}`]: { enabled: false } },
      },
    };
    await withHost(t, async (host, journal) => {
      await preStep(host, 1, 2);
      overThePoint(host, 2);
      const seq = host.live.seq;
      await preStep(host, 1, 3);
      const off = kinds(journal, 'tier-hijack-off');
      assert.equal(off.at(-1)?.['reason'], 'automatic-trigger-off',
        `the row names the model's switch: ${JSON.stringify(off).slice(0, 500)}`);
      assert.equal(kinds(journal, 'tier-hijack').length, 0, 'the chain did not start');
      assert.ok(typesBetween(host.live, seq).includes('compaction/start'),
        "the host's own compaction ran on the boundary the chain stood out");
    }, true, undefined, config);
  });
test('the product mounts its probe on the host meter: the reading over the point is host scale', async (t) => {
  await withHost(t, async (host) => {
    const reading = host.meter();
    assert.ok(reading >= POINT, `the seeded reading ${reading} is at or over the point ${POINT}`);
  });
});

test('the boundary before the request: the product prunes the oversized result and stands down under the point', async (t) => {
  await withHost(t, async (host, journal) => {
    const before = host.meter();
    const seq = host.live.seq;
    await preStep(host, 1, 2);
    const prune = kinds(journal, 'tier-hijack-prune');
    assert.equal(prune.length, 1, `one prune row: before ${before}, after ${host.meter()}, rows ${typesBetween(host.live, seq).join(',')}, journal ${journal.map((row) => String(row['kind'])).join(',')}`);
    assert.equal(prune[0]?.['decision'], 'stand-down');
    assert.equal(prune[0]?.['source'], 'host');
    assert.ok(Number(prune[0]?.['reading']) < POINT, 'the re-measured depth is under the point');
    assert.equal(kinds(journal, 'tier-hijack').length, 0, 'no chain row: the chain did not start');
    assert.deepEqual(typesBetween(host.live, seq), ['compaction/prune', 'tool/result']);
    assert.ok(before >= POINT);
  });
});

test('ISSUE-1457: a pruner published after the mount is used at the qualifying hijack', async (t) => {
  await withHost(t, async (host, journal) => {
    await host.publishPruner();
    const before = host.meter();
    await preStep(host, 1, 2);
    const prune = kinds(journal, 'tier-hijack-prune');
    assert.equal(prune.length, 1,
      `one host prune row: before ${before}, after ${host.meter()}, journal ${journal.map((row) => String(row['kind'])).join(',')}`);
    assert.equal(prune[0]?.['decision'], 'stand-down',
      'the late pruner lowered the reading below the host point');
    assert.equal(prune[0]?.['source'], 'host', 'the row names the host pruner');
    assert.ok(Number(prune[0]?.['reading']) < POINT, 'the re-measured depth is under the point');
    assert.equal(kinds(journal, 'tier-hijack').length, 0,
      'no tier 2 or tier 3 work followed the host prune');
  }, true, undefined, PLUGIN_CONFIG, 'late');
});

test('ISSUE-1457: a host with no pruner proceeds at the depth reading', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    assert.equal(kinds(journal, 'tier-hijack-prune').length, 0,
      'no host prune row without a host pruner');
    assert.equal(kinds(journal, 'tier-hijack').length, 1,
      'the chain starts on the depth reading alone');
  }, true, undefined, PLUGIN_CONFIG, 'absent');
});

test('the next boundary: prompt plus output over the point starts the chain before the host compacts', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    step(host.live, 1, 2, { inputTokens: 399_000, outputTokens: 1_100, totalTokens: 400_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 3 });
    const reading = host.meter();
    assert.ok(reading >= POINT, `the reading ${reading} is at or over the point ${POINT}`);
    const seq = host.live.seq;
    await preStep(host, 1, 3);
    assert.equal(kinds(journal, 'tier-hijack').length, 1, 'the chain started: its row stands');
    assert.equal(kinds(journal, 'tier-hijack-off').length, 0, 'no gate refusal');
    const rows = typesBetween(host.live, seq);
    assert.notEqual(rows[0], 'compaction/start', `rows after the chain: ${rows.join(',')}`);
    assert.equal(kinds(journal, 'tier-hijack-t1').length, 1, 'the forced tier-1 pass ran');
  });
});

test('control: with no product mounted the host compacts on the same boundary', async (t) => {
  await withHost(t, async (host) => {
    await preStep(host, 1, 2);
    step(host.live, 1, 2, { inputTokens: 399_000, outputTokens: 1_100, totalTokens: 400_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 3 });
    const seq = host.live.seq;
    await preStep(host, 1, 3);
    assert.ok(typesBetween(host.live, seq).includes('compaction/start'),
      `the host wrote its compaction start: reading ${host.meter()}, rows ${typesBetween(host.live, seq).join(',')}`);
  }, false);
});

test('a due host point the gate refuses is named: a typed manual request writes tier-hijack-off', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    step(host.live, 1, 2, { inputTokens: 399_000, outputTokens: 1_100, totalTokens: 400_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 3 });
    const typed = host.live.append('user/message', { role: 'user', id: randomUUID(), source: { kind: 'user' },
      content: [{ type: 'text', text: '/cremate' }] }, { surfaceOp: 'append' });
    (host.ctx as unknown as { emit(name: string, ...a: unknown[]): void })
      .emit('session/event', host.live, typed);
    const seq = host.live.seq;
    await preStep(host, 1, 3);
    const off = kinds(journal, 'tier-hijack-off');
    assert.equal(off.length, 1, `one row names the refusal: ${JSON.stringify(journal.filter((row) => row['kind'] === 'tier-hijack-off')).slice(0, 500)}`);
    assert.equal(off[0]?.['reason'], 'manual-request');
    assert.equal(off[0]?.['source'], 'host');
    assert.equal(kinds(journal, 'tier-hijack').length, 0, 'the chain did not start');
    assert.ok(typesBetween(host.live, seq).includes('compaction/start'),
      'the host compacted on the pre-step the gate refused');
  });
});

test('an automatic tier-1 pass that ends over the line does not silence the chain at the host point', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    step(host.live, 1, 2, { inputTokens: 249_000, outputTokens: 1_100, totalTokens: 250_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 3 });
    await preStep(host, 1, 3);
    step(host.live, 1, 3, { inputTokens: 353_900, outputTokens: 1_100, totalTokens: 355_000, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 4 });
    await preStep(host, 1, 4);
    const afterPass = host.meter();
    step(host.live, 1, 4, { inputTokens: 399_000, outputTokens: 1_100, totalTokens: 400_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 1, step: 5 });
    const reading = host.meter();
    assert.ok(reading >= POINT, `the reading ${reading} is at or over the point`);
    await preStep(host, 1, 5);
    assert.equal(kinds(journal, 'tier-hijack').length, 1, `the chain started after the pass: reading ${reading}, after the pass ${afterPass}, all ${journal.map((row) => String(row['kind'])).join(',')}`);
    assert.equal(kinds(journal, 'tier-hijack-off').length, 0, 'no gate refusal');
    const held = journal.findIndex((row) => row['kind'] === 'prune-threshold'
      && row['t1Failed45'] === true && row['t2Queued'] === true);
    const chain = journal.findIndex((row) => row['kind'] === 'tier-hijack');
    assert.ok(held >= 0 && held < chain, `a pass ended over the line before the chain: held ${held}, chain ${chain}`);
  });
});

test('a session policy that turns automatic passes off is named at the due host point', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    overThePoint(host, 2);
    await preStep(host, 1, 3);
    const off = kinds(journal, 'tier-hijack-off');
    assert.ok(off.length >= 1, 'each boundary at the point is named');
    assert.equal(off[off.length - 1]?.['step'], 3);
    assert.equal(off[off.length - 1]?.['reason'], 'automatic-trigger-off');
    const last = off[off.length - 1];
    assert.equal(last?.['source'], 'host');
    assert.equal(last?.['window'], WINDOW, 'the row names the window');
    assert.equal(last?.['windowSource'], 'host-model-info');
    assert.equal(kinds(journal, 'tier-hijack').length, 0, 'the chain did not start');
  }, true, (host, home) => {
    const dir = join(home, 'storage', 'sessions', host.live.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ enabled: false }));
  }, HOST_WINDOW);
});

test('the host has not answered yet: the boundary stands aside and prices nothing', { timeout: 60_000 }, async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    const off = kinds(journal, 'tier-hijack-off');
    assert.equal(off[0]?.['reason'], 'window-unknown',
      'the step stands aside and names the unknown window first');
    assert.ok(off.every((row) => row['window'] === null), 'no window is claimed');
    assert.equal(kinds(journal, 'tier-hijack-prune').length, 0,
      'no host point is priced against a guess');
    await new Promise((done) => setTimeout(done, 900));
    const seq = host.live.seq;
    await preStep(host, 1, 3);
    assert.equal(kinds(journal, 'tier-hijack-prune').length, 0,
      `no host point is priced: rows ${typesBetween(host.live, seq).join(',')}`);
  }, true, () => { answerAfterMs = 200; }, HOST_WINDOW);
});

test('a route whose model info names no window is named once, and nothing automatic runs', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    overThePoint(host, 2);
    await preStep(host, 1, 3);
    const off = kinds(journal, 'tier-hijack-off');
    assert.ok(off.some((row) => row['reason'] === 'window-unknown'),
      `the unknown window is named: ${journal.map((row) => `${row['kind']}:${row['reason'] ?? row['decision'] ?? row['source'] ?? ''}`).join(',')}`);
    assert.equal(off[0]?.['window'], null);
    assert.equal(off[0]?.['windowSource'], 'unknown');
    assert.equal(off[0]?.['provider'], PROVIDER, 'the row names the route');
    assert.equal(kinds(journal, 'tier-hijack').length, 0, 'the chain did not start');
    routeHasWindow = true;
  }, true, () => { routeHasWindow = false; }, HOST_WINDOW);
});

test('a manual tier-2 press in a turn without a step leaves the later automatic tier 1 and the chain free', async (t) => {
  await withHost(t, async (host, journal) => {
    await preStep(host, 1, 2);
    step(host.live, 1, 2, { inputTokens: 249_000, outputTokens: 1_100, totalTokens: 250_100, cacheReadTokens: 0 }, 'small');
    const card = await press(host, 'cremate-t2', 2, 1);
    assert.ok(card['kind'] !== 'error' || !/busy/i.test(String(card['text'])),
      `the press was taken: ${JSON.stringify(card).slice(0, 200)}`);
    host.live.append('step/start', { turn: 3, step: 1 });
    step(host.live, 3, 1, { inputTokens: 249_000, outputTokens: 1_100, totalTokens: 250_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 3, step: 2 });
    await preStep(host, 3, 2);
    step(host.live, 3, 2, { inputTokens: 399_000, outputTokens: 1_100, totalTokens: 400_100, cacheReadTokens: 0 }, 'small');
    host.live.append('step/start', { turn: 3, step: 3 });
    const windowStore = new Map<string, number>([[`${PROVIDER}\u0000${MODEL}`, WINDOW]]);
    const pressProbe = await (await import('../src/plugin.js')).createHostCompactionProbe(
      host.ctx as never, host.ctx.get('llm') as never,
      (provider: string, model: string) => windowStore.get(`${provider}\u0000${model}`) ?? null)(
      host.live as never, { reading: 0, windowTokens: WINDOW });
    assert.ok(pressProbe.found && pressProbe.reading >= POINT, 'the host point is due on the later turn');
    await preStep(host, 3, 3);
    const kindsSeen = journal.map((row) => `${String(row['kind'])}:${String(row['reason'] ?? row['decision'] ?? '')}`).join(',');
    const pressed = journal.findIndex((row) => row['kind'] === 'prune-requested');
    const observed = journal.slice(pressed + 1).filter((row) => row['kind'] === 'prune-threshold').length;
    const chain = journal.filter((row) => row['kind'] === 'tier-hijack' && row['turn'] === 3 && row['step'] === 3).length;
    assert.ok(observed >= 1, `the automatic observations ran after the press: ${kindsSeen.slice(-260)}`);
    assert.equal(chain, 1, `the chain started at the host point of the later turn: ${kindsSeen.slice(-200)}`);
    assert.equal(kinds(journal, 'tier-hijack-off')
      .filter((row) => row['reason'] === 'manual-request' || row['reason'] === 'cremate-command-step').length, 0,
      'no press flag refused an automatic action');
  });
});

test('the default plugin writes its journal into the session folder', async (t) => {
  const host = await hostOf(t);
  if (host === null) return;
  const { home } = host;
  const root = join(home, 'storage-root');
  mkdirSync(root, { recursive: true });
  const legacy = join(root, 'cremator-events.jsonl');
  writeFileSync(legacy, '{"kind":"legacy-mount","atMs":1,"sessionId":"an-old-session"}\n', 'utf8');
  const before = readFileSync(legacy, 'utf8');
  seed(host.live);
  const plugin = (await import('../src/plugin.js')).default as unknown as {
    apply(ctx: unknown, config: unknown): Promise<void>;
  };
  const ctxLike = Object.create(host.ctx) as Row;
  await plugin.apply(ctxLike, { ...PLUGIN_CONFIG, crematorStorageRoot: root });
  await preStep(host, 1, 2);
  const file = join(dirname(resolveSessionStorage(root, host.live.id).databasePath),
    'cremator-events.jsonl');
  assert.ok(existsSync(file), `the session journal ${file} stands`);
  const rows = readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
  assert.ok(rows.some((row) => row['kind'] === 'tier-hijack-prune'), 'the prune row is in the session file');
  assert.ok(rows.every((row) => typeof row['atMs'] === 'number'), 'every row is stamped');
  assert.equal(readFileSync(legacy, 'utf8'), before, 'the old shared file is untouched');
  const mountFile = join(root, 'mount-journal.jsonl');
  assert.ok(existsSync(mountFile), `the mount journal ${mountFile} stands`);
  const mountRows = readFileSync(mountFile, 'utf8').split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
  assert.ok(mountRows.some((row) => row['kind'] === 'mounted'), 'the mount line is in the mount journal');
  assert.ok(mountRows.every((row) => typeof row['sessionId'] !== 'string'),
    'no session row is in the mount journal');
});

test('ISSUE-1372: the point is priced from the surface the host is about to send', () => {
  assert.equal(pointReadingOf(398_865, 2_380, 164_537), 401_245,
    'the billed prompt plus the output that request produced');
  assert.equal(pointReadingOf(null, 2_380, 164_537), 164_537,
    'a local estimate already describes the live surface, output included');
  assert.equal(pointReadingOf(398_865, null, 164_537), 398_865,
    'no output row yet: the billed prompt is all there is');
});

runSuite(import.meta.url);
