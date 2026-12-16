import assert from 'node:assert/strict';
import { runSuite, test } from '../../../test/support/cases.mjs';
import { RacoonsEngine } from '../src/engine/engine.js';
import { SealRule } from '../src/rules/seal.js';
import type { Rule } from '../src/rules/types.js';
import type { ToolResultNode } from '../src/types/transcript.js';
import { fixture } from './engine-fixtures.js';

const REPLAY_ROWS: readonly (readonly [string, () => Promise<void>])[] = [
  ['append seal leaves warm prefix bytes unchanged and remains sealed after reopen', async () => {
    const name = 'append seal leaves warm prefix bytes unchanged and remains sealed after reopen';
    const f = await fixture();
    const message = f.port.live.nodes[0];
    if (message?.kind !== 'message') throw new Error('Fixture message missing');
    const miss: ToolResultNode = { ...f.first, id: 'result-miss', callId: 'call-miss',
      turnOrdinal: 1, stepOrdinal: 3, evidence: { ...f.first.evidence,
        target: { key: 'missing', label: 'missing' },
        source: { nodeId: 'result-miss', sha256: f.first.sha256, byteLength: f.first.byteLength },
        paths: [{ pathKey: '/a.ts', displayPath: '/a.ts', title: 'A', lineCount: 129,
          byteLength: f.first.byteLength, outcome: 'miss' }] } };
    f.port.live = { ...f.port.live,
      nodes: [{ ...message, toolCallIds: [...message.toolCallIds, 'call-miss'] },
        ...f.port.live.nodes.slice(1), miss],
      currentTurnOrdinal: 2, completedThroughTurnOrdinal: 1,
      cache: { kind: 'warm', watermarkNodeIndex: 2 } };
    const before = structuredClone(f.port.live.nodes);
    const options = { ...f.options, rules: [new SealRule()] };
    const engine = await RacoonsEngine.open(options);
    assert.equal((await engine.process({ kind: 'at-rest', eventId: 'seal-1', reason: 'turn-end' })).status, 'applied',
      `row: ${name} — the seal applies`);
    assert.deepEqual(f.port.live.nodes.slice(0, 2), before.slice(0, 2),
      `row: ${name} — an append seal never rewrites the warm prefix`);
    const application = f.port.requests[0]?.application;
    assert.equal(application?.mode, 'append', `row: ${name} — the host is asked to append, not revert`);
    assert.deepEqual(application?.replacements, [], `row: ${name} — an append ships no replacement`);
    assert.deepEqual(application?.archives, [], `row: ${name} — an append seal archives nothing`);
    const reopened = await RacoonsEngine.open(options);
    assert.equal((await reopened.process({ kind: 'at-rest', eventId: 'seal-2', reason: 'step' })).status, 'unchanged',
      `row: ${name} — a reopened engine sees the episode already sealed`);
    assert.equal(f.port.requests.length, 1, `row: ${name} — the reopen sends no second application`);
  }],
  ['prepared-only seal never becomes committed seal state', async () => {
    const name = 'prepared-only seal never becomes committed seal state';
    const f = await fixture();
    let observed: readonly string[] | undefined;
    const planned: Rule = { id: 'inspect-seals', plan: context => {
      observed = context.sealedEpisodeIds;
      return null;
    } };
    const engine = await RacoonsEngine.open({ ...f.options, rules: [planned] });
    await f.ledger.append({ kind: 'prepared', eventKey: 'orphan', atMs: 1,
      sessionId: f.options.sessionId, intentId: 'orphan', applicationSha256: 'f'.repeat(64) });
    assert.equal((await engine.process(f.present)).status, 'recovery-pending',
      `row: ${name} — an orphan prepare blocks the pass for recovery`);
    assert.equal(f.port.requests.length, 0, `row: ${name} — a blocked pass sends no application`);
    assert.equal(f.ledger.entries.filter(({ event }) => event.kind === 'abandoned').length, 0,
      `row: ${name} — an unknown outcome is never auto-abandoned`);
    assert.equal(observed, undefined,
      `row: ${name} — no plan ran, so the sealed set was never read into a rule`);
  }],
];

test('replay — one row per reopening rule', async () => {
  for (const [name, run] of REPLAY_ROWS) {
    try { await run(); } catch (error) {
      if (error instanceof Error && error.message.startsWith(`row: ${name}`)) throw error;
      throw new Error(`row: ${name} — ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
});

runSuite("packages/core/test/replay.test.ts");

