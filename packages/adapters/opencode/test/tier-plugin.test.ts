
import assert from 'node:assert/strict';
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import {
  DEFAULT_TIERED_COMPACTION, PruneWindowTrigger, sha256Sync, summaryInstruction, toBytes,
  wrapSummary,
} from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import type {
  OpencodeAfterToolInput, OpencodeCompactInput, OpencodeCompactOutput,
  OpencodeCompactionContext, OpencodeContentPart, OpencodeGenerateInput,
  OpencodeGenerateOutput, OpencodeHostEvent, OpencodeIdleHookInput, OpencodeMessage,
  OpencodeModelCatalog, OpencodePluginContext, OpencodeSessionContext,
  OpencodeToolDefinition,
} from '../src/host.js';
import {
  createOpencodeMount, createOpencodePlugin,
} from '../src/plugin.js';
import type { OpencodeJournalRecord, OpencodeMountOptions } from '../src/plugin.js';
import {
  MOUNT_STATE_FILE, readDurableAskState, readDurableInstall, readDurableTierState,
  writeDurableAskState,
  writeDurableInstall, writeDurableTierState,
} from '../src/mount-state.js';
import type { DurableTierState } from '../src/mount-state.js';
import { openLedger, resolveStorage, sessionStorage } from '../src/storage.js';
import { sessionPolicyPath } from '../src/session-policy-store.js';
import { TIER_SYNTHETIC_ID_PREFIX, tierFoldMessageId } from '../src/tier-config.js';
import { resolveOpencodeModelSettings } from '../src/tier-config.js';
import {
  EMPTY_SESSION_POLICY, overridesOf, tokensOfPercent,
} from '../src/tier-policy.js';
import { foldOpencodeMessages, planOpencodeTierCut } from '../src/tier-cut-fold.js';
import { estimateMessagesTokens } from '../src/tier-ladder.js';
import { matchAndApplyT3GenerateHook } from '../src/tier-summary.js';
import { emptyTierState, messageContentHash } from '../src/tier-state.js';
import {
  capTokensFromHostPoint, hostPointTokensOf, resolveHostPoint,
} from '../src/host-point.js';
import { opencodeArgumentsNodeId, opencodeToolNodeId } from '../src/snapshot.js';
import { buildOpencodeAskBatch } from '../src/ask.js';
import { createOpencodePort } from '../src/port.js';
import {
  assistantMessage, errorResult, minimalConversation, reasoning, sessionId, text,
  textResult, toolCall, toolMessage, toolResult, userMessage,
} from './fixtures.js';

const WINDOW = 200_000;

const TEST_TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
  pruneThresholdTokens: 500,
  keepReasoningTurns: 2,
});

const SUMMARY_REPLY = 'checkpoint: the early reads and reasoning were folded.';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-oc-tier-plugin-'));
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

function journalLines(): {
  records: OpencodeJournalRecord[];
  of(kind: string): OpencodeJournalRecord[];
} {
  const records: OpencodeJournalRecord[] = [];
  return { records, of: kind => records.filter(record => record.kind === kind) };
}

function keptRowsOf(record: OpencodeJournalRecord | undefined):
readonly { index: number; unitId: string; action: string }[] {
  const kept = record?.['kept'];
  return Array.isArray(kept)
    ? kept as { index: number; unitId: string; action: string }[] : [];
}

