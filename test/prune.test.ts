import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import {
  ENTRY_ASK_END_ANCHOR, PRUNE_ASK_FINAL_LINE, PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT,
  PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT, PRUNE_ASK_JSONL_20_SLOT,
  PRUNE_ASK_SYSTEM_PROMPT, wireRequestHash,
} from '@cremator/core';
import type { PruneAskGrammar, WireRequest } from '@cremator/core';
import type { MountJournal } from '../src/journal-kinds.js';
import { createMainWireCapture } from '../src/main-wire.js';
import type { CapturedMainRequest } from '../src/main-wire.js';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession, RacoonsJournalSink,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { PRUNE_COMMAND, callFactsOf, runRecordOnlyPrune } from '../src/prune.js';
import type { DshToolCallArgumentsItem, DshToolResultItem } from '../src/envelope.js';
import type { Label, Row } from './rows.js';
import { runRows } from './rows.js';

const encoder = new TextEncoder();

const OVERSIZED = `${'y'.repeat(63)}\n`.repeat(40);
const DISTINCT = `${'distinct line\n'.repeat(6)}`;

const MAIN_SYSTEM = 'MAIN SYSTEM BYTES — the prune pass must never replace these';
const MAIN_TOOLS = [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }];
const HOST_MAIN = {
  system: MAIN_SYSTEM,
  tools: MAIN_TOOLS,
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read big.txt' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading it.' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'the oversized result bytes' }] },
  ],
};
const MAIN: WireRequest = { system: MAIN_SYSTEM, tools: MAIN_TOOLS, messages: [
  { role: 'user', text: 'read big.txt' },
  { role: 'assistant', text: 'Reading it.' },
  { role: 'tool', text: 'the oversized result bytes' },
] };

function fakeSession(id: string): DshMountSession & {
  readonly log: DshMountEvent[];
  readonly surfaceNodes: number[];
} {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const session = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes }; },
    get log() { return log; },
    get surfaceNodes() { return surfaceNodes; },
    requestHeader: () => ({ config: { provider: 'a6', model: 'prune-model' } }),
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      return event;
    },
  };
  return session;
}

function seedRead(session: ReturnType<typeof fakeSession>, params: {
  turn: number; callId: string; target: string; body: string; meta?: unknown;
}): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: 1 });
  session.append('system/message', { turn: params.turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(params.turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text(`read ${params.target}`)],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` },
  { surfaceOp: 'append' });
  session.append('tool/call', { turn: params.turn, step: 1, callId: params.callId,
    name: 'read', arguments: JSON.stringify({ file_path: params.target }) });
  session.append('assistant/message', { turn: params.turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [text('reading'), { type: 'tool-call', id: params.callId, name: 'read',
      arguments: JSON.stringify({ file_path: params.target }) }],
    id: `asst-${params.callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: params.turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: params.callId }, toolCallId: params.callId,
    content: [text(params.body)], isError: false, id: `result-${params.callId}` },
  ...(params.meta === undefined ? {} : { meta: params.meta }) }, { surfaceOp: 'append' });
  session.append('step/end', { turn: params.turn, step: 1 });
  session.append('turn/end', { turn: params.turn });
}

function seedWrite(session: ReturnType<typeof fakeSession>, params: {
  turn: number; callId: string; target: string;
}): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  session.append('turn/start', { turn: params.turn });
  session.append('step/start', { turn: params.turn, step: 1 });
  session.append('user/message', { content: [text(`write ${params.target}`)],
    source: { kind: 'user' }, role: 'user', id: `user-${String(params.turn)}` },
  { surfaceOp: 'append' });
  session.append('tool/call', { turn: params.turn, step: 1, callId: params.callId,
    name: 'write', arguments: JSON.stringify({ file_path: params.target }) });
  session.append('assistant/message', { turn: params.turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [text('writing'), { type: 'tool-call', id: params.callId, name: 'write',
      arguments: JSON.stringify({ file_path: params.target }) }],
    id: `asst-${params.callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: params.turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: params.callId }, toolCallId: params.callId,
    content: [text('wrote it')], isError: false, id: `result-${params.callId}` } },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: params.turn, step: 1 });
  session.append('turn/end', { turn: params.turn });
}

function seedFixture(session: ReturnType<typeof fakeSession>): void {
  seedRead(session, { turn: 1, callId: 'c1', target: 'big.txt', body: OVERSIZED });
  seedRead(session, { turn: 2, callId: 'c2', target: 'big.txt', body: OVERSIZED });
  seedRead(session, { turn: 3, callId: 'c3', target: 'small.txt', body: DISTINCT });
}

function textChunks(text: string): DshLlmChunk[] {
  return [
    { type: 'text-delta', index: 0, text: text.slice(0, 7) },
    { type: 'text-delta', index: 0, text: text.slice(7) },
    { type: 'finish', reason: 'stop' },
  ];
}

interface FakeLlm {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
}

function fakeLlm(answer: string | readonly string[]): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  const texts = typeof answer === 'string' ? [answer] : [...answer];
  let index = 0;
  return {
    calls,
    stream(options) {
      calls.push(options);
      const text = texts[Math.min(index, texts.length - 1)] ?? '';
      index += 1;
      return (async function* emit() { for (const chunk of textChunks(text)) yield chunk; })();
    },
  };
}

function collector(): { records: { kind: string; [field: string]: unknown }[];
  sink: RacoonsJournalSink; journal: MountJournal } {
  const records: { kind: string; [field: string]: unknown }[] = [];
  return {
    records,
    sink: record => { records.push({ ...record }); },
    journal: (kind, fields) => { records.push({ kind, ...fields }); },
  };
}

function textOfMessage(message: unknown): string {
  const content = (message as { content?: { text?: string }[] } | undefined)?.content;
  return content?.[0]?.text ?? '';
}

interface MountSetup {
  readonly session: ReturnType<typeof fakeSession>;
  readonly mount: ReturnType<typeof createRacoonsMount>;
  readonly entry: Awaited<ReturnType<ReturnType<typeof createRacoonsMount>['sessionFor']>>;
  readonly records: ReturnType<typeof collector>;
  readonly seed: () => CapturedMainRequest | null;
  readonly mutationSpy: { applies: number; setTranscript: number };
  readonly appendSpy: { appends: number };
}

async function setup(id: string, params: {
  llm?: FakeLlm; barBytes?: number; records?: ReturnType<typeof collector>;
}): Promise<MountSetup> {
  const session = fakeSession(id);
  seedFixture(session);
  const appendSpy = { appends: 0 };
  const append = session.append.bind(session);
  session.append = (type, data, options = {}) => {
    appendSpy.appends += 1;
    return append(type, data, options);
  };
  const records = params.records ?? collector();
  const mainWire = createMainWireCapture();
  mainWire.note({ sessionId: session.id, ...HOST_MAIN });
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: params.barBytes ?? 64, capBytes: 1 << 20,
      episodeNoNewPathSteps: null }),
    storage: resolveStorage(undefined), journal: records.sink, mainWire,
    ...params.llm === undefined ? {} : { llm: params.llm },
  });
  const entry = await mount.sessionFor(session.id, session);
  for (const event of session.log) mount.observe(session, event);
  const mutationSpy = { applies: 0, setTranscript: 0 };
  const apply = entry.port.apply.bind(entry.port);
  entry.port.apply = async request => { mutationSpy.applies += 1; return apply(request); };
  const setTranscript = entry.port.setTranscript.bind(entry.port);
  entry.port.setTranscript = items => { mutationSpy.setTranscript += 1; setTranscript(items); };
  return { session, mount, entry, records, mutationSpy, appendSpy,
    seed: () => mainWire.last(entry.sessionId) };
}

async function passOver(setupResult: MountSetup, params: {
  llm?: FakeLlm; round?: number; records: ReturnType<typeof collector>;
  settledNodeIds?: ReadonlySet<string>; grammar?: PruneAskGrammar;
  askScope?: 'results' | 'expanded'; turns?: 'single' | 'per-kind';
}) {
  const { mount, entry, session } = setupResult;
  mount.syncTranscript(entry, session);
  return runRecordOnlyPrune({
    sessionId: entry.sessionId,
    snapshot: await entry.port.snapshot(),
    transcript: entry.port.transcript(),
    scopeTranscript: entry.port.scopeTranscript(),
    round: params.round ?? 1,
    barBytes: 64,
    episodeNoNewPathSteps: null,
    ...params.llm === undefined ? {} : { llm: params.llm },
    ...params.settledNodeIds === undefined ? {} : { settledNodeIds: params.settledNodeIds },
    ...params.grammar === undefined ? {} : { grammar: params.grammar },
    ...params.askScope === undefined ? {} : { askScope: params.askScope },
    ...params.turns === undefined ? {} : { turns: params.turns },
    route: () => ({ provider: 'a6', model: 'prune-model' }),
    seed: setupResult.seed,
    journal: params.records.journal,
  });
}

function recordOf(records: ReturnType<typeof collector>) {
  return records.records.find(record => record['kind'] === 'prune-recorded');
}

function telemetryOf(records: ReturnType<typeof collector>) {
  return records.records.filter(record => record['kind'] === 'telemetry')
    .map(record => record['event'] as { kind?: string });
}




function askTextOf(call: DshLlmStreamOptions | undefined): string {
  return textOfMessage((call?.messages as readonly unknown[])?.at(-1));
}

function correctionOf(call: DshLlmStreamOptions | undefined): string[] {
  const text = askTextOf(call);
  if (!text.includes('Your previous answer could not be applied')) return [];
  return text.split('\n');
}

function silentLlm(calls: DshLlmStreamOptions[]): FakeLlm {
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* silent(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function deadStreamLlm(calls: DshLlmStreamOptions[]): FakeLlm {
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* boom(): AsyncGenerator<DshLlmChunk> {
        throw new Error('socket reset');
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

type PassOutcome = Awaited<ReturnType<typeof passOver>>;

interface AskScenario {
  readonly name: string;
  readonly id: string;
  readonly answers: readonly string[] | null;
  readonly sends: number;
  readonly deadStream?: boolean;
  check(context: {
    readonly llm: FakeLlm;
    readonly outcome: PassOutcome;
    readonly records: ReturnType<typeof collector>;
    readonly at: Label;
  }): void;
}

function askRow(scenario: AskScenario): Row {
  return {
    name: scenario.name,
    async run(at) {
      const llm = scenario.deadStream === true ? deadStreamLlm([])
        : scenario.answers === null ? silentLlm([]) : fakeLlm(scenario.answers);
      const setupResult = await setup(scenario.id, { llm });
      try {
        const outcome = await passOver(setupResult, { llm, records: setupResult.records });
        assert.equal(llm.calls.length, scenario.sends, at('the scripted number of sends'));
        for (let index = 1; index < llm.calls.length; index += 1) {
          const previous = llm.calls[index - 1];
          const current = llm.calls[index];
          assert.ok(previous !== undefined && current !== undefined,
            at(`request ${String(index + 1)} follows request ${String(index)}`));
          const earlier = previous.messages as readonly unknown[];
          const later = current.messages as readonly unknown[];
          for (let message = 0; message < earlier.length; message += 1) {
            assert.equal(JSON.stringify(later[message]), JSON.stringify(earlier[message]),
              at(`request ${String(index + 1)} repeats request ${String(index)}'s `
                + `message ${String(message)} byte for byte`));
          }
          assert.equal(current.system, llm.calls[0]?.system,
            at('system bytes are frozen per fork'));
        }
        scenario.check({ llm, outcome, records: setupResult.records, at });
      } finally {
        await setupResult.mount.close();
      }
    },
  };
}

