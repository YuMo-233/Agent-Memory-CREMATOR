import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { LedgerError } from '@cremator/core';
import type { RecallRecord } from '@cremator/core';
import type { DshMountContext, DshMountEvent, DshMountSession } from '../src/plugin.js';
import { createRacoonsPlugin } from '../src/plugin.js';
import { RECALL_MISSING_LINE, createDshRecallTool } from '../src/tools.js';
import { dshRetentionOf } from '../src/retention.js';
import type { DshToolResultItem } from '../src/envelope.js';
import { isReceiptShapeText } from '../src/receipt-shape.js';

const RECEIPT = `[not retained] big.txt lines 1–2 — about: an old copy · `
  + `necromancy recall:sha256:${'a'.repeat(64)}`;

function source(bytes: string): Uint8Array { return new TextEncoder().encode(bytes); }

function throws(code: 'not-found' | 'hash-mismatch', message: string):
  () => Promise<RecallRecord> {
  return async () => { throw new LedgerError(code, message); };
}

test('ADR-0084: an invalid id answers the one line and never throws', async () => {
  const tool = createDshRecallTool({ recall: throws('not-found', 'never called') });
  const value = await tool.execute({ id: '' }) as { text: string };
  assert.equal(value.text, RECALL_MISSING_LINE);
});

test('ADR-0084: an unknown id and a missing blob both answer the one line', async () => {
  for (const failure of [throws('not-found', 'Missing recall recall:sha256:0'),
    throws('not-found', 'Missing blob abc')]) {
    const tool = createDshRecallTool({ recall: failure });
    const value = await tool.execute({ id: `recall:sha256:${'0'.repeat(64)}` }) as
      { text: string; parts: readonly unknown[]; byteLength: number };
    assert.equal(value.text, RECALL_MISSING_LINE);
    assert.equal(value.byteLength, 0);
    assert.deepEqual(value.parts, []);
  }
});

test('ADR-0084: a throwing source is called once: no retry, one answer', async () => {
  let calls = 0;
  const tool = createDshRecallTool({ recall: async () => {
    calls += 1;
    throw new LedgerError('not-found', 'Missing recall');
  } });
  const value = await tool.execute({ id: `recall:sha256:${'b'.repeat(64)}` }) as { text: string };
  assert.equal(value.text, RECALL_MISSING_LINE);
  assert.equal(calls, 1, 'a failure is not retried');
});

test('ADR-0084: the receipt retention rule keeps a receipt row out of a pass', () => {
  const item: DshToolResultItem = { id: 'r1', role: 'tool', callId: 'c1', toolName: 'read',
    bytes: source(RECEIPT), turnOrdinal: 0, stepOrdinal: 1 };
  const verdict = dshRetentionOf('r1', [item]);
  assert.equal(verdict?.code, 'receipt-text-retained');
  assert.equal(dshRetentionOf('absent', [item]), null);
});

