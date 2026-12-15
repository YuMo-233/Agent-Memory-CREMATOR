import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  ApplyRequest, ArchiveRecord, KeptLineSpan, LedgerSourceReader, ProcessingUnit, RenderedRecord,
  ValidatedRevert, Verdict,
} from '@cremator/core';
import {
  asIndexedSourceReader, canonicalManifestBytes, deriveVerdictRemoval, sha256Sync, splitLineOffsets,
} from '@cremator/core';
import type { DshTranscriptItem } from '../src/envelope.js';
import { createDshPort } from '../src/port.js';
import type {
  DshAppendableType, DshContentBlock, DshRevertSession, DshSurfaceIntent, DshSurfaceNode,
  DshSurfaceType,
} from '../src/revert.js';
import { planRevertAppend, revertPlanSha256 } from '../src/revert.js';
import { applicationRequest, bytes, clock, hash, record, toolResult } from './fixtures.js';













const encoder = new TextEncoder();
const BODY = 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n';
const RECEIPT_TEXT = '[not retained] big.ts · necromancy recall:sha256:aa';

function textBlock(value: string): DshContentBlock {
  return { type: 'text', text: value };
}

function surfaceNode(
  id: string, seq: number, type: DshSurfaceType, blocks: readonly DshContentBlock[],
  callId?: string, pair?: { readonly turn: number; readonly step: number },
): DshSurfaceNode {
  const data: Record<string, unknown> = type === 'user/message'
    ? { content: blocks, source: { kind: 'user' }, role: 'user', id, ...(pair ?? {}) }
    : { turn: 1, step: seq, message: {
        id, role: type === 'tool/result' ? 'tool' : type.replace('/message', ''),
        content: blocks,
        ...(callId === undefined ? {} : { toolCallId: callId, source: { kind: 'tool', callId } }),
      } };
  return { id, seq, type, blocks, ...(callId === undefined ? {} : { callId }), data };
}

function keeplinesFixture(): { surface: readonly DshSurfaceNode[]; items: readonly DshTranscriptItem[] } {
  return {
    surface: [surfaceNode('system-1', 0, 'system/message', [textBlock('system prompt')]),
      surfaceNode('user-1', 1, 'user/message', [textBlock('read big.ts')]),
      surfaceNode('assistant-1', 2, 'assistant/message', [textBlock('reading'),
        { type: 'tool-call', id: 'call-1' }]),
      surfaceNode('result-1', 3, 'tool/result', [textBlock(BODY)], 'call-1'),
      surfaceNode('user-2', 4, 'user/message', [textBlock('next question')])],
    items: [{ id: 'system-1', role: 'system', bytes: bytes('system prompt'), turnOrdinal: 1, stepOrdinal: 1 },
      { id: 'user-1', role: 'user', bytes: bytes('read big.ts'), turnOrdinal: 1, stepOrdinal: 1 },
      { id: 'assistant-1', role: 'assistant', bytes: bytes('reading'), turnOrdinal: 1, stepOrdinal: 1,
        toolCallIds: ['call-1'] },
      { id: 'result-1', role: 'tool', callId: 'call-1', toolName: 'read', bytes: bytes(BODY),
        turnOrdinal: 1, stepOrdinal: 1 },
      { id: 'user-2', role: 'user', bytes: bytes('next question'), turnOrdinal: 1, stepOrdinal: 1 }],
  };
}

class FakeSession implements DshRevertSession {
  readonly appends: { readonly type: DshAppendableType;
    readonly data: Readonly<Record<string, unknown>>;
    readonly intent: DshSurfaceIntent }[] = [];
  #nodes: readonly DshSurfaceNode[];