function textOf(message: OpencodeMessage | undefined): string {
  if (message === undefined) return '';
  return message.content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('');
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, ms); });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function stepEvent(messageId: string, inputTokens: number): OpencodeHostEvent {
  return {
    type: 'session.step.ended',
    data: {
      sessionID: sessionId, assistantMessageID: messageId, finish: 'stop', cost: 0,
      tokens: { input: inputTokens, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
}

function tierTurn(index: number): OpencodeMessage[] {
  const body = `result-${String(index)}: ${'R'.repeat(600)}`;
  return [
    userMessage(`msg_u_${String(index)}`,
      [text(`Turn ${String(index)}: update src/file-${String(index)}.ts.`)]),
    assistantMessage(`msg_a_${String(index)}`, [
      reasoning(`Reasoning ${String(index)}: ${'T'.repeat(600)}`),
      toolCall(`call_w_${String(index)}`, 'write', { content: 'A'.repeat(600),
        filePath: `src/file-${String(index)}.ts` }),
    ]),
    toolMessage(`msg_tw_${String(index)}`, [
      toolResult(`call_w_${String(index)}`, 'write', textResult('ok'))]),
    assistantMessage(`msg_ar_${String(index)}`, [
      toolCall(`call_r_${String(index)}`, 'read',
        { filePath: `src/file-${String(index)}.ts` }),
    ]),
    toolMessage(`msg_tr_${String(index)}`, [
      toolResult(`call_r_${String(index)}`, 'read', textResult(body))]),
  ];
}

function tierConversation(): OpencodeMessage[] {
  const out: OpencodeMessage[] = [];
  for (let index = 1; index <= 6; index += 1) out.push(...tierTurn(index));
  return out;
}

function turnBody(index: number): string {
  return `result-${String(index)}: ${'R'.repeat(600)}`;
}

function tierConversationWithLiveMiss(): OpencodeMessage[] {
  const missBody = (path: string): string =>
    `ENOENT: ${path}\n\n${'no-such-file-'.repeat(70)}`;
  const out: OpencodeMessage[] = [];
  out.push(...tierTurn(1));
  out.push(...tierTurn(2));
  out.push(
    userMessage('msg_u_3', [text('Turn 3: read the missing one.')]),
    assistantMessage('msg_a_3', [
      reasoning(`Reasoning 3: ${'T'.repeat(600)}`),
      toolCall('call_r_3', 'read', { filePath: 'GONE_3.md' }),
    ]),
    toolMessage('msg_tr_3', [toolResult('call_r_3', 'read',
      errorResult(missBody('GONE_3.md')))]),
  );
  out.push(...tierTurn(4));
  out.push(...tierTurn(5));
  out.push(
    userMessage('msg_u_6', [text('Turn 6: read the note and the missing one.')]),
    assistantMessage('msg_a_6', [
      reasoning(`Reasoning 6: ${'T'.repeat(600)}`),
      toolCall('call_r_6', 'read', { filePath: 'src/note-6.md' }),
    ]),
    toolMessage('msg_tr_6', [toolResult('call_r_6', 'read',
      textResult(`result-6: ${'R'.repeat(600)}`))]),
    assistantMessage('msg_a_miss_6', [
      toolCall('call_miss_6', 'read', { filePath: 'GONE.md' }),
    ]),
    toolMessage('msg_miss_6', [toolResult('call_miss_6', 'read',
      errorResult(missBody('GONE.md')))]),
    assistantMessage('msg_a_close_6', [text('One is missing.')]),
  );
  return out;
}

function rearmConversation(): OpencodeMessage[] {
  return [
    userMessage('msg_rearm_u1', [text('Read both notes.')]),
    assistantMessage('msg_rearm_a1', [
      toolCall('call_rearm_1', 'read', { filePath: 'NOTES.md' }),
      toolCall('call_rearm_2', 'read', { filePath: 'OTHER.md' }),
    ]),
    toolMessage('msg_rearm_t1', [
      toolResult('call_rearm_1', 'read', textResult(`# Note\n\n${'body-'.repeat(400)}\n`)),
      toolResult('call_rearm_2', 'read', textResult(`# Other\n\n${'body-'.repeat(400)}\n`)),
    ]),
    assistantMessage('msg_rearm_a2', [text('Both notes say body.')]),
  ];
}

function forgetAllAnswer(prompt: string): string {
  const indices = new Set([...prompt.matchAll(/^([1-9][0-9]*)\. /gmu)]
    .map(match => match[1] ?? ''));
  return [...indices]
    .sort((left, right) => Number(left) - Number(right))
    .map(index => JSON.stringify({ [index]: { forgetall: true, summary: 'probe removal' } }))
    .join('\n');
}

function withCorrectionTurn(
  script: NonNullable<OpencodeMountOptions['askGenerate']>,
): NonNullable<OpencodeMountOptions['askGenerate']> {
  return async input => (input.prompt.startsWith('Your previous answer could not be applied')
    ? { text: '{}' }
    : script(input));
}

function tableAsksOf(records: OpencodeJournalRecord[]): OpencodeJournalRecord[] {
  return records.filter(record => record['stage'] !== 'correction');
}


class EventStream {
  private readonly queue: OpencodeHostEvent[] = [];
  private readonly waiters: ((result: IteratorResult<OpencodeHostEvent>) => void)[] = [];
  private closed = false;

  push(event: OpencodeHostEvent): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) { waiter({ done: false, value: event }); return; }
    this.queue.push(event);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<OpencodeHostEvent> {
    return {
      next: () => {
        const event = this.queue.shift();
        if (event !== undefined) return Promise.resolve({ done: false as const, value: event });
        if (this.closed) return Promise.resolve({ done: true as const, value: undefined });
        return new Promise(resolve => { this.waiters.push(resolve); });
      },
      return: async () => {
        this.close();
        return { done: true as const, value: undefined };
      },
    };
  }
}

interface FakeHooks {
  context: ((input: OpencodeSessionContext) => Promise<void> | void) | null;
  compaction: ((input: OpencodeCompactionContext) => Promise<void> | void) | null;
  generate: ((input: OpencodeSessionContext) => Promise<void> | void) | null;
  idle: ((input: OpencodeIdleHookInput) => Promise<void> | void) | null;
}

interface FakeHost {
  context: OpencodePluginContext;
  readonly stream: EventStream;
  readonly added: OpencodeToolDefinition[];
  readonly hooks: FakeHooks;
  readonly generateCalls: OpencodeGenerateInput[];
  readonly generateArrays: OpencodeMessage[][];
  readonly compactCalls: OpencodeCompactInput[];
  sessionRows: Record<string, unknown>[] | null;
  onGenerate: ((input: OpencodeGenerateInput, host: FakeHost)
    => Promise<OpencodeGenerateOutput>) | null;
}

function fakeHost(params: {
  readonly directory: string;
  readonly hostOptions?: Record<string, unknown>;
  readonly catalogWindow?: number;
  readonly modelCatalog?: OpencodeModelCatalog;
  readonly refuseGenerateHook?: boolean;
}): FakeHost {
  const stream = new EventStream();
  const added: OpencodeToolDefinition[] = [];
  const hooks: FakeHooks = { context: null, compaction: null, generate: null, idle: null };
  const generateCalls: OpencodeGenerateInput[] = [];
  const generateArrays: OpencodeMessage[][] = [];
  const compactCalls: OpencodeCompactInput[] = [];
  const host = {
    stream, added, hooks, generateCalls, generateArrays, compactCalls, onGenerate: null,
    sessionRows: null,
  } as unknown as FakeHost;
  host.context = {
    location: { directory: params.directory },
    options: params.hostOptions ?? {},
    model: params.modelCatalog ?? {
      get: () => ({ limit: { context: params.catalogWindow ?? WINDOW } }),
    },
    session: {
      hook: async (
        name: 'context' | 'experimental.idle' | 'compaction' | 'generate',
        callback: ((input: OpencodeSessionContext) => Promise<void> | void)
          | ((input: OpencodeIdleHookInput) => Promise<void> | void)
          | ((input: OpencodeCompactionContext) => Promise<void> | void),
      ) => {
        if (name === 'context') {
          hooks.context = callback as (input: OpencodeSessionContext) => Promise<void> | void;
          return {};
        }
        if (name === 'compaction') {
          hooks.compaction = callback as (input: OpencodeCompactionContext) => Promise<void> | void;
          return {};
        }
        if (name === 'generate') {
          if (params.refuseGenerateHook === true) {
            throw new Error('the host refuses the generate hook');
          }
          hooks.generate = callback as (input: OpencodeSessionContext) => Promise<void> | void;
          return {};
        }
        if (name === 'experimental.idle') {
          hooks.idle = callback as (input: OpencodeIdleHookInput) => Promise<void> | void;
          return {};
        }
        throw new Error(`unexpected session hook ${String(name)}`);
      },
      generate: async (input: OpencodeGenerateInput): Promise<OpencodeGenerateOutput> => {
        generateCalls.push(input);
        if (host.onGenerate !== null) return host.onGenerate(input, host);
        return { text: '{}' };
      },
      compact: async (input: OpencodeCompactInput): Promise<OpencodeCompactOutput> => {
        compactCalls.push(input);
        return { id: input.id, sessionID: input.sessionID };
      },
      context: async () => host.sessionRows,
    },
    tool: {
      transform: async (callback) => {
        await callback({ add: tool => { added.push(tool); } });
        return {};
      },
      hook: async (
        name: 'execute.after',
        callback: (input: OpencodeAfterToolInput) => Promise<void> | void,
      ) => {
        if (name !== 'execute.after') throw new Error('unexpected tool hook');
        void callback;
        return {};
      },
    },
    event: { subscribe: () => stream },
  };
  return host;
}

async function fireContext(
  host: FakeHost, messages: OpencodeMessage[], model?: unknown,
  overrideSessionId: string = sessionId,
): Promise<void> {
  const hook = host.hooks.context;
  assert.ok(hook !== null, 'the plugin registered the context hook');
  await hook({
    sessionID: overrideSessionId, messages,
    ...(model === undefined ? {} : { model }),
  });
}

async function fireStep(
  host: FakeHost, lines: ReturnType<typeof journalLines>,
  messageId: string, inputTokens: number,
): Promise<void> {
  const before = lines.of('usage-reconciled').length;
  host.stream.push(stepEvent(messageId, inputTokens));
  await waitFor(() => lines.of('usage-reconciled').length > before,
    `the host step row ${messageId} to reconcile`);
}



function seedQueuedTierTwo(
  target: ReturnType<typeof sessionStorage>, fresh = false,
): void {
  const written = writeDurableTierState(target, {
    ...emptyTierState(),
    ...(fresh ? { t2ArmUnserved: true } : {}),
    trigger: { ...emptyTierState().trigger, t1Failed45: true, t2Queued: true },
  });
  assert.equal(written.ok, true, 'the queued tier-2 state is durable');
}



function seededFold(raw: readonly OpencodeMessage[], textValue: string): DurableTierState {
  const spanMessages = 20;
  const start = raw[0];
  const end = raw[spanMessages];
  assert.ok(start?.id !== undefined && end?.id !== undefined, 'the anchors carry ids');
  const startAnchor = { id: start.id, sha256: messageContentHash(start) };
  return {
    ...emptyTierState(),
    headAnchor: startAnchor,
    fold: {
      text: textValue,
      startAnchor,
      endAnchor: { id: end.id, sha256: messageContentHash(end) },
      shadowedCount: spanMessages,
    },
  };
}


const UNASKED_TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
  pruneThresholdTokens: 5_000,
  keepReasoningTurns: 2,
});