function correctionLine(records: ReturnType<typeof collector>) {
  return records.records.find(record => record['kind'] === 'prune-correction');
}

const ASK_SCENARIOS: readonly AskScenario[] = [
  {
    name: 'clean first answer',
    id: 's-clean',
    answers: ['{"1":{"keepall":true},"2":{"forgetall":"a stale build log"}}'],
    sends: 1,
    check({ llm, outcome, records, at }) {
      assert.equal(outcome.asks, 1, at('the one table answered'));
      const askText = askTextOf(llm.calls[0]);
      assert.equal(askText.includes('Your previous answer could not be applied'), false,
        at('a clean answer never sees a correction turn'));
      assert.ok(askText.includes(PRUNE_ASK_SYSTEM_PROMPT), at('the ask states the contract'));
      assert.ok(askText.endsWith(PRUNE_ASK_FINAL_LINE), at('the final line closes the ask'));
      assert.equal(records.records.some(record => record['kind'] === 'prune-correction'), false,
        at('no correction is journaled'));
      const record = recordOf(records);
      assert.deepEqual(record?.['passAttempts'],
        { tables: 1, carried: 0, reasked: 0, finalRefusals: 0, deferred: 0 },
        at('the plain path\'s attempt telemetry'));
      assert.deepEqual(record?.['l2RemovalCount'],
        { keeplines: 0, forgetall: 1, forgetlines: 0 }, at('one forgetall was counted'));
      assert.equal(outcome.application?.refused.length, 0, at('nothing was refused'));
    },
  },
  {
    name: 'one refused row',
    id: 's-correct-one',
    answers: ['{"1":{"forgetall":"a stale copy"},"2":{"keepall":false}}',
      '{"2":{"forgetall":"an old read"}}'],
    sends: 2,
    check({ llm, outcome, records, at }) {
      const correction = correctionOf(llm.calls[1]);
      assert.ok(correction.length > 0, at('the second send is the correction turn'));
      assert.equal(llm.calls.length, 2, at('a refused row is asked twice in total'));
      const rowLines = correction.filter(line => /^\d+\. \[/u.test(line));
      assert.equal(rowLines.length, 1, at('exactly one refused row'));
      assert.match(rowLines[0] ?? '', /^2\. \[read\] small\.txt \(call #1\)/u,
        at('the correction names the refused row by its anchor'));
      assert.equal(correction.some(line => /^1\. \[/u.test(line)), false,
        at('the accepted row is not re-asked'));
      assert.equal(correction[0]?.includes('for 1 of 2 rows'), true,
        at(`the reason names the count: ${String(correction[0])}`));
      assert.equal(correction[0]?.includes('index 2 is not a readable decision'), true,
        at('the reason is the parser\'s own wording for that refusal'));
      assert.equal(outcome.application?.refused.length, 0, at('the correction answered'));
      const l2 = outcome.application?.removals.filter(removal => removal.origin === 'l2') ?? [];
      assert.deepEqual(l2.map(removal => removal.unitId),
        outcome.plan.askRows.map(row => row.unit.id), at('both rows still move'));
      const line = correctionLine(records);
      assert.ok(line !== undefined, at('the correction is journaled'));
      assert.equal(line['refusedRows'], 1, at('one row was refused'));
      assert.equal(line['corrected'], 1, at('the correction settled it'));
      assert.deepEqual(line['reasons'], ['2:malformed-row'], at('the refusal code is named'));
      const tableLines = records.records.filter(record => record['kind'] === 'prune-table');
      const last = tableLines[tableLines.length - 1];
      assert.equal(last?.['retried'], true, at('the correction is the retried table'));
      assert.equal(last?.['turns'], 2, at('the corrected table asked both turns'));
      assert.equal(last?.['tableUnits'], 1, at('the correction table carried one unit'));
      assert.deepEqual(recordOf(records)?.['passAttempts'],
        { tables: 2, carried: 0, reasked: 1, finalRefusals: 0, deferred: 0 },
        at('the table and its one correction'));
    },
  },
  {
    name: 'retry still refused',
    id: 's-correct-still-bad',
    answers: ['{"1":{"forgetall":"a stale copy"}}', '{"2":{"keepall":false}}'],
    sends: 2,
    check({ llm, outcome, records, at }) {
      assert.deepEqual(outcome.application?.refused.map(entry => [entry.index, entry.code]),
        [[2, 'malformed-row']], at('the correction\'s own refusal is the reported one'));
      const l2 = outcome.application?.removals.filter(removal => removal.origin === 'l2') ?? [];
      assert.equal(l2.length, 1, at('the accepted row is the only L2 removal'));
      assert.equal(outcome.application?.removals.some(removal =>
        removal.origin === 'l1'), false, at('the contradicted L1 proof gives way'));
      assert.deepEqual(outcome.application?.cancellations?.map(entry =>
        [entry.origin, entry.rule, entry.reason]),
      [['l1', 'stale-exact-reread', 'survivor-removed']],
      at('the cancelled proof is recorded with its lane, rule and reason'));
      assert.equal(llm.calls.length, 2, at('one correction, never a loop'));
      const record = recordOf(records);
      assert.equal((record?.['refusedCount'] as Record<string, number>)['malformed-row'], 1,
        at('the correction\'s refusal is counted'));
      assert.equal((record?.['refusedCount'] as Record<string, number>)['missing-index'], 0,
        at('the earlier attempt\'s code is not what the record reports'));
      const line = correctionLine(records);
      assert.equal(line?.['corrected'], 0, at('the correction settled nothing'));
      assert.equal(line?.['stillRefused'], 1, at('the row was still refused'));
      assert.deepEqual(line?.['reasons'], ['2:missing-index'],
        at('the reason states why the correction was needed'));
      assert.deepEqual(record?.['passAttempts'],
        { tables: 2, carried: 0, reasked: 1, finalRefusals: 1, deferred: 0 },
        at('two sends, one re-asked row, one row kept'));
      assert.equal(record?.['round'], 1, at('the pass still settled its round'));
      assert.equal(record?.['reason'], null, at('the pass names no refusal reason'));
    },
  },
  {
    name: 'whole-object failure',
    id: 's-correct-all',
    answers: ['not json at all', '{"1":{"keepall":true},"2":{"keepall":true}}'],
    sends: 2,
    check({ llm, outcome, records, at }) {
      const correction = correctionOf(llm.calls[1]);
      assert.ok(correction.length > 0, at('the second send is the correction turn'));
      const rowLines = correction.filter(line => /^\d+\. \[/u.test(line));
      assert.equal(rowLines.length, 2, at('both rows are re-asked'));
      assert.deepEqual(rowLines.map(line => line.slice(0, 2)), ['1.', '2.'],
        at('the same indices, in table order'));
      assert.equal(correction[0]?.includes('for 2 of 2 rows'), true,
        at(`the reason names the count: ${String(correction[0])}`));
      assert.equal(correction[0]?.includes('the answer was not readable JSON'), true,
        at('a whole-answer refusal names the answer, not a row'));
      assert.equal(outcome.application?.refused.length, 0, at('both answered on the correction'));
      assert.deepEqual(recordOf(records)?.['l2RemovalCount'],
        { keeplines: 0, forgetall: 0, forgetlines: 0 }, at('keepall removes nothing'));
    },
  },
  {
    name: 'same fork, one correction',
    id: 's-correct-fork',
    answers: ['{"1":{"forgetall":"a stale copy"}}', '{"2":{"keepall":true}}',
      '{"2":{"keepall":false}}'],
    sends: 2,
    check({ llm, records, at }) {
      const first = llm.calls[0];
      const second = llm.calls[1];
      assert.ok(first !== undefined && second !== undefined, at('two requests left the seam'));
      const firstMessages = first.messages as readonly unknown[];
      const secondMessages = second.messages as readonly unknown[];
      assert.equal(secondMessages.length, firstMessages.length + 2,
        at('the correction rides two turns after the first ask'));
      assert.deepEqual(second.tools, first.tools, at('the tool list is frozen per fork'));
      const roles = secondMessages.slice(firstMessages.length)
        .map(message => (message as { role: string }).role);
      assert.deepEqual(roles, ['assistant', 'user'],
        at('the reply, then the correction turn'));
      const correction = askTextOf(second);
      for (const message of MAIN.messages) {
        assert.equal(correction.includes(message.text), false,
          at(`the correction re-renders seed text: ${message.text}`));
      }
      const corrections = records.records.filter(record => record['kind'] === 'prune-correction');
      assert.equal(corrections.length, 1, at('one correction attempt per pass'));
    },
  },
  {
    name: 'halted ask',
    id: 's-correct-halt',
    answers: null,
    sends: 1,
    check({ llm, outcome, records, at }) {
      assert.equal(outcome.asks, 0, at('a halted table answered nothing'));
      assert.deepEqual(outcome.application?.refused.map(entry => entry.code), [],
        at('a halted row is deferred, never refused'));
      assert.equal(outcome.application?.removals.length, 1,
        at('only the plan\'s own L1 removal survives a halt'));
      assert.deepEqual(recordOf(records)?.['passAttempts'],
        { tables: 1, carried: 0, reasked: 0, finalRefusals: 0, deferred: 2 },
        at('both rows are counted as deferred'));
      const refusedCount = recordOf(records)?.['refusedCount'] as Record<string, number>;
      assert.equal(refusedCount['answer-unreadable'], 0,
        at('no row is counted under a refusal code on a halt'));
      assert.equal(llm.calls.length, 1, at('a halted table is not corrected'));
      assert.equal(records.records.some(record => record['kind'] === 'prune-correction'), false,
        at('no correction line exists'));
    },
  },
  {
    name: 'refused twice is final, never a third ask',
    id: 's-refused-twice',
    answers: ['{"1":{"keepall":true},"2":{"keepall":false}}',
      '{"2":{"keepall":false}}', '{"2":{"forgetall":"a late answer"}}'],
    sends: 2,
    check({ llm, outcome, records, at }) {
      assert.equal(llm.calls.length, 2, at('a refused row is asked twice in total'));
      assert.equal(outcome.asks, 2, at('both sends answered'));
      const correction = correctionOf(llm.calls[1]);
      assert.ok(correction.length > 0, at('the second send is the correction turn'));
      assert.equal(correction.filter(line => /^\d+\. \[/u.test(line)).length, 1,
        at('only the refused row is re-asked'));
      assert.equal(correction.some(line => /^1\. \[/u.test(line)), false,
        at('the answered row is never re-asked'));
      const firstMessages = llm.calls[0]?.messages as readonly unknown[] | undefined;
      const secondMessages = llm.calls[1]?.messages as readonly unknown[] | undefined;
      assert.ok(firstMessages !== undefined && secondMessages !== undefined,
        at('two requests left the seam'));
      const verdict = secondMessages[firstMessages.length] as
        { role: string; content: { text: string }[] };
      assert.equal(verdict.role, 'assistant', at('the reply is the next appended turn'));
      assert.equal(verdict.content[0]?.text, '{"1":{"keepall":true},"2":{"keepall":false}}',
        at('the verdict turn carries the answer verbatim'));
      assert.deepEqual(outcome.application?.refused.map(entry => [entry.index, entry.code]),
        [[2, 'malformed-row']], at('the row refused twice is kept'));
      const l2 = outcome.application?.removals.filter(removal => removal.origin === 'l2') ?? [];
      assert.equal(l2.length, 0, at('a keepall removes nothing'));
      const record = recordOf(records);
      assert.deepEqual(record?.['passAttempts'],
        { tables: 2, carried: 0, reasked: 1, finalRefusals: 1, deferred: 0 },
        at('one table and its one correction'));
      const attempts = record?.['tableAttempts'] as
        readonly { tableUnits: number; attempt: number; answered: number }[];
      assert.deepEqual(attempts.map(entry => [entry.tableUnits, entry.attempt, entry.answered]),
        [[2, 1, 1], [1, 2, 0]], at('the table, then the correction at attempt 2'));
      assert.deepEqual(outcome.attempts?.tables, attempts,
        at('the outcome carries the same entries'));
      assert.deepEqual(outcome.attempts?.pass, record?.['passAttempts'],
        at('the outcome carries the same totals'));
    },
  },
  {
    name: 'unreadable answer',
    id: 's-bad-json',
    answers: ['{"1":{"keepall":tru'],
    sends: 2,
    check({ outcome, records, at }) {
      assert.deepEqual(outcome.application?.refused.map(entry => entry.code),
        ['answer-unreadable', 'answer-unreadable'],
        at('every asked index is refused as unreadable'));
      assert.equal(outcome.application?.removals.length, 1,
        at('the plan\'s one L1 removal stands'));
      assert.equal(outcome.asks, 2, at('every send is counted, none of them readable'));
      const record = recordOf(records);
      assert.deepEqual(record?.['l1RemovalCount'],
        { 'stale-exact-reread': 1, 'closed-episode': 0, 'byte-identical-duplicates': 0 },
        at('L1 is counted and untouched'));
      assert.deepEqual(record?.['l2RemovalCount'],
        { keeplines: 0, forgetall: 0, forgetlines: 0 }, at('no L2 row removed anything'));
      assert.equal((record?.['refusedCount'] as Record<string, number>)['answer-unreadable'], 2,
        at('both rows are counted under the refusal code'));
    },
  },
  {
    name: 'dead stream',
    id: 's-stream-error',
    answers: [],
    sends: 1,
    deadStream: true,
    check({ outcome, records, at }) {
      assert.deepEqual(outcome.application?.refused.map(entry => entry.code), [],
        at('a dead stream defers every pending index, it refuses none'));
      assert.equal(outcome.asks, 0, at('a dead stream answers nothing'));
      const skip = records.records.find(record => record['kind'] === 'prune-skip');
      assert.equal(skip?.['reason'], 'stream-error', at('the failed send is journaled'));
      const record = recordOf(records);
      assert.equal((record?.['refusedCount'] as Record<string, number>)['answer-unreadable'], 0,
        at('no row is counted under a refusal code on a dead stream'));
      assert.deepEqual(record?.['passAttempts'],
        { tables: 1, carried: 0, reasked: 0, finalRefusals: 0, deferred: 2 },
        at('both rows are counted as deferred'));
      assert.deepEqual(record?.['l2RemovalCount'],
        { keeplines: 0, forgetall: 0, forgetlines: 0 }, at('no L2 row removed anything'));
    },
  },
];

test('the correction turn re-asks only what the table refused, exactly once', async () => {
  await runRows(ASK_SCENARIOS.map(askRow));
});

test('every paid send of a corrected pass journals its cost, correction included', async () => {
  const records = collector();
  const answers = ['{"1":{"forgetall":"a stale copy"}}', '{"2":{"keepall":false}}'];
  const calls: DshLlmStreamOptions[] = [];
  const llm: FakeLlm = {
    calls,
    stream(options) {
      calls.push(options);
      const ordinal = calls.length;
      const text = answers[Math.min(ordinal - 1, answers.length - 1)] ?? '';
      return (async function* emit(): AsyncGenerator<DshLlmChunk> {
        yield { type: 'usage',
          usage: { inputTokens: 1000 * ordinal, cacheReadTokens: 200 * ordinal, outputTokens: 5 } };
        for (const chunk of textChunks(text)) yield chunk;
      })();
    },
  };
  const setupResult = await setup('s-priced-correction', { llm, records });
  try {
    const outcome = await passOver(setupResult, { llm, records });
    assert.equal(calls.length, 2, 'table, then the correction');
    const asks = records.records.filter(record => record['kind'] === 'prune-ask');
    assert.equal(asks.length, 2, 'one cost line per send, none dropped');
    assert.deepEqual(asks.map(entry => entry['tables']), [1, 2],
      'each line names the table ordinal the pass journaled');
    assert.deepEqual(asks.map(entry => entry['retried'] === true), [false, true],
      'only the correction is the retried send');
    assert.deepEqual(asks.map(entry => (entry['usage'] as { inputTokens: number }).inputTokens),
      [1200, 2400], 'the reading is the whole billed prompt of that send');
    const pruneTokens = asks.reduce((total, entry) =>
      total + Number((entry['usage'] as { inputTokens: number }).inputTokens), 0);
    assert.equal(pruneTokens, 3600, 'the pass\'s measured prune spend');
    assert.equal(outcome.application?.refused.length, 1);
  } finally {
    await setupResult.mount.close();
  }
});



function mountOver(session: ReturnType<typeof fakeSession>, llm?: FakeLlm) {
  const records = collector();
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20 }),
    storage: resolveStorage(undefined), journal: records.sink,
    ...llm === undefined ? {} : { llm },
  });
  return { records, mount };
}

test('the pass sends one ask over main\'s wire, moves nothing, and journals the same record twice',
  async () => {
    const answer = '{"1":{"forgetall":"a stale build log"},'
      + '"2":{"keeplines":[[1,2],"dropped the last two lines"]}}';
    const llm = fakeLlm(answer);
    const setupResult = await setup('s-mixed', { llm });
    const twinAnswer = '{"1":{"keepall":true},"2":{"forgetall":"an old copy"}}';
    const first = await setup('s-deterministic-a', { llm: fakeLlm(twinAnswer) });
    const second = await setup('s-deterministic-b', { llm: fakeLlm(twinAnswer) });
    try {
      let processed = 0;
      const original = setupResult.entry.engine.process.bind(setupResult.entry.engine);
      setupResult.entry.engine.process = async input => { processed += 1; return original(input); };
      const outcome = await passOver(setupResult, { llm, records: setupResult.records });
      assert.deepEqual(outcome.plan.askRows.map(row => row.index), [1, 2]);
      assert.equal('excluded' in outcome.plan, false, 'the plan carries no exclusion list');
      assert.deepEqual(outcome.plan.askRows.map(row => row.unit.id), outcome.plan.l1.kept,
        'every L1-kept unit is a row');
      assert.equal(outcome.asks, 1);
      assert.equal(llm.calls.length, 1);
      assert.equal(outcome.application?.removals.length, 2, 'two L2 removals, L1 cancelled');
      assert.deepEqual(outcome.application?.cancellations?.map(entry =>
        [entry.origin, entry.rule, entry.reason]),
      [['l1', 'stale-exact-reread', 'survivor-removed']],
      'the cancelled L1 proof is named');

      const record = recordOf(setupResult.records);
      assert.ok(record !== undefined, 'the pass journals prune-recorded');
      assert.deepEqual(record['l1RemovalCount'],
        { 'stale-exact-reread': 0, 'closed-episode': 0, 'byte-identical-duplicates': 0 });
      assert.deepEqual(record['l2RemovalCount'], { keeplines: 1, forgetall: 1, forgetlines: 0 });
      assert.deepEqual(record['refusedCount'],
        { 'missing-index': 0, 'duplicate-index': 0, 'malformed-row': 0,
          'answer-not-an-object': 0, 'answer-unreadable': 0, 'action-not-in-grammar': 0,
          'spans-outside-result': 0 });
      assert.equal(record['rejectedCount'], 0);
      assert.equal(record['reason'], null);
      assert.deepEqual(record['estTokens'], outcome.record.estTokens);
      const summaries = record['keeplinesSummaries'] as { unitId: string; summary: string }[];
      assert.deepEqual(summaries.map(entry => entry.summary), ['dropped the last two lines']);
      assert.equal(summaries[0]?.unitId, outcome.keeplinesSummaries[0]?.unitId);

      assert.equal(setupResult.mutationSpy.applies, 0, 'no application was attempted');
      assert.equal(setupResult.mutationSpy.setTranscript, 1, 'only the test\'s own sync');
      assert.equal(setupResult.appendSpy.appends, 0, 'the whole pass appended nothing');
      assert.equal(processed, 0, 'no engine event was sent');
      assert.deepEqual(telemetryOf(setupResult.records)
        .filter(event => event.kind === 'verdict-recorded'), [], 'no engine verdict event');

      const sent = llm.calls[0];
      assert.ok(sent !== undefined, 'one request left the seam');
      assert.equal(sent.system, MAIN_SYSTEM, 'the system slot is main\'s, byte for byte');
      assert.deepEqual(sent.tools, MAIN_TOOLS, 'the tool list is main\'s, byte for byte');
      const messages = sent.messages as readonly { role: string; content: { text: string }[] }[];
      assert.equal(messages.length, MAIN.messages.length + 1, 'seed + one appended ask');
      assert.deepEqual(
        messages.slice(0, MAIN.messages.length).map(message =>
          [message.role, message.content[0]?.text]),
        MAIN.messages.map(message => [message.role === 'tool' ? 'user' : message.role, message.text]),
        'the seed history arrives as its own message prefix, unmodified',
      );
      const ask = messages[MAIN.messages.length];
      assert.ok(ask !== undefined);
      assert.equal(ask.role, 'user', 'the ask is a NEW user turn');
      const askText = ask.content[0]?.text ?? '';
      assert.ok(askText.includes(PRUNE_ASK_SYSTEM_PROMPT), 'the contract is in the ask');
      assert.match(askText, /1\. \[read\] big\.txt \(call #1\) — line \d+ of \d+ ends with "/u);
      assert.match(askText, /2\. \[read\] small\.txt \(call #1\) — line \d+ of \d+ ends with "/u);
      assert.ok(askText.endsWith(PRUNE_ASK_FINAL_LINE), 'the final line closes the ask');
      for (const message of MAIN.messages) {
        assert.equal(askText.includes(message.text), false,
          `the ask re-renders seed text: ${message.text}`);
      }
      const tableStart = askText.indexOf('Units still in memory');
      assert.ok(tableStart > 0);
      assert.ok(askText.slice(tableStart).length < OVERSIZED.length / 2,
        'anchors, not the whole body');
      const seedRecord = setupResult.records.records.find(entry => entry['kind'] === 'prune-seed');
      assert.equal(seedRecord?.['seedHash'], wireRequestHash(MAIN),
        'the fork root is main\'s last sent request');

      const a = await passOver(first, { llm: fakeLlm(twinAnswer), records: first.records });
      const b = await passOver(second, { llm: fakeLlm(twinAnswer), records: second.records });
      assert.deepEqual(a.record, b.record, 'the same pass journals the same record');
      const strip = (row: { [field: string]: unknown } | undefined): string => {
        const { sessionId: _sessionId, ...rest } = row ?? {};
        return JSON.stringify(rest);
      };
      assert.equal(strip(recordOf(second.records)), strip(recordOf(first.records)),
        'only the session id differs between two identical passes');
    } finally {
      await setupResult.mount.close();
      await first.mount.close();
      await second.mount.close();
    }
  });

const NO_ASK_SCENARIOS: readonly {
  readonly name: string;
  readonly id: string;
  readonly seam: boolean;
  readonly reason: string;
  readonly kind: string;
}[] = [
  { name: 'no llm seam', id: 's-no-llm', seam: false, reason: 'no-llm-service',
    kind: 'prune-off' },
  { name: 'no captured seed', id: 's-no-seed', seam: true, reason: 'no-seed',
    kind: 'prune-unseeded' },
];

test('a pass that cannot ask still records L1 and names its reason', async () => {
  await runRows(NO_ASK_SCENARIOS.map((scenario): Row => ({
    name: scenario.name,
    async run(at) {
      const llm = fakeLlm('{"1":{"keepall":true}}');
      const setupResult = await setup(scenario.id, scenario.seam ? { llm } : {});
      try {
        setupResult.mount.syncTranscript(setupResult.entry, setupResult.session);
        const outcome = scenario.seam
          ? await runRecordOnlyPrune({
            sessionId: setupResult.entry.sessionId,
            snapshot: await setupResult.entry.port.snapshot(),
            transcript: setupResult.entry.port.transcript(),
            round: 1, barBytes: 64, episodeNoNewPathSteps: null, llm,
            route: () => ({ provider: 'a6', model: 'prune-model' }),
            seed: () => null,
            journal: setupResult.records.journal,
          })
          : await passOver(setupResult, { records: setupResult.records });
        assert.equal(outcome.application, null, at('nothing was judged'));
        assert.equal(outcome.refusedFor, scenario.reason, at('the reason is named'));
        assert.equal(outcome.asks, 0, at('no table was answered'));
        assert.equal(llm.calls.length, 0, at('no request left the seam'));
        const line = setupResult.records.records.find(record => record['kind'] === scenario.kind);
        assert.equal(line?.['reason'], scenario.reason, at('the refusal is journaled by name'));
        if (scenario.kind === 'prune-unseeded') {
          assert.equal(line?.['message'],
            'the live surface did not project a conversation start; no fork can be made',
            at('the message names the projection, not a missing capture'));
        }
        const record = recordOf(setupResult.records);
        assert.equal(record?.['reason'], scenario.reason, at('the record carries the reason'));
        assert.deepEqual(record?.['l1RemovalCount'],
          { 'stale-exact-reread': 1, 'closed-episode': 0, 'byte-identical-duplicates': 0 },
          at('L1 is counted and stands'));
        assert.deepEqual(record?.['l2RemovalCount'],
          { keeplines: 0, forgetall: 0, forgetlines: 0 }, at('no L2 row removed anything'));
        assert.deepEqual(record?.['refusedCount'],
          { 'missing-index': 0, 'duplicate-index': 0, 'malformed-row': 0,
            'answer-not-an-object': 0, 'answer-unreadable': 0, 'action-not-in-grammar': 0,
            'spans-outside-result': 0 },
          at('no index was refused, because none was asked'));
        assert.deepEqual(record?.['tableAttempts'], [], at('no table attempt was journaled'));
        assert.deepEqual(record?.['passAttempts'],
          { tables: 0, carried: 0, reasked: 0, finalRefusals: 0, deferred: 0 },
          at('the attempt totals are four zeros'));
        assert.equal(outcome.attempts, null, at('the outcome names no attempts'));
        assert.equal(setupResult.mutationSpy.applies, 0, at('nothing was applied'));
      } finally {
        await setupResult.mount.close();
      }
    },
  })));
});


test('pruneAskGrammar: nokeepall reaches the ask, its rows and the merge', async () => {
  const answer = '{"1":{"keeplines":[[1,40]],"summary":"the whole build log stays"}}\n'
    + '{"2":{"keeplines":[[1,6]],"summary":"None"}}';
  const llm = fakeLlm(answer);
  const setupResult = await setup('s-nokeepall', { llm });
  try {
    const outcome = await passOver(setupResult, { llm, records: setupResult.records,
      grammar: 'nokeepall' });
    assert.equal(outcome.plan.grammar, 'nokeepall', 'the plan carries the grammar');
    assert.equal(outcome.asks, 1, 'one table answered');
    const sent = llm.calls[0];
    assert.ok(sent !== undefined, 'one request left the seam');
    const messages = sent.messages as readonly { content: { text: string }[] }[];
    const askText = messages[messages.length - 1]?.content[0]?.text ?? '';
    const contract = PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT.slice(0,
      PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT.indexOf(PRUNE_ASK_JSONL_20_SLOT));
    assert.ok(askText.startsWith(contract), 'the nokeepall contract opens the ask');
    assert.equal(askText.includes(PRUNE_ASK_SYSTEM_PROMPT), false,
      'the 3option contract is not');
    assert.ok(askText.includes(PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT),
      'the post-table repeat closes the ask');
    assert.ok(askText.endsWith(ENTRY_ASK_END_ANCHOR), 'the end anchor is last');
    assert.equal(askText.includes(PRUNE_ASK_FINAL_LINE), false);
    assert.match(askText, /1\. \[read\] big\.txt \(call #1\) — .* \[40 lines\]$/mu);
    assert.match(askText, /2\. \[read\] small\.txt \(call #1\) — .* \[6 lines\]$/mu);
    assert.equal(askText.includes('"keepall"'), false, 'the grammar never teaches keepall');
    assert.equal(outcome.application?.removals.filter(removal => removal.origin === 'l2').length,
      0, 'no L2 removal was planned');
    assert.equal(outcome.application?.refused.length, 0, 'no row was refused');
    const record = recordOf(setupResult.records);
    assert.deepEqual(record?.['l2RemovalCount'],
      { keeplines: 0, forgetall: 0, forgetlines: 0 });
    assert.deepEqual(record?.['refusedCount'],
      { 'missing-index': 0, 'duplicate-index': 0, 'malformed-row': 0,
        'answer-not-an-object': 0, 'answer-unreadable': 0, 'action-not-in-grammar': 0,
        'spans-outside-result': 0 });
    const twoVerdictTokens = (record?.['estTokens'] as { askTableTokens: number })
      .askTableTokens;
    assert.ok(twoVerdictTokens > 0);
    const shippedRecords = collector();
    const shipped = await passOver(setupResult, {
      llm: fakeLlm('{"1":{"keepall":true},"2":{"keepall":true}}'), records: shippedRecords,
      grammar: '3option' });
    assert.equal(shipped.plan.grammar, '3option', 'the second pass names the 3option grammar');
    const shippedTokens = (recordOf(shippedRecords)?.['estTokens'] as { askTableTokens: number })
      .askTableTokens;
    assert.ok(twoVerdictTokens > shippedTokens,
      'the nokeepall table is priced with its [L] suffixes, the 3option one without');
  } finally {
    await setupResult.mount.close();
  }
});

test('nokeepall: a partial keeplines reaches the apply path as its own removal', async () => {
  const llm = fakeLlm('{"1":{"keeplines":[[1,20]],"summary":"keep half the log"}}\n'
    + '{"2":{"keeplines":[[1,3]],"summary":"the first lines only"}}');
  const setupResult = await setup('s-nokeepall-partial', { llm });
  try {
    const outcome = await passOver(setupResult, { llm, records: setupResult.records,
      grammar: 'nokeepall' });
    assert.equal(outcome.asks, 1, 'one table answered');
    assert.equal(outcome.application?.refused.length, 0, 'no row was refused');
    const removals = outcome.application?.removals.filter(removal => removal.origin === 'l2')
      ?? [];
    assert.equal(removals.length, 2, 'both partial keeps removed their complement');
    assert.deepEqual(recordOf(setupResult.records)?.['l2RemovalCount'],
      { keeplines: 2, forgetall: 0, forgetlines: 0 });
  } finally {
    await setupResult.mount.close();
  }
});


test('one route snapshot per pass: a mid-pass config change cannot redirect the correction',
  async () => {
    const llm = fakeLlm(['{"1":{"forgetall":"a stale copy"}}',
      '{"2":{"forgetall":"an old read"}}']);
    const setupResult = await setup('s-route-snapshot', { llm });
    try {
      setupResult.mount.syncTranscript(setupResult.entry, setupResult.session);
      let reads = 0;
      const outcome = await runRecordOnlyPrune({
        sessionId: setupResult.entry.sessionId,
        snapshot: await setupResult.entry.port.snapshot(),
        transcript: setupResult.entry.port.transcript(),
        round: 1, barBytes: 64, episodeNoNewPathSteps: null, llm,
        route: () => {
          reads += 1;
          return reads === 1 ? { provider: 'a6', model: 'prune-model' }
            : { provider: 'b7', model: 'other-model' };
        },
        seed: setupResult.seed,
        journal: setupResult.records.journal,
      });
      assert.equal(reads, 1, 'the pass reads the route once, not per consumer');
      assert.equal(llm.calls.length, 2, 'the one table, then the correction turn');
      assert.ok(correctionOf(llm.calls[1]).length > 0, 'the second send is the correction');
      for (const [index, call] of llm.calls.entries()) {
        assert.equal(call.provider, 'a6',
          `send ${String(index + 1)} rides the snapshot's provider`);
        assert.equal(call.model, 'prune-model',
          `send ${String(index + 1)} rides the snapshot's model`);
      }
      assert.equal(outcome.refusedFor, null, 'the snapshot route is configured');
      assert.equal(outcome.application?.refused.length, 0, 'the correction answered');
    } finally {
      await setupResult.mount.close();
    }
  });

test('a throwing route getter is contained as a journaled off outcome, never a throw',
  async () => {
    const llm = fakeLlm('{"1":{"keepall":true}}');
    const setupResult = await setup('s-route-throws', { llm });
    try {
      setupResult.mount.syncTranscript(setupResult.entry, setupResult.session);
      const outcome = await runRecordOnlyPrune({
        sessionId: setupResult.entry.sessionId,
        snapshot: await setupResult.entry.port.snapshot(),
        transcript: setupResult.entry.port.transcript(),
        round: 1, barBytes: 64, episodeNoNewPathSteps: null, llm,
        route: () => { throw new Error('route config exploded'); },
        seed: setupResult.seed,
        journal: setupResult.records.journal,
      });
      assert.equal(outcome.refusedFor, 'not-configured', 'the throw fails open as a refusal');
      assert.equal(outcome.application, null, 'nothing was judged');
      assert.equal(outcome.asks, 0, 'no table was answered');
      assert.equal(llm.calls.length, 0, 'no request left the seam');
      const off = setupResult.records.records.find(record => record['kind'] === 'prune-off');
      assert.equal(off?.['reason'], 'not-configured', 'the off line names the refusal');
      assert.equal(off?.['message'], 'route config exploded',
        'the getter\'s own error is journaled, not swallowed');
      const record = recordOf(setupResult.records);
      assert.equal(record?.['reason'], 'not-configured', 'the record carries the reason');
      assert.deepEqual(record?.['l1RemovalCount'],
        { 'stale-exact-reread': 1, 'closed-episode': 0, 'byte-identical-duplicates': 0 },
        'L1 is counted and stands');
    } finally {
      await setupResult.mount.close();
    }
  });

interface TriggerScenario {
  readonly name: string;
  readonly messages: readonly string[];
  readonly fires: boolean;
  readonly seeded: boolean;
}

const TRIGGER_SCENARIOS: readonly TriggerScenario[] = [
  { name: 'inside a sentence', messages: ['run /prune'], fires: false, seeded: false },
  { name: 'after a sentence', messages: ['please /prune'], fires: false, seeded: false },
  { name: 'padded with whitespace', messages: [`  ${PRUNE_COMMAND}  `], fires: true,
    seeded: false },
  { name: 'on the fork', messages: [PRUNE_COMMAND], fires: true, seeded: true },
];

test('the /prune trigger fires on the whole message only, and runs on the fork', async () => {
  await runRows(TRIGGER_SCENARIOS.map((scenario, position): Row => ({
    name: scenario.name,
    async run(at) {
      const session = fakeSession(`s-trigger-${String(position)}`);
      seedFixture(session);
      const llm = fakeLlm(['{"1":{"keepall":true}}\n'
        + '{"2":{"forgetall":true,"summary":"an old copy"}}']);
      const records = collector();
      const mount = createRacoonsMount({
        config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
          contextWindowTokens: 1_000_000 }),
        storage: resolveStorage(undefined), journal: records.sink,
        ...scenario.seeded ? { llm } : {},
      });
      try {
        const entry = await mount.sessionFor(session.id, session);
        mount.syncTranscript(entry, session);
        if (scenario.seeded) {
          mount.observeWire({ sessionId: session.id, ...HOST_MAIN });
        }
        for (const event of session.log) mount.observe(session, event);
        let appended: DshMountEvent | undefined;
        for (const [index, text] of scenario.messages.entries()) {
          const before = session.seq ?? 0;
          appended = session.append('user/message', {
            content: [{ type: 'text', text }], source: { kind: 'user' },
            role: 'user', id: `user-trigger-${String(position)}-${String(index)}`,
          }, { surfaceOp: 'append' });
          mount.observe(session, appended);
          assert.equal(session.log.length, before + 1,
            at('observing the message appends nothing'));
          assert.equal(records.records.some(record => record['kind'] === 'prune-requested'),
            scenario.fires, at(`"${text}" is${scenario.fires ? '' : ' not'} the whole message`));
        }
        const stepResult = await mount.runStep(session, { turn: 4, step: 1 });
        const passes = records.records.filter(record => record['kind'] === 'prune-recorded');
        assert.equal(passes.length, scenario.fires ? 1 : 0,
          at(`"${scenario.messages.join('" then "')}" ${scenario.fires ? 'ran' : 'ran no'} pass`));
        if (!scenario.fires) return;
        if (!scenario.seeded) {
          assert.equal(passes[0]?.['reason'], 'no-llm-service',
            at('the mounted pass names the missing seam'));
          assert.deepEqual(passes[0]?.['l2RemovalCount'],
            { keeplines: 0, forgetall: 0, forgetlines: 0 }, at('no row removed anything'));
          return;
        }
        assert.equal(passes[0]?.['round'], 1, at('the pre-step ran the pass at round 1'));
        assert.equal(passes[0]?.['asks'], 1, at('the pass sent one table'));
        assert.deepEqual(passes[0]?.['l2RemovalCount'],
          { keeplines: 0, forgetall: 1, forgetlines: 0 }, at('the one forgetall was counted'));
        const pruneCall = llm.calls.find(call =>
          textOfMessage((call.messages as readonly unknown[]).at(-1))
            .endsWith(ENTRY_ASK_END_ANCHOR));
        assert.ok(pruneCall !== undefined, at('the prune ask left the seam'));
        assert.equal(pruneCall.system, MAIN_SYSTEM,
          at('no system-slot replacement on the live path'));
        assert.equal(stepResult.appendRequest, null, at('nothing was published'));
        await mount.runStep(session, { turn: 4, step: 2 });
        const again = records.records.filter(record => record['kind'] === 'prune-recorded');
        assert.equal(again.length, 1, at('one command, one pass'));
        assert.equal(appended?.type, 'user/message', at('the command row is a user message'));
      } finally {
        await mount.close();
      }
    },
  })));
});


test('the expanded scope is off by default: the same snapshot tables one withheld unit only when stated', async () => {
  const session = fakeSession('s-scope-default');
  seedRead(session, { turn: 1, callId: 'c1', target: `${'q'.repeat(96)}.txt`,
    body: 'tiny\n' });
  const records = collector();
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
      episodeNoNewPathSteps: null }),
    storage: resolveStorage(undefined), journal: records.sink,
  });
  try {
    const entry = await mount.sessionFor(session.id, session);
    for (const event of session.log) mount.observe(session, event);
    mount.syncTranscript(entry, session);
    const snapshot = await entry.port.snapshot();
    assert.equal(snapshot.scopeNodes?.length, 1,
      'the adapter harvested the tool-call arguments node');
    const pass = (askScope?: 'results' | 'expanded') => runRecordOnlyPrune({
      sessionId: entry.sessionId, snapshot, transcript: entry.port.transcript(),
      round: 1, barBytes: 64, episodeNoNewPathSteps: null,
      ...(askScope === undefined ? {} : { askScope }),
      route: () => null, seed: () => null, journal: records.journal,
    });

    const shipped = await pass();
    assert.deepEqual(shipped.plan.askRows, [],
      'the shipped scope tables no scope unit: the result is under the bar');
    assert.equal(shipped.plan.askOnly.size, 0, 'and the pass holds no ask-only unit');

    const expanded = await pass('expanded');
    assert.equal(expanded.plan.askRows.length, 1, 'the expanded scope tables it');
    const argsUnit = expanded.plan.askRows[0]?.unit;
    assert.ok(argsUnit !== undefined);
    assert.equal(argsUnit.kind, 'tool-call-arguments', 'the row is the arguments unit');
    assert.equal(argsUnit.apply, 'withheld', 'declared unappliable');
    assert.equal(expanded.plan.askOnly.has(argsUnit.id), true, 'and ask-only');
    assert.equal(expanded.refusedFor, 'no-llm-service',
      'without a model seam the pass asks nothing');
    assert.equal(expanded.application, null, 'so no verdict is claimed');
    assert.deepEqual(expanded.withheldCount,
      { 'tool-result': 0, 'tool-call-arguments': 0, 'assistant-reasoning': 0, 'checkpoint-card': 0 },
      'no withheld verdict exists without an answer');

    const plans = records.records.filter(record => record['kind'] === 'prune-plan');
    assert.deepEqual(plans.map(entryRecord => [entryRecord['askRows'], entryRecord['askOnly']]),
      [[0, 0], [1, 1]], 'the plan lines state both scopes');
  } finally {
    await mount.close();
  }
});


test('callFactsOf labels an arguments node from its tool/call facts, and a result unchanged', () => {
  const bytes = new TextEncoder().encode('{"file_path":"config.ts","content":"x"}');
  const result: DshToolResultItem = {
    id: 'dsh:s:result:c1', role: 'tool', callId: 'c1', toolName: 'write',
    input: { file_path: 'config.ts' }, target: { key: 'config.ts', label: 'config.ts' },
    bytes, turnOrdinal: 1, stepOrdinal: 2,
  };
  const scopeItems: DshToolCallArgumentsItem[] = [
    {
      id: 'dsh:s:arguments:c1', role: 'tool', kind: 'tool-call-arguments', callId: 'c1',
      parentMessageId: 'dsh:s:message:2', toolName: 'write', targetPath: 'config.ts',
      bytes, turnOrdinal: 1, stepOrdinal: 2,
    },
    {
      id: 'dsh:s:arguments:c2', role: 'tool', kind: 'tool-call-arguments', callId: 'c2',
      parentMessageId: 'dsh:s:message:2', bytes, turnOrdinal: 1, stepOrdinal: 3,
    },
  ];
  const facts = callFactsOf([result], scopeItems);
  assert.deepEqual(facts.get('dsh:s:arguments:c1'),
    { toolName: 'write config.ts arguments' },
    'an arguments row carries the whole lane label: tool, target, marker');
  assert.deepEqual(facts.get('dsh:s:result:c1'),
    { toolName: 'write', targetPath: 'config.ts' },
    'a result row keeps the facts it had');
  assert.deepEqual(facts.get('dsh:s:arguments:c2'), { toolName: 'arguments' },
    'no call fact means the bare marker, never an invented target');
});


function seedExpandedFixture(session: ReturnType<typeof fakeSession>): void {
  const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });
  seedRead(session, { turn: 1, callId: 'c1', target: 'big.txt', body: OVERSIZED });
  const reasoning = Array.from({ length: 40 },
    (_, index) => `thought ${String(index + 1)} alpha beta`).join('\n');
  const args = JSON.stringify({ file_path: 'config.ts', content: 'x'.repeat(200) });
  session.append('turn/start', { turn: 2 });
  session.append('step/start', { turn: 2, step: 1 });
  session.append('tool/call', { turn: 2, step: 1, callId: 'c2', name: 'write', arguments: args });
  session.append('assistant/message', { turn: 2, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm',
      replayState: { blocks: [
        { type: 'reasoning', thinkingSignature: 'reasoning_content' },
        { type: 'text' }, { type: 'tool-call' }] } },
    content: [{ type: 'reasoning', text: reasoning }, text('writing'),
      { type: 'tool-call', id: 'c2', name: 'write', arguments: args }],
    id: 'asst-c2' } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: 2, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: 'c2' }, toolCallId: 'c2',
    content: [text('wrote it')], isError: false, id: 'result-c2' } },
  { surfaceOp: 'append' });
  session.append('step/end', { turn: 2, step: 1 });
  session.append('turn/end', { turn: 2 });
}