  constructor(nodes: readonly DshSurfaceNode[]) { this.#nodes = nodes; }

  surface(): readonly DshSurfaceNode[] { return this.#nodes; }
  nextSeq(): number { return this.#nodes.reduce((max, node) => Math.max(max, node.seq + 1), 0); }

  readonly priceRows: { readonly shadowedRange: { readonly start: number; readonly end: number };
    readonly shadowedSeqs: readonly number[]; readonly shadowedTokenCount: number }[] = [];

  shadowedTokenCount(seqs: readonly number[]): number { return seqs.length * 1000; }

  appendPriceRow(data: { readonly shadowedRange: { readonly start: number; readonly end: number };
    readonly shadowedSeqs: readonly number[]; readonly shadowedTokenCount: number },
  ): { readonly seq: number } {
    this.priceRows.push(structuredClone(data));
    return { seq: this.nextSeq() };
  }

  append(type: DshAppendableType, data: Readonly<Record<string, unknown>>,
    intent: DshSurfaceIntent): { readonly seq: number } {
    this.appends.push(structuredClone({ type, data, intent }));
    const startIdx = this.#nodes.findIndex(node => node.seq === intent.surfaceOp.startSeq);
    const endIdx = this.#nodes.findIndex(node => node.seq === intent.surfaceOp.endSeq);
    this.#nodes = [...this.#nodes.slice(0, startIdx),
      { id: 'replacement', seq: this.nextSeq(), type, blocks: [], data }, ...this.#nodes.slice(endIdx + 1)];
    return { seq: this.nextSeq() };
  }
}

function receipt(recordId: string, body: string): RenderedRecord {
  const body_ = encoder.encode(body);
  return { recordId, bytes: body_, sha256: hash(body_) };
}

function wholeResultUnit(body: string): ProcessingUnit {
  const encoded = encoder.encode(body);
  return { id: 'unit:sha256:one', nodeId: 'result-1',
    kind: 'tool-result',
    source: { nodeId: 'result-1', sha256: hash(encoded), byteLength: encoded.length },
    path: 'src/x.ts',
    span: { byteRange: { startByte: 0, endByteExclusive: encoded.length },
      lineRange: { startLine: 1, endLineInclusive: splitLineOffsets(encoded).length } },
    byteLength: encoded.length };
}

function verdictArchive(
  unit: ProcessingUnit, ranges: readonly KeptLineSpan[], body: Uint8Array,
): ArchiveRecord {
  const verdict: Verdict = { unitId: unit.id, action: 'keeplines', ranges,
    answeredInRound: 1 };
  const derived = deriveVerdictRemoval(unit, verdict, body);
  assert.ok(derived !== null, 'the fixture answer must derive a removal');
  const removedRanges = derived.byteRanges.map(range => ({ range: { ...range },
    sha256: hash(body.slice(range.startByte, range.endByteExclusive)) }));
  const source = { ...unit.source };
  const blobSha256 = hash(body);
  const manifest = { version: 1 as const, sessionId: 'session-1',
    parts: [{ source, blobSha256, removedRanges }] };
  const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
  const record = { id: `recall:sha256:${manifestSha256}`, manifestSha256, manifest,
    parts: [{ source, bytes: body, removedRanges }] };
  return { ruleId: 'verdict', removalId: unit.id, operationKind: 'verdict',
    episodeId: null, title: 'not retained src/x.ts', recall: record };
}

function keeplinesPlan(): ValidatedRevert {
  const plan = { unitIds: ['unit:sha256:one'], cutIndex: 3, survivors: ['user-2'],
    appends: [{ afterNodeId: 'assistant-1', noteId: 'racoons:receipt-1' }],
    perNode: [{ nodeId: 'result-1', noteId: 'racoons:receipt-1' }],
    cost: { cutIndex: 3, freedBytes: 5000, keptBytes: 13, receiptBytes: 1, netFreedBytes: 4986 },
    baseRevision: '0:0' };
  const unsealed = { ...plan, planSha256: '' } as ValidatedRevert;
  return { ...plan, planSha256: revertPlanSha256(unsealed) } as ValidatedRevert;
}

function keeplinesRequest(
  plan: ValidatedRevert, baseRevision: string, archives: readonly ArchiveRecord[],
): ApplyRequest {
  const body = encoder.encode(RECEIPT_TEXT);
  const application = {
    sessionId: 'session-1', eventId: 'verdict-event', baseRevision, phase: 'at-rest',
    mode: 'revert', applicationSha256: 'application-1', replacements: [],
    appendRecords: [receipt('racoons:receipt-1', RECEIPT_TEXT)],
    archives, sealedEpisodeIds: [], createdAtMs: 1234, revert: plan,
  } as unknown as ApplyRequest['application'];
  return { application, intent: { intentId: 'intent-1', sessionId: 'session-1',
    eventId: 'verdict-event', baseRevision, applicationSha256: 'application-1' } };
}

function appendedText(session: FakeSession): readonly string[] {
  assert.equal(session.appends.length, 1, 'exactly one host append');
  const append = session.appends[0];
  assert.ok(append !== undefined);
  const content = append.type === 'user/message'
    ? append.data['content']
    : (append.data['message'] as { content?: unknown } | undefined)?.content;
  assert.ok(Array.isArray(content));
  return (content as readonly DshContentBlock[]).map(block => block.text ?? '');
}




test('a moved transcript revision refuses the entire request', async () => {
  const port = createDshPort({ sessionId: 'session-1', clock, transcript: [toolResult()] });
  const request = applicationRequest((await port.snapshot()).revision, { appendRecords: [record()] });
  port.setTranscript([...port.transcript(), { id: 'next', role: 'user', bytes: bytes('next'),
    turnOrdinal: 1, stepOrdinal: 2 }]);
  const before = port.transcript();
  assert.deepEqual(await port.apply(request), { status: 'not-applied', reason: 'stale-revision' });
  assert.deepEqual(port.transcript(), before);
  assert.deepEqual(await port.lookupReceipt(request.intent.intentId), { status: 'unknown' });
});

test('an intent this process never saw answers unknown, never not-applied', async () => {
  const port = createDshPort({ sessionId: 'session-1', clock });
  assert.deepEqual(await port.lookupReceipt('intent-never-seen'), { status: 'unknown' });
});

test('both injected failures leave the complete transcript byte-identical', async () => {
  for (const failApply of ['not-applied', 'unknown'] as const) {
    const port = createDshPort({ sessionId: 'session-1', clock, failApply, transcript: [toolResult()] });
    const before = await port.snapshot();
    const original = port.transcript();
    const request = applicationRequest(before.revision, { appendRecords: [record()] });
    assert.deepEqual(await port.apply(request), failApply === 'unknown' ? { status: 'unknown' }
      : { status: 'not-applied', reason: 'host-error' });
    assert.deepEqual(await port.snapshot(), before);
    assert.deepEqual(port.transcript(), original);
    assert.deepEqual(await port.lookupReceipt('intent-1'), { status: 'unknown' });
  }
});

test('a keeplines verdict through applyRevert keeps its lines byte-for-byte', async () => {
  const fixture = keeplinesFixture();
  const unit = wholeResultUnit(BODY);
  const archive = verdictArchive(unit, [{ from: 1, to: 2 }], encoder.encode(BODY));
  const session = new FakeSession(fixture.surface);
  const port = createDshPort({ sessionId: 'session-1', clock, transcript: fixture.items,
    revert: session });
  const before = await port.snapshot();
  const result = await port.apply(keeplinesRequest(keeplinesPlan(), before.revision, [archive]));
  assert.equal(result.status, 'applied');
  if (result.status !== 'applied') return;

  const rebuilt = appendedText(session);
  assert.deepEqual(rebuilt, ['alpha\nbeta\n', RECEIPT_TEXT],
    'kept lines first, then the receipt that marks the removal');
  const source = encoder.encode(BODY);
  assert.deepEqual(encoder.encode(rebuilt[0] ?? ''), source.slice(0, encoder.encode('alpha\nbeta\n').length),
    'kept bytes are byte-identical to the source, not re-rendered text');

  assert.deepEqual(port.transcript().map(item => item.id),
    ['system-1', 'user-1', 'assistant-1', 'racoons:receipt-1', 'user-2']);
  assert.deepEqual(await port.lookupReceipt('intent-1'),
    { status: 'applied', receipt: result.receipt });
});


function writeSourceFile(root: string): void {
  writeFileSync(join(root, 'big.ts'), BODY);
}

function sourceTargetItems(items: readonly DshTranscriptItem[]): readonly DshTranscriptItem[] {
  return items.map(item => item.id !== 'result-1' ? item
    : { ...item, target: { key: 'big.ts', label: 'big.ts' } });
}

async function sourceLaneAnswer(reader: LedgerSourceReader, archive: ArchiveRecord,
  expectedPath: string): Promise<Uint8Array> {
  const indexed = asIndexedSourceReader(reader);
  assert.ok(indexed !== null, 'the source lane carries a lookup');
  const located = indexed.locate(archive.recall.id);
  assert.ok(located !== null, 'the applied archive is indexed');
  assert.deepEqual(located.paths, [expectedPath], 'the part keeps the file it came from');
  const part = located.manifest.parts[0];
  assert.ok(part !== undefined);
  return reader.read({ path: expectedPath, source: part.source,
    ranges: part.removedRanges.map(range => range.range) });
}

test('the plain append lane indexes its archive so the source lane answers a recall (ISSUE-948)',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-port-source-'));
    try {
      writeSourceFile(root);
      const archive = verdictArchive(wholeResultUnit(BODY), [{ from: 1, to: 2 }],
        encoder.encode(BODY));
      const port = createDshPort({ sessionId: 'session-1', clock,
        transcript: sourceTargetItems(keeplinesFixture().items), workspaceRoot: root });
      assert.equal(port.recallReader(), null, 'a mount that applied no archive supplies no source');
      const before = await port.snapshot();
      const applied = await port.apply(applicationRequest(before.revision,
        { archives: [archive] }));
      assert.equal(applied.status, 'applied', JSON.stringify(applied));
      const reader = port.recallReader();
      assert.ok(reader !== null, 'the append lane recorded the archive for the source lane');
      assert.deepEqual(await sourceLaneAnswer(reader, archive, join(root, 'big.ts')),
        encoder.encode(BODY), 'the file lane answers the bytes the stored copy would have');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('ordinal and cache changes also invalidate a prepared revision', async () => {
  const port = createDshPort({ sessionId: 'session-1', clock });
  const request = applicationRequest((await port.snapshot()).revision);
  port.updateState({ currentTurnOrdinal: 1 });
  assert.deepEqual(await port.apply(request), { status: 'not-applied', reason: 'stale-revision' });
  const next = applicationRequest((await port.snapshot()).revision);
  port.setColdBoundary({ kind: 'resume', observedAtMs: 1234 });
  assert.deepEqual(await port.apply(next), { status: 'not-applied', reason: 'stale-revision' });
});

test('repeating an intent, including concurrent calls, returns one immutable receipt', async () => {
  const port = createDshPort({ sessionId: 'session-1', clock });
  const request = applicationRequest((await port.snapshot()).revision, { appendRecords: [record()] });
  const [first, second] = await Promise.all([port.apply(request), port.apply(request)]);
  assert.equal(first.status, 'applied');
  assert.equal(second.status, 'applied');
  if (first.status !== 'applied' || second.status !== 'applied') throw new Error('Apply refused');
  assert.equal(first.receipt, second.receipt);
  assert.equal(Object.isFrozen(first.receipt), true);
  assert.equal(port.transcript().length, 1);
  assert.deepEqual(await port.lookupReceipt('intent-1'), first);
  const snapshot = await port.snapshot();
  assert.equal(snapshot.revision, first.receipt.resultRevision);
  assert.deepEqual(await port.apply(request), first);
  assert.deepEqual(await port.snapshot(), snapshot);
  assert.deepEqual(await port.apply({ ...request,
    intent: { ...request.intent, applicationSha256: 'conflicting' } }),
  { status: 'not-applied', reason: 'host-error' });
});

test('M1 mode matrix publishes an append and refuses every history mode', async () => {
  const original = toolResult();
  const publications: unknown[] = [];
  const port = createDshPort({ sessionId: 'session-1', clock, transcript: [original],
    publish: (request, candidate) => publications.push(structuredClone({ mode: request.application.mode, candidate })) });
  const append = applicationRequest((await port.snapshot()).revision,
    { appendRecords: [record()] }, 'intent-2');
  assert.equal((await port.apply(append)).status, 'applied');
  assert.equal(port.transcript().length, 2);
  assert.deepEqual(port.transcript()[0], original);
  assert.equal(publications.length, 1);
  const before = await port.snapshot();
  for (const mode of ['rewrite', 'rehydrate'] as const) {
    assert.deepEqual(await port.apply(applicationRequest(before.revision, { mode }, `intent-${mode}`)),
      { status: 'not-applied', reason: 'unsupported' });
    assert.deepEqual(await port.snapshot(), before);
    assert.equal(publications.length, 1);
  }
});

test('unknown host publication is never replayed or reported as not-applied', async () => {
  let publications = 0;
  const port = createDshPort({ sessionId: 'session-1', clock, publish: () => {
    publications += 1;
    throw new Error('host outcome unknown');
  } });
  const request = applicationRequest((await port.snapshot()).revision, { appendRecords: [record()] });
  assert.deepEqual(await port.apply(request), { status: 'unknown' });
  assert.deepEqual(await port.apply(request), { status: 'unknown' });
  assert.deepEqual(await port.lookupReceipt(request.intent.intentId), { status: 'unknown' });
  assert.equal(publications, 1);
});

test('perturbation: the same keeplines verdict without its archives keeps no lines', async () => {
  const fixture = keeplinesFixture();
  const session = new FakeSession(fixture.surface);
  const port = createDshPort({ sessionId: 'session-1', clock, transcript: fixture.items,
    revert: session });
  const before = await port.snapshot();
  const result = await port.apply(keeplinesRequest(keeplinesPlan(), before.revision, []));
  assert.equal(result.status, 'applied');
  const rebuilt = appendedText(session);
  assert.deepEqual(rebuilt, [RECEIPT_TEXT]);
  assert.throws(() => assert.deepEqual(rebuilt, ['alpha\nbeta\n', RECEIPT_TEXT]),
    'a port that drops the kept set must fail the byte-preservation assertion');
});

runSuite("test/port.test.ts");