async function openQueuedUnasked(
  root: string, id: string, lines: ReturnType<typeof journalLines>,
  windowTokens: number, askGenerate?: OpencodeMountOptions['askGenerate'],
  askTimeoutMs?: number,
): Promise<{ readonly host: FakeHost; readonly cleanupMount: () => void | Promise<void> }> {
  const host = fakeHost({ directory: join(root, 'folder') });
  if (askGenerate !== undefined) host.onGenerate = askGenerate;
  const cleanupMount = await createOpencodePlugin({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: UNASKED_TIERED,
    contextWindowTokens: windowTokens,
    ...(askTimeoutMs === undefined ? {} : { askTimeoutMs }),
  }).setup(host.context);
  return { host, cleanupMount };
}


function skillConversation(): OpencodeMessage[] {
  return [
    userMessage('msg_skill_u', [text('Load the skill before touching the parser.')]),
    assistantMessage('msg_skill_a', [
      reasoning('Reasoning skill: the skill body must be loaded whole.'),
      toolCall('call_skill_1', 'skill', { name: 'zebra-skill', payload: 'P'.repeat(600) }),
    ]),
    toolMessage('msg_skill_t', [toolResult('call_skill_1', 'skill',
      textResult(`# TDD Skill\n\n${'SKILL-BODY-'.repeat(120)}\n`))]),
    assistantMessage('msg_skill_close', [text('Loaded the tdd skill.')]),
    ...tierConversation(),
  ];
}


function forgetKindAnswer(prompt: string, kind: string): string {
  const matches = [...prompt.matchAll(/^([1-9][0-9]*)\. \[([a-z-]+)\]/gmu)];
  return matches
    .filter(match => match[2] === kind)
    .map(match => JSON.stringify({ [String(match[1])]: {
      forgetall: true, summary: 'probe removal' } }))
    .join('\n');
}