function askedIndicesOf(call: DshLlmStreamOptions | undefined): readonly number[] {
  return askTextOf(call).split('\n')
    .map(line => /^(\d+)\. \[/u.exec(line)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(value => Number(value));
}

function answeringLlm(
  facts: ReadonlyMap<number, { readonly kind: string; readonly lines: number }>,
  sabotaged: number | null,
): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      const text = askTextOf(options);
      const correction = text.includes('Your previous answer could not be applied');
      const answer = askedIndicesOf(options).map(index => {
        const lines = facts.get(index)?.lines ?? 1;
        const start = index === sabotaged && !correction ? 0 : 1;
        return `{"${String(index)}":{"keeplines":[[${String(start)},${String(lines)}]],"summary":"None"}}`;
      }).join('\n');
      return (async function* emit() {
        yield { type: 'usage',
          usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: answer.length } };
        for (const chunk of textChunks(answer)) yield chunk;
      })();
    },
  };
}

test('Branch B: three per-kind asks, then the pass\'s one correction after the final answer',
  async () => {
    const session = fakeSession('s-3turn');
    seedExpandedFixture(session);
    const mountRecords = collector();
    const mainWire = createMainWireCapture();
    mainWire.note({ sessionId: session.id, ...HOST_MAIN });
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
        episodeNoNewPathSteps: null }),
      storage: resolveStorage(undefined), journal: mountRecords.sink, mainWire,
    });
    const entry = await mount.sessionFor(session.id, session);
    try {
      for (const event of session.log) mount.observe(session, event);
      mount.syncTranscript(entry, session);
      const common = {
        sessionId: entry.sessionId, snapshot: await entry.port.snapshot(),
        transcript: entry.port.transcript(), scopeTranscript: entry.port.scopeTranscript(),
        round: 1, barBytes: 64, episodeNoNewPathSteps: null,
        askScope: 'expanded' as const, turns: 'per-kind' as const, grammar: 'nokeepall' as const,
        route: () => ({ provider: 'a6', model: 'prune-model' }),
        seed: () => mainWire.last(entry.sessionId),
      };
      const plannedCollector = collector();
      const planned = await runRecordOnlyPrune({ ...common, journal: plannedCollector.journal });
      assert.equal(planned.refusedFor, 'no-llm-service');
      const facts = new Map(planned.plan.askRows.map(row => {
        const range = row.unit.span.lineRange;
        return [row.index, { kind: row.unit.kind,
          lines: range === null ? 0 : range.endLineInclusive - range.startLine + 1 }] as const;
      }));
      assert.deepEqual(planned.plan.askRows.map(row => row.unit.kind),
        ['tool-result', 'assistant-reasoning', 'tool-call-arguments'],
        'one row of each kind, in transcript order');
      const sabotage = planned.plan.askRows
        .find(row => row.unit.kind === 'assistant-reasoning')?.index;
      assert.ok(sabotage !== undefined);

      const records = collector();
      const llm = answeringLlm(facts, sabotage);
      const outcome = await runRecordOnlyPrune({
        ...common, llm, journal: records.journal,
        round: 2,
      });
      assert.equal(llm.calls.length, 4, 'three turns plus the one correction');
      assert.equal(outcome.asks, 4, 'the pass reports four answered sends');
      assert.equal(outcome.application?.refused.length, 0, 'the correction recovered the row');
      assert.deepEqual(outcome.withheldCount,
        { 'tool-result': 0, 'tool-call-arguments': 1, 'assistant-reasoning': 1, 'checkpoint-card': 0 },
        'both scope units were judged and withheld');

      const byKind = (kind: string): number[] => planned.plan.askRows
        .filter(row => row.unit.kind === kind).map(row => row.index);
      assert.deepEqual(askedIndicesOf(llm.calls[0]), byKind('tool-result'),
        'turn 1 asks the tool results');
      assert.deepEqual(askedIndicesOf(llm.calls[1]), byKind('assistant-reasoning'),
        'turn 2 asks the reasoning');
      assert.deepEqual(askedIndicesOf(llm.calls[2]), byKind('tool-call-arguments'),
        'turn 3 asks the arguments');
      assert.equal(askTextOf(llm.calls[0]).includes(ENTRY_ASK_END_ANCHOR), false);
      assert.equal(askTextOf(llm.calls[1]).includes(ENTRY_ASK_END_ANCHOR), false);
      assert.ok(askTextOf(llm.calls[2]).endsWith(ENTRY_ASK_END_ANCHOR));

      const correction = askTextOf(llm.calls[3]);
      assert.ok(correction.includes('Your previous answer could not be applied'));
      assert.deepEqual(askedIndicesOf(llm.calls[3]), [sabotage]);
      assert.equal(correction.includes(`index ${String(sabotage)} had malformed keeplines ranges`), true);
      const third = llm.calls[2]?.messages as readonly unknown[];
      const fourth = llm.calls[3]?.messages as readonly unknown[];
      assert.equal(fourth.length, third.length + 2,
        'the correction rides one answer after the final per-kind ask');
      for (let at = 0; at < third.length; at += 1) {
        assert.equal(JSON.stringify(fourth[at]), JSON.stringify(third[at]),
          'the whole three-turn prefix is frozen');
      }
      assert.deepEqual((fourth.slice(third.length) as { role: string }[]).map(m => m.role),
        ['assistant', 'user'], 'the final answer, then the correction ask');

      const tables = records.records.filter(record => record['kind'] === 'prune-table'
        && record['retried'] !== true);
      assert.deepEqual(tables.map(record => [record['turn'], record['kinds']]),
        [[1, ['tool-result']], [2, ['assistant-reasoning']], [3, ['tool-call-arguments']]]);
      const asks = records.records.filter(record => record['kind'] === 'prune-ask');
      assert.deepEqual(asks.map(record => record['turn']), [1, 2, 3, 4],
        'every send states its turn, the correction included');
      assert.equal(correctionLine(records)?.['corrected'], 1);
      assert.deepEqual(correctionLine(records)?.['reasons'],
        [`${String(sabotage)}:bad-range`]);
    } finally {
      await mount.close();
    }
  });

runSuite("test/prune.test.ts");