test('ADR-0118: a recall answer is an ordinary candidate, judged by the same rules', () => {
  const answer: DshToolResultItem = { id: 'r2', role: 'tool', callId: 'c2', toolName: 'necromancy',
    bytes: source('line one\nline two\nline three\n'), turnOrdinal: 0, stepOrdinal: 1 };
  assert.equal(dshRetentionOf('r2', [answer]), null,
    'the necromancy answer clears the retention rules like any other result');
  const container: DshToolResultItem = { id: 'r3', role: 'tool', callId: 'c3', toolName: 'read',
    bytes: source('line one\nline two\nline three\nline four\n'), turnOrdinal: 0, stepOrdinal: 2 };
  assert.equal(dshRetentionOf('r2', [answer, container])?.code, 'contained-in-live-result');
});

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: [], contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown) {
      const event: DshMountEvent = Object.freeze({ type, seq: log.length,
        data: Object.freeze(structuredClone(data)) });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener: (session: FakeSession, event: DshMountEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

interface ToolRig {
  readonly tools: Map<string, { execute(args: unknown): Promise<unknown> }>;
  readonly boundary: (session: FakeSession, turn: number) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

type JournalLine = { kind: string; [field: string]: unknown };

async function mountWithTools(storageRoot: string, lines: JournalLine[] = []): Promise<ToolRig> {
  const tools = new Map<string, { execute(args: unknown): Promise<unknown> }>();
  const listeners = new Map<string, (payload: unknown, next: () => unknown) => Promise<unknown>>();
  const cleanups: unknown[] = [];
  const plugin = createRacoonsPlugin({ journal: (record) => { lines.push(record); },
    storage: { root: storageRoot }, config: { barBytes: 8 } });
  await plugin.apply({
    logger: { warn: () => {} },
    tools: { register(tool: { name: string; execute(args: unknown): Promise<unknown> }) {
      tools.set(tool.name, tool);
      return () => { tools.delete(tool.name); };
    } },
    on: (event: string, listener: (payload: unknown, next: () => unknown) => Promise<unknown>) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    effect: (register: () => (() => unknown) | void) => {
      const outcome = register();
      if (typeof outcome === 'function') cleanups.push(outcome);
    },
  } as unknown as DshMountContext, {});
  const preStep = listeners.get('agent/pre-step');
  assert.ok(preStep !== undefined, 'the plugin registers a pre-step');
  return {
    tools,
    boundary: async (session, turn) => {
      await preStep({ agent: { session }, messages: [], turn, step: 1, signal: {} },
        async () => ({ kind: 'enter', messages: [] }));
    },
    cleanup: async () => {
      for (const cleanup of cleanups.reverse()) {
        if (typeof cleanup === 'function') await (cleanup as () => unknown)();
      }
    },
  };
}

test('ADR-0084: the recall tool is in the list with no stored copy, and no notice offers it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-recall-gate-'));
  const lines: JournalLine[] = [];
  const rig = await mountWithTools(join(dir, 'storage'), lines);
  try {
    assert.deepEqual([...rig.tools.keys()], ['forget', 'necromancy'],
      'a fresh mount offers the whole inventory');
    await rig.boundary(fakeSession('session-fresh'), 1);
    assert.equal(rig.tools.has('necromancy'), true,
      'a session with no stored copy still sees the recall tool');
    const recall = rig.tools.get('necromancy');
    assert.ok(recall !== undefined);
    const value = await recall.execute({ id: `recall:sha256:${'d'.repeat(64)}` }) as
      { text: string };
    assert.equal(value.text, RECALL_MISSING_LINE,
      'a call with nothing stored answers the one line and does not throw');
    const registration = lines.filter(line => line.kind === 'tool-registration');
    assert.equal(registration.length, 1, 'the inventory is offered once, at mount');
    assert.deepEqual(registration[0]?.['offered'], ['forget', 'necromancy'],
      'the notice names the whole inventory');
    assert.equal(registration[0]?.['withheld'], undefined,
      'no notice withholds or offers a recall');
  } finally {
    await rig.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ADR-0084: no boundary adds a tool, and no notice names a stored copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-recall-gate-'));
  const lines: JournalLine[] = [];
  const rig = await mountWithTools(join(dir, 'storage'), lines);
  try {
    const session = fakeSession('session-two-boundaries');
    await rig.boundary(session, 1);
    await rig.boundary(session, 2);
    assert.deepEqual([...rig.tools.keys()], ['forget', 'necromancy'],
      'the list is identical at every boundary');
    assert.equal(lines.filter(line => line.kind === 'tool-registration').length, 1,
      'no late registration line: the tool was never withheld');
    assert.equal(lines.some(line => line['reason'] === 'stored-copies'), false,
      'no notice names a stored copy as the reason to offer a recall');
  } finally {
    await rig.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

runSuite("test/recall-gate.test.ts");