const MOUNT_ARM_TIERED: TieredCompactionConfig = Object.freeze({
  ...DEFAULT_TIERED_COMPACTION,
  t2PostPassRatio: 0.45,
  tierLineRatio: 0.7,
  pruneThresholdTokens: 100_000,
  keepReasoningTurns: 4,
});

function isolateHostConfig(dir: string): () => void {
  const names = ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME'] as const;
  const saved = names.map(name => [name, process.env[name]] as const);
  process.env.OPENCODE_CONFIG = join(dir, 'absent-opencode.json');
  process.env.OPENCODE_CONFIG_DIR = join(dir, 'absent-config-dir');
  process.env.XDG_CONFIG_HOME = join(dir, 'empty-xdg');
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

async function fireBilledStep(
  host: FakeHost, lines: ReturnType<typeof journalLines>, id: string,
  messageId: string, inputTokens: number,
): Promise<void> {
  const before = lines.of('usage-reconciled').length;
  host.stream.push({
    type: 'session.step.ended',
    data: {
      sessionID: id,
      assistantMessageID: messageId,
      finish: 'stop',
      cost: 0,
      tokens: { input: inputTokens, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  });
  await waitFor(() => lines.of('usage-reconciled').length > before,
    `the host step row ${messageId} to reconcile`);
}

function keepAllAnswer(prompt: string): string {
  const rows = [...prompt.matchAll(/^([1-9][0-9]*)\. .*\[([0-9]+) lines?\]\s*$/gmu)];
  return rows.map((match) => {
    const index = match[1] ?? '0';
    const lines = Number(match[2] ?? '0');
    return JSON.stringify({
      [index]: { keeplines: [[1, lines]], forgotten: 'None' },
    });
  }).join('\n');
}

function mountLaneGenerate(
  host: FakeHost, lines: ReturnType<typeof journalLines>, suffix: string,
): (input: OpencodeGenerateInput) => Promise<OpencodeGenerateOutput> {
  return async input => {
    if (!input.prompt.includes('<cremator-summary')) return { text: keepAllAnswer(input.prompt) };
    const outgoing: OpencodeMessage[] = [
      userMessage(`msg_${suffix}_raw`, [text('host rows the hook must replace')]),
      userMessage(`msg_${suffix}_prompt`, [text(input.prompt)]),
    ];
    if (host.hooks.generate !== null) {
      await host.hooks.generate({ sessionID: input.sessionID, messages: outgoing });
    }
    host.generateArrays.push(structuredClone(outgoing) as OpencodeMessage[]);
    host.stream.push({
      type: 'session.step.ended',
      data: {
        sessionID: input.sessionID,
        assistantMessageID: `msg_${suffix}_t3_step`,
        finish: 'stop',
        cost: 0,
        tokens: { input: 5_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    await waitFor(
      () => lines.of('usage-missing').some(line => line['reason'] === 't3-request'),
      'the in-flight T3 step row to be processed');
    return { text: `checkpoint: ${suffix} folded the early reads and reasoning.` };
  };
}


test('ADR-0132: a served press folds under the tier-2 line', async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_press_under_line';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    await mount.cremateT2(id);
    const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await mount.requestOnly('compaction', input);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2',
      'a press folds whatever the fold can fold, whatever the line says');
    assert.equal(lines.of('t2-fold-skipped').length, 0, 'no dry miss is named');
    assert.equal(lines.of('t3-summary-skipped').length + lines.of('t3-summarized').length,
      0, 'a written fold buys no model call');
    const entry = mount.sessions.get(id);
    assert.notEqual(entry?.tiers.fold, undefined, 'the fold is recorded on the tier state');
    assert.equal(entry?.tiers.fold?.text.length !== 0, true, 'and carries the fold text');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ADR-0132: a press writes a fold the tier-3 share would escalate', async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_press_over_t3';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: { ...TEST_TIERED, tierLineRatio: 0.1 },
    contextWindowTokens: 10_000,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    await mount.cremateT2(id);
    const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await mount.requestOnly('compaction', input);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2',
      'a press writes the fold the tier-3 share would escalate');
    assert.equal('escalation' in hijack, false,
      'a written fold names no escalation: the rung is read off the fold\'s reading');
    assert.equal(hijack['nextDecision'], 'measured-reading',
      'the row says the measured reading decides tier 3 next');
    assert.equal(lines.of('t2-fold-skipped').length, 0, 'no dry miss is named');
    assert.equal(lines.of('t3-summary-skipped').length + lines.of('t3-summarized').length,
      0, 'a written fold starts no tier 3');
    const entry = mount.sessions.get(id);
    assert.notEqual(entry?.tiers.fold, undefined, 'the fold is recorded on the tier state');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ADR-0132: a press while a cremation is running is refused busy at once', async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_press_busy';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: WINDOW,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    const running = mount.cremate(id);
    const order = await mount.cremateT2(id);
    assert.equal(order.reason, 'busy', 'the order names the running pass');
    assert.equal(order.fired, false, 'and no pass of its own ran');
    const command: Record<string, unknown> = lines.of('cremate-command').at(-1) ?? {};
    assert.equal(command['reason'], 'busy', 'the refusal is journaled with its reason');
    assert.equal(command['item'], 'T2 cremate at next compaction',
      'under the item\'s own words');
    await running;
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1375: crematorModelSettings is read with the dsh record\'s five names', () => {
  const record = resolveOpencodeModelSettings({
    differentiateModels: true,
    subagentsInheritParent: false,
    models: {
      'deepseek/chat': { enabled: false, t1Percent: 30 },
      'x/y': { enabled: true, t1Tokens: 12_000 },
    },
  });
  assert.deepEqual(record, {
    differentiateModels: true,
    subagentsInheritParent: false,
    models: {
      'deepseek/chat': { enabled: false, t1Percent: 30 },
      'x/y': { enabled: true, t1Tokens: 12_000 },
    },
  });
  assert.equal(resolveOpencodeModelSettings(undefined), null,
    'no record is the chain every mount read before');
});

test('ISSUE-1375: a wrong name, type, key or band is refused at the mount', () => {
  assert.throws(() => resolveOpencodeModelSettings({ crematorTieredCompaction: true }),
    /crematorModelSettings\.crematorTieredCompaction is not a setting/);
  assert.throws(() => resolveOpencodeModelSettings({ differentiateModels: 'yes' }),
    /differentiateModels must be a boolean/);
  assert.throws(() => resolveOpencodeModelSettings({ models: { chat: { enabled: true } } }),
    /models\.chat is not a provider\/model key/);
  assert.throws(() => resolveOpencodeModelSettings({
    models: { 'p/m': { t1Percent: 150 } },
  }), /t1Percent must be a whole percent in \[10, 99\]/);
  assert.throws(() => resolveOpencodeModelSettings({
    models: { 'p/m': { t1Tokens: 1.5 } },
  }), /t1Tokens must be a positive safe integer/);
});

test('ISSUE-1375: the model entry answers between the session record and the mount config', () => {
  const mount = { enabled: true, pruneThresholdTokens: 50_000,
    t2PostPassRatio: 0.5, tierLineRatio: 0.5 };
  const window = 100_000;
  const sessionPercent = { ...EMPTY_SESSION_POLICY, t1Percent: 50 };
  assert.equal(overridesOf(sessionPercent, window, mount,
    { t1Percent: 20 })?.t1Tokens, tokensOfPercent(50, window),
  'the session file is the first layer');
  assert.equal(overridesOf(EMPTY_SESSION_POLICY, window, mount,
    { enabled: false, t1Percent: 20 })?.t1Tokens, tokensOfPercent(20, window),
  'the entry is the second layer');
  assert.equal(overridesOf(EMPTY_SESSION_POLICY, window, mount,
    { enabled: false, t1Percent: 20 })?.enabled, false,
  'its switch stands while the session names none');
  assert.equal(overridesOf(EMPTY_SESSION_POLICY, window, mount, null), null,
  'no entry leaves the mount, byte for byte');
});

test('ISSUE-1375: a model count above its window is refused by name', () => {
  const mount = { enabled: true, pruneThresholdTokens: 50_000,
    t2PostPassRatio: 0.5, tierLineRatio: 0.5 };
  assert.throws(() => overridesOf(EMPTY_SESSION_POLICY, 100_000, mount,
    { t1Tokens: 200_000 }), /above its context window 100000/);
  assert.equal(overridesOf({ ...EMPTY_SESSION_POLICY, t1Percent: 50 }, 100_000, mount,
    { t1Tokens: 200_000 })?.t1Tokens, tokensOfPercent(50, 100_000));
});

test('ISSUE-1375: a refused model size writes one row across three policy applies',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const lines = journalLines();
  const id = 'ses_refused_once';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 10_000,
    modelSettings: {
      differentiateModels: true, subagentsInheritParent: false,
      models: { 'mock/model-a': { enabled: false, t1Tokens: 20_000 } },
    },
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(tierConversation()) as OpencodeMessage[],
      { model: { providerID: 'mock', id: 'model-a' } });
    mount.policySet(id, { clear: true });
    mount.policySet(id, { clear: true });
    mount.policySet(id, { clear: true });
    assert.equal(lines.of('model-settings-refused').length, 1,
      'three policy applies, one refusal row');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1407: a fold\'s post-splice baseline and a pending summary survive the durable round trip', () => {
  const dir = scratch();
  const root = join(dir, 'store');
  try {
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), 'ses_durable_t2');
    const trigger = new PruneWindowTrigger(200_000, 40_000, TEST_TIERED);
    trigger.noteT2FoldCompleted();
    const pending = trigger.snapshot();
    assert.equal(pending.baselineReason, 'post-t2',
      'the fold leaves its own post-splice baseline pending');
    const written = writeDurableTierState(target, { ...emptyTierState(), trigger: pending });
    assert.equal(written.ok, true, 'the fold\'s own baseline is durable');
    const read = readDurableTierState(target);
    assert.notEqual(read, null, 'and the record reads back');
    assert.equal(read?.trigger.baselineReason, 'post-t2',
      'the reason core\'s restore accepts survives the trip');
    assert.equal(read?.trigger.baselinePending, true, 'with the pending baseline it names');

    trigger.observeTier(120_000);
    const owed = trigger.snapshot();
    assert.equal(owed.t3Pending, true, 'the summary waits for the mount');
    assert.equal(owed.t2Queued, true, 'and the fold\'s own queue is spent into it');
    const writtenOwed = writeDurableTierState(target, { ...emptyTierState(), trigger: owed });
    assert.equal(writtenOwed.ok, true, 'the pending summary is durable');
    assert.equal(readDurableTierState(target)?.trigger.t3Pending, true,
      'and a restart still owes the summary');
  } finally {
    cleanup(dir);
  }
});

test('ISSUE-1407: a press folds at the next compaction with the baseline under the tier-2 line',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_press_baseline_under_line';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 10_000,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    entry.pruneTrigger.restore({ ...entry.pruneTrigger.snapshot(), lastFireUsage: 2_000 });
    assert.equal(entry.pruneTrigger.t2SoftLine, 4_501, 'the line the order sits under');
    await mount.cremateT2(id);
    assert.equal(entry.tiers.manualT2, true, 'the order is the adapter\'s own durable fact');
    assert.equal(entry.pruneTrigger.tierTwoQueued, false, 'and it arms no automatic queue');
    const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await mount.requestOnly('compaction', input);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2',
      'the compaction hook serves the order it was given');
    assert.notEqual(entry?.tiers.fold, undefined, 'and the fold is written');
    assert.equal(entry?.tiers.manualT2, false, 'the order is spent with the fold');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1419: a saved T2 cremate order survives the restart and is served',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_press_restart';
  const open = () => createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: WINDOW,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  const first = open();
  try {
    await first.transform(id, structuredClone(raw) as OpencodeMessage[]);
    const order = await first.cremateT2(id);
    assert.equal(order.reason, 'ordered', 'the press takes the order');
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
    assert.equal(readDurableTierState(target)?.manualT2, true,
      'the order is on disk, not only in the in-memory entry');
  } finally {
    await first.close();
  }
  const second = open();
  try {
    await second.transform(id, structuredClone(raw) as OpencodeMessage[]);
    const entry = second.sessions.get(id);
    assert.equal(entry?.tiers.manualT2, true, 'the reopened mount reads the order');
    assert.equal(second.policyGet(id).foldArmed, true, 'and the menu shows it armed');
    const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await second.requestOnly('compaction', input);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2', 'the restarted hook serves the order');
    assert.equal(entry?.tiers.manualT2, false, 'and the served order is spent');
  } finally {
    await second.close();
    cleanup(dir);
  }
});

test('ISSUE-1419: the baseline verdict and its compaction exemption survive the durable round trip', () => {
  const dir = scratch();
  const root = join(dir, 'store');
  try {
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), 'ses_baseline_marks');
    const verdict = new PruneWindowTrigger(200_000, 40_000, TEST_TIERED);
    verdict.restore({
      lastFireUsage: 120_000, belowSinceFire: false, baselinePending: false,
      baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
      baselineOverPassLine: true, baselineFromCompaction: false,
    });
    const snapshot = verdict.snapshot();
    assert.equal(snapshot.baselineOverPassLine, true, 'the pass left its verdict');
    assert.equal(snapshot.t1Failed45, false, 'and its miss was spent with the queue');
    assert.equal(writeDurableTierState(target, { ...emptyTierState(), trigger: snapshot }).ok,
      true, 'the verdict is durable');
    const read = readDurableTierState(target);
    assert.equal(read?.trigger.baselineOverPassLine, true,
      'the reader keeps the verdict when the fallback field is false');
    assert.notEqual(read?.trigger.baselineFromCompaction, true, 'and names no exemption');
    const resumed = new PruneWindowTrigger(200_000, 40_000, TEST_TIERED);
    if (read !== null) resumed.restore(read.trigger);
    assert.equal(resumed.t1StoodDown, true, 'the restart keeps the stand-down');

    const exempt = new PruneWindowTrigger(200_000, 40_000, TEST_TIERED);
    exempt.restore({ ...snapshot, baselineFromCompaction: true });
    assert.equal(writeDurableTierState(target, { ...emptyTierState(), trigger: exempt.snapshot() }).ok,
      true, 'the compaction baseline is durable');
    const exemptRead = readDurableTierState(target);
    assert.equal(exemptRead?.trigger.baselineFromCompaction, true,
      'the reader keeps the exemption');
    const resumedExempt = new PruneWindowTrigger(200_000, 40_000, TEST_TIERED);
    if (exemptRead !== null) resumedExempt.restore(exemptRead.trigger);
    assert.equal(resumedExempt.t1StoodDown, false, 'and the resumed latch is exempt');
  } finally {
    cleanup(dir);
  }
});

test('ISSUE-1419: the menu draws the fire a below-bar dip re-arms',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const lines = journalLines();
  const id = 'ses_menu_below_bar';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: WINDOW,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(tierConversation()) as OpencodeMessage[]);
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    entry.pruneTrigger.restore({
      lastFireUsage: 120_000, belowSinceFire: false, baselinePending: false,
      baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
      baselineOverPassLine: true, baselineFromCompaction: false,
    });
    assert.equal(entry.pruneTrigger.t1StoodDown, true, 'the pass stood tier 1 down');
    assert.equal(entry.pruneTrigger.t1Held, true, 'and the trigger holds it');
    entry.pruneTrigger.observeTier(400);
    assert.equal(entry.pruneTrigger.t1StoodDown, true, 'the verdict still stands');
    assert.equal(entry.pruneTrigger.t1Held, false, 'but the below-bar dip lifted the hold');
    const view = mount.policyGet(id);
    assert.equal(view.stoodDown, undefined, 'the menu stops reporting a stand-down');
    assert.equal(view.nextFireTokens, 900,
      'and names the fire the next crossing makes');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1424: a reading a pass left over the line, then a dip under the bar, is not a stop',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const lines = journalLines();
  const id = 'ses_menu_excursion';
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: { ...TEST_TIERED, t2PostPassRatio: 0.4, pruneThresholdTokens: 80_000 },
    contextWindowTokens: WINDOW,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(tierConversation()) as OpencodeMessage[]);
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session is open');
    entry.pruneTrigger.restore({
      lastFireUsage: 85_000, belowSinceFire: false, baselinePending: false,
      baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false, t2Queued: false,
      baselineOverPassLine: true, baselineFromCompaction: false,
    });
    assert.equal(entry.pruneTrigger.t1StoodDown, true, 'the pass left a reading over its line');
    assert.equal(entry.pruneTrigger.t1Held, true, 'and the trigger holds it');
    assert.equal(mount.policyGet(id).stoodDown, true, 'the menu draws the stop');
    entry.pruneTrigger.observeTier(79_000);
    assert.equal(entry.pruneTrigger.t1StoodDown, true, 'the verdict survives the dip');
    assert.equal(entry.pruneTrigger.t1Held, false, 'but the dip under the bar lifts the hold');
    assert.equal(mount.policyGet(id).stoodDown, undefined, 'the menu stops claiming a stop');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});
test('ISSUE-922: the install row follows the durable write, and a failed write is named',
  async () => {
    const dir = scratch();
    const root = join(dir, 'store');
    const id = 'ses_install_journal';
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
    mkdirSync(dirname(target.databasePath), { recursive: true });
    mkdirSync(target.databasePath, { recursive: true });
    const failedLines = journalLines();
    const memoryLedger = await openLedger(
      { kind: 'memory', databasePath: ':memory:', blobRoot: ':memory:' },
      { nowMs: () => Date.now() });
    const failed = createOpencodeMount({
      storage: { crematorStorageRoot: root },
      openLedger: async () => memoryLedger,
      journal: record => failedLines.records.push(record),
    });
    try {
      await failed.transform(id, structuredClone(minimalConversation()) as OpencodeMessage[]);
      assert.equal(failedLines.of('install').length, 0,
        'no install row claims an identity the durable file does not hold');
      const errorRow: Record<string, unknown> = failedLines.of('install-persist-error').at(0) ?? {};
      assert.equal(failedLines.of('install-persist-error').length, 1,
        'the failed write is named install-persist-error');
      assert.equal(errorRow['state'], 'restart', 'the row names the boundary it tried');
      assert.equal(errorRow['generation'], 1, 'and the generation it tried');
      assert.equal(errorRow['retry'], 'next-open', 'the retry is the next open');
      assert.equal(typeof errorRow['message'], 'string', 'the write failure is named');
      assert.equal(readDurableInstall(target), null, 'the durable file holds no install');
    } finally {
      await failed.close();
      await memoryLedger.close().catch(() => {});
    }
    rmSync(target.databasePath, { recursive: true, force: true });
    const lines = journalLines();
    let sawLandedRecord = false;
    const open = createOpencodeMount({
      storage: { crematorStorageRoot: root },
      journal: record => {
        lines.records.push(record);
        if (record.kind === 'install') {
          sawLandedRecord = readDurableInstall(target)?.sessionId === id;
        }
      },
    });
    try {
      await open.transform(id, structuredClone(minimalConversation()) as OpencodeMessage[]);
      assert.equal(lines.of('install-persist-error').length, 0, 'the retry landed');
      assert.equal(lines.of('install').length, 1, 'one install row after the write');
      assert.equal(sawLandedRecord, true,
        'the install row is written after the durable identity is readable');
      assert.equal(readDurableInstall(target)?.sessionId, id,
        'the durable identity names this session');
    } finally {
      await open.close();
      cleanup(dir);
    }
  });


function seedFoldArmed(root: string, id: string, raw: readonly OpencodeMessage[]): void {
  const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
  const written = writeDurableTierState(target, {
    ...emptyTierState(),
    t2ArmUnserved: true,
    trigger: {
      ...emptyTierState().trigger,
      t1Failed45: true,
      t2Queued: true,
      lastFireUsage: estimateMessagesTokens(raw),
      belowSinceFire: false,
    },
  });
  assert.equal(written.ok, true, 'the armed queue is durable');
}

const OWED_FOLD_TEXT = `checkpoint: ${'F'.repeat(1_200)}`;

function seedFoldOwesBaseline(
  root: string, id: string, raw: readonly OpencodeMessage[], foldText: string,
): void {
  const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
  const state = seededFold(raw, foldText);
  const written = writeDurableTierState(target, {
    ...state,
    trigger: {
      ...state.trigger,
      baselinePending: true,
      baselineReason: 'post-t2',
      t2Count: 1,
    },
  });
  assert.equal(written.ok, true,
    'the written fold and its pending post-splice baseline are durable');
}

test('ISSUE-1352: an armed fold is written where the priced projection misses',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_fold_on_quote_miss';
  seedFoldArmed(root, id, raw);
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await mount.requestOnly('compaction', input);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2',
      'the fold the projection said would miss is written');
    assert.equal((hijack['postFoldTokens'] as number) > 451, true,
      'and the priced projection really is over the 45% line');
    assert.equal('escalation' in hijack, false, 'the row names no escalation');
    assert.equal(lines.of('t2-fold-skipped').length, 0, 'no dry miss is named');
    const entry = mount.sessions.get(id);
    assert.notEqual(entry?.tiers.fold, undefined, 'the fold is recorded');
    assert.equal((input as { result?: { metadata?: { racoonsTier?: unknown } } })
      .result?.metadata?.racoonsTier, 'folded', 'and the hook is answered with the fold');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1352: a written fold\'s row carries no escalation',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_fold_no_escalation';
  seedFoldArmed(root, id, raw);
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: { ...TEST_TIERED, tierLineRatio: 0.1 },
    contextWindowTokens: 10_000,
    askGenerate: async input => ({ text: forgetAllAnswer(input.prompt) }),
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    const input = { sessionID: id, messages: structuredClone(raw) as OpencodeMessage[] } as
      OpencodeSessionContext & { result?: unknown };
    await mount.requestOnly('compaction', input);
    const hijack: Record<string, unknown> = lines.of('tier-hijack').at(-1) ?? {};
    assert.equal(hijack['decision'], 'write-t2', 'the fold is written');
    const postFoldTokens = hijack['postFoldTokens'] as number;
    assert.equal(postFoldTokens >= 1_001, true, 'the projection is over the tier-3 share');
    assert.equal(postFoldTokens < 4_501, true, 'and under the tier-2 line');
    assert.equal('escalation' in hijack, false,
      'a written fold\'s row names no escalation');
    assert.equal(lines.of('t2-fold-skipped').length, 0, 'no dry miss is named');
    assert.equal(lines.of('t3-summary-skipped').length + lines.of('t3-summarized').length,
      0, 'and a written fold buys no model call');
    assert.notEqual(mount.sessions.get(id)?.tiers.fold, undefined, 'the fold is recorded');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1355: a fold over the line buys one summary at the next request',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_owed_summary_request';
  seedFoldOwesBaseline(root, id, raw, OWED_FOLD_TEXT);
  const asks: string[] = [];
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => {
      if (!input.prompt.includes('<cremator-summary')) {
        return { text: forgetAllAnswer(input.prompt) };
      }
      asks.push(input.prompt);
      matchAndApplyT3GenerateHook(
        mount.sessions.get(id)?.t3InFlight ?? null,
        [userMessage('msg_owed_ask_u', [text(input.prompt)])]);
      return { text: '<cremator-summary part="1">\nEarly turns folded into this checkpoint.\n</cremator-summary>' };
    },
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    assert.equal(asks.length, 1, 'the next request buys exactly one summary');
    assert.equal(lines.of('t3-summary-skipped').length, 0, 'nothing refused it');
    const summarized: Record<string, unknown> = lines.of('t3-summarized').at(-1) ?? {};
    assert.equal(summarized['requestKind'], 'request',
      'the summary is bought at the request boundary, not a compaction');
    const row: Record<string, unknown> = lines.of('prune-threshold').at(-1) ?? {};
    assert.equal(summarized['measuredReading'], row['estimatedTokens'],
      'and it is priced on the measured reading the boundary consumed');
    const entry = mount.sessions.get(id);
    assert.equal(entry?.tiers.summaries.length, 1, 'the summary is recorded');
    assert.equal(entry?.tiers.fold, null, 'and absorbs the fold it replaced');
    assert.equal(entry?.pruneTrigger.tierThreePending, false, 'the debt is spent');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1355: a failed summary still spends the fold\'s debt',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_owed_summary_failed';
  seedFoldOwesBaseline(root, id, raw, OWED_FOLD_TEXT);
  const asks: string[] = [];
  let reopened: ReturnType<typeof createOpencodeMount> | null = null;
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 1_000,
    askGenerate: async input => {
      if (!input.prompt.includes('<cremator-summary')) {
        return { text: forgetAllAnswer(input.prompt) };
      }
      asks.push(input.prompt);
      return { text: '<cremator-summary part="1">\nUnconfirmed reply.\n</cremator-summary>' };
    },
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    assert.equal(asks.length, 1, 'the first request buys the summary');
    const skipped: Record<string, unknown> = lines.of('t3-summary-skipped').at(-1) ?? {};
    assert.equal(skipped['reason'], 'prefix-unconfirmed', 'and the host refuses it');
    assert.equal(mount.sessions.get(id)?.pruneTrigger.tierThreePending, false,
      'the debt is spent even though no summary landed');
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
    assert.notEqual(readDurableTierState(target)?.trigger.t3Pending, true,
      'and the file no longer owes it');
    await mount.close();
    reopened = createOpencodeMount({
      storage: { crematorStorageRoot: root },
      journal: record => lines.records.push(record),
      tieredCompaction: TEST_TIERED,
      contextWindowTokens: 1_000,
      askGenerate: async input => {
        if (input.prompt.includes('<cremator-summary')) asks.push(input.prompt);
        return { text: forgetAllAnswer(input.prompt) };
      },
    });
    await reopened.transform(id, structuredClone(raw) as OpencodeMessage[]);
    assert.equal(asks.length, 1, 'the next request, even after a restart, buys nothing');
    assert.equal(reopened.sessions.get(id)?.tiers.fold === null, false,
      'and the fold still stands unsummarized');
  } finally {
    await reopened?.close();
    await mount.close();
    cleanup(dir);
  }
});
test('ISSUE-1355: a fold at or under the line buys no summary',
  { timeout: 20000 }, async () => {
  const dir = scratch();
  const root = join(dir, 'store');
  const raw = tierConversation();
  const lines = journalLines();
  const id = 'ses_owed_summary_under';
  seedFoldOwesBaseline(root, id, raw, OWED_FOLD_TEXT);
  const asks: string[] = [];
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => lines.records.push(record),
    tieredCompaction: TEST_TIERED,
    contextWindowTokens: 200_000,
    askGenerate: async input => {
      if (input.prompt.includes('<cremator-summary')) asks.push(input.prompt);
      return { text: forgetAllAnswer(input.prompt) };
    },
  });
  try {
    await mount.transform(id, structuredClone(raw) as OpencodeMessage[]);
    assert.equal(asks.length, 0, 'a fold at or under the line buys no summary');
    assert.equal(lines.of('t3-summarized').length, 0, 'and writes no summary row');
    assert.equal(lines.of('t3-summary-skipped').length, 0, 'and nothing to refuse');
    const row: Record<string, unknown> = lines.of('prune-threshold').at(-1) ?? {};
    assert.equal(row['t3Pending'], false, 'the boundary names no debt');
    const entry = mount.sessions.get(id);
    assert.equal(entry?.pruneTrigger.tierThreePending, false, 'the hold is released');
    assert.notEqual(entry?.tiers.fold, undefined, 'and the fold stands unsummarized');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});
runSuite('packages/adapters/opencode/test/tier-plugin.test.ts');

