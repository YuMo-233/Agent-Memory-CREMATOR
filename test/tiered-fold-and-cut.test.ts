import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, describe, it } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION } from '@cremator/core';
import { planTieredCut } from '../src/tiered-cut.js';
import type { TieredCutSession } from '../src/tiered-cut.js';
import { actionLineFor, foldItemsOf, foldTextOf } from '../src/t2-fold.js';
import type { TieredFoldSession } from '../src/t2-fold.js';
import type { DshMountSession } from '../src/plugin.js';
import { quoteT2Fold } from '../src/tiered-compaction.js';
import { keptUnitsOfPass, readKeptUnits, writePruneRound } from '../src/prune-round-store.js';
import type { RecordOnlyPruneOutcome } from '../src/prune-record.js';

type FakeEvent = {
  readonly seq: number;
  readonly type: string;
  readonly data?: Record<string, unknown>;
  readonly surfaceOp?: unknown;
};

function makeSession(
  eventsBySeq: ReadonlyMap<number, FakeEvent>,
  surfaceNodes: readonly number[],
  length?: number,
  id = 'test-session',
): TieredFoldSession {
  const maxSeq = [...eventsBySeq.keys()].reduce((a, b) => Math.max(a, b), -1);
  return {
    id,
    surface: { nodes: surfaceNodes },
    length: length ?? maxSeq + 1,
    eventAt: (seq: number) => eventsBySeq.get(seq),
  };
}

function sysEv(seq: number, text = 'system prompt'): FakeEvent {
  return {
    seq,
    type: 'system/message',
    data: { message: { id: `sys-${seq}`, role: 'system', content: [{ type: 'text', text }] } },
  };
}

function devEv(seq: number, text = 'developer reminder'): FakeEvent {
  return {
    seq,
    type: 'developer/message',
    data: { message: { id: `dev-${seq}`, role: 'developer', content: [{ type: 'text', text }] } },
  };
}

function userEv(seq: number, text: string, kind = 'user'): FakeEvent {
  return {
    seq,
    type: 'user/message',
    data: {
      id: `usr-${seq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind },
    },
  };
}

function assistantEv(
  seq: number,
  content: readonly Record<string, unknown>[],
): FakeEvent {
  return {
    seq,
    type: 'assistant/message',
    data: {
      turn: 1,
      step: seq,
      message: {
        id: `asst-${seq}`,
        role: 'assistant',
        content,
      },
    },
  };
}

function toolCallEv(
  seq: number,
  callId: string,
  name: string,
  args: string,
): FakeEvent {
  return {
    seq,
    type: 'tool/call',
    data: { turn: 1, step: seq, callId, name, arguments: args },
  };
}

function toolResultEv(
  seq: number,
  callId: string,
  text: string,
  useSourceCallId = false,
): FakeEvent {
  return {
    seq,
    type: 'tool/result',
    data: {
      turn: 1,
      step: seq,
      message: {
        id: `res-${seq}`,
        role: 'tool',
        ...(useSourceCallId ? { source: { kind: 'tool', callId } } : { toolCallId: callId }),
        content: [{ type: 'text', text }],
      },
    },
  };
}

describe('planTieredCut', () => {

  it('walks surface order rather than log seq order (later copy seq placed earlier on surface)', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'first task')],
      [2, assistantEv(2, [{ type: 'reasoning', text: 't1 thinking' }, { type: 'text', text: 'done 1' }])],
      [3, userEv(3, 'second task')],
      [4, assistantEv(4, [{ type: 'reasoning', text: 't2 thinking' }, { type: 'text', text: 'done 2' }])],
      [5, userEv(5, 'third task')],
      [6, assistantEv(6, [{ type: 'reasoning', text: 't3 thinking' }, { type: 'text', text: 'done 3' }])],
      [20, assistantEv(20, [{ type: 'reasoning', text: 't1 copy' }, { type: 'text', text: 'done 1' }])],
    ]);
    const session = makeSession(events, [0, 1, 20, 3, 4, 5, 6]);
    const plan = planTieredCut(session, 1);

    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.cutBasis, 'reasoning-turns');
    assert.equal(plan.startIdx, 1);
    assert.equal(plan.cutIdx, 6);
    assert.equal(plan.startSeq, 1);
    assert.equal(plan.endSeq, 5);
    assert.deepEqual(plan.shadowedSeqs, [1, 20, 3, 4, 5]);
    assert.deepEqual(plan.prefixSeqs, [0, 1, 20, 3, 4, 5]);
    assert.equal(plan.priorSummaryCount, 0);
  });

  it('counts ADR-0085 stripped reasoning turns via copyOriginBySeq', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'u1')],
      [2, assistantEv(2, [{ type: 'reasoning', text: 'orig r1' }, { type: 'text', text: 'a1' }])],
      [3, userEv(3, 'u2')],
      [4, assistantEv(4, [{ type: 'reasoning', text: 'orig r2' }, { type: 'text', text: 'a2' }])],
      [10, assistantEv(10, [{ type: 'text', text: 'a2' }])],
      [11, userEv(11, 'u3')],
      [12, assistantEv(12, [{ type: 'reasoning', text: 'orig r3' }, { type: 'text', text: 'a3' }])],
      [14, assistantEv(14, [{ type: 'text', text: 'a3' }])],
      [15, assistantEv(15, [{ type: 'text', text: 'a3' }])],
    ]);
    const copyOriginBySeq = new Map<number, number>([
      [10, 4],
      [15, 14],
      [14, 12],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 10, 11, 15]);
    const plan = planTieredCut(session, 2, copyOriginBySeq);

    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.cutBasis, 'reasoning-turns');
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3]);
    assert.equal(plan.startSeq, 1);
    assert.equal(plan.endSeq, 3);
  });

  it('falls back to assistant-turns when no assistant message has reasoning', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'u1')],
      [2, assistantEv(2, [{ type: 'text', text: 'a1' }])],
      [3, userEv(3, 'u2')],
      [4, assistantEv(4, [{ type: 'text', text: 'a2' }])],
      [5, userEv(5, 'u3')],
      [6, assistantEv(6, [{ type: 'text', text: 'a3' }])],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 4, 5, 6]);
    const plan = planTieredCut(session, 1);

    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.cutBasis, 'assistant-turns');
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3, 4, 5]);
    assert.equal(plan.keptTurns, 1);
  });

  it('preserves leading system message and prior cremator-summary nodes', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'summary checkpoint 1', 'cremator-summary')],
      [2, userEv(2, 'summary checkpoint 2', 'cremator-summary')],
      [3, userEv(3, 'fresh user turn')],
      [4, assistantEv(4, [{ type: 'reasoning', text: 'r1' }, { type: 'text', text: 'a1' }])],
      [5, userEv(5, 'next user turn')],
      [6, assistantEv(6, [{ type: 'reasoning', text: 'r2' }, { type: 'text', text: 'a2' }])],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 4, 5, 6]);
    const plan = planTieredCut(session, 1);

    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.startIdx, 3);
    assert.equal(plan.priorSummaryCount, 2);
    assert.deepEqual(plan.shadowedSeqs, [3, 4, 5]);
    assert.deepEqual(plan.prefixSeqs, [0, 1, 2, 3, 4, 5]);
  });

  it('walks back past trailing developer/message control nodes before cut', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'u1')],
      [2, assistantEv(2, [{ type: 'reasoning', text: 'r1' }, { type: 'text', text: 'a1' }])],
      [3, devEv(3, 'dev control note')],
      [4, assistantEv(4, [{ type: 'reasoning', text: 'r2' }, { type: 'text', text: 'a2' }])],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 4]);
    const plan = planTieredCut(session, 1);

    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.shadowedSeqs, [1, 2]);
    assert.equal(plan.endSeq, 2);
  });

  it('enforces tool-call/result pairing balance across the cut boundary', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'u1')],
      [2, assistantEv(2, [
        { type: 'reasoning', text: 'r1' },
        { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.ts"}' },
      ])],
      [3, toolResultEv(3, 'c1', 'file a')],
      [4, assistantEv(4, [
        { type: 'reasoning', text: 'r2' },
        { type: 'tool-call', id: 'c2', name: 'read', arguments: '{"file_path":"b.ts"}' },
      ])],
      [5, assistantEv(5, [{ type: 'reasoning', text: 'r3' }, { type: 'text', text: 'follow-up' }])],
      [6, toolResultEv(6, 'c2', 'file b')],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 4, 5, 6]);
    const plan = planTieredCut(session, 1);

    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3]);
    assert.equal(plan.endSeq, 3);
  });

  it('returns not-enough-turns when fewer than keepReasoningTurns exist', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'u1')],
      [2, assistantEv(2, [{ type: 'reasoning', text: 'only one' }])],
    ]);
    const session = makeSession(events, [0, 1, 2]);
    const plan = planTieredCut(session, 2);

    assert.deepEqual(plan, { ok: false, reason: 'not-enough-turns' });
  });
});

describe('actionLineFor', () => {
  it('formats all known tools and falls back cleanly for unknown or missing args', () => {
    assert.equal(actionLineFor('read', { file_path: 'src/a.ts' }), 'read file: src/a.ts');
    assert.equal(actionLineFor('read', {}), 'called tool: read');
    assert.equal(actionLineFor('read', null), 'called tool: read');

    assert.equal(actionLineFor('edit', { file_path: 'src/b.ts' }), 'edited file: src/b.ts');
    assert.equal(actionLineFor('write', { file_path: 'src/c.ts' }), 'wrote file: src/c.ts');

    assert.equal(
      actionLineFor('str_replace_editor', { command: 'view', path: 'src/d.ts' }),
      'read file: src/d.ts',
    );
    assert.equal(
      actionLineFor('str_replace_editor', { command: 'create', path: 'src/e.ts' }),
      'wrote file: src/e.ts',
    );
    assert.equal(
      actionLineFor('str_replace_editor', { command: 'str_replace', path: 'src/f.ts' }),
      'edited file: src/f.ts',
    );
    assert.equal(
      actionLineFor('str_replace_editor', { command: 'insert', path: 'src/g.ts' }),
      'edited file: src/g.ts',
    );
    assert.equal(
      actionLineFor('str_replace_editor', { command: 'undo_edit', path: 'src/g.ts' }),
      'called tool: str_replace_editor',
    );

    assert.equal(
      actionLineFor('apply_patch', { input: '*** Begin Patch\n*** Update File: src/h.ts\n@@\n-a\n+b' }),
      'applypatch: src/h.ts',
    );
    assert.equal(
      actionLineFor('apply_patch', { input: '--- a/src/i.ts\n+++ b/src/i.ts\n@@ -1 +1 @@' }),
      'applypatch: src/i.ts',
    );
    assert.equal(actionLineFor('apply_patch', { input: 'malformed patch' }), 'applypatch: (patch)');
    assert.equal(actionLineFor('apply_patch', null), 'called tool: apply_patch');

    assert.equal(actionLineFor('grep', { path: 'src', pattern: 'foo' }), 'grepped path: src (foo)');
    assert.equal(actionLineFor('grep', {}), 'grepped path: (workspace)');

    assert.equal(
      actionLineFor('web_fetch', { url: 'https://example.com/docs' }),
      'webfetched: https://example.com/docs',
    );

    assert.equal(
      actionLineFor('pwsh', { description: 'Run unit tests', command: 'npm test' }),
      'ran pwsh: Run unit tests',
    );
    const longCmd = 'Get-ChildItem -Recurse ' + 'x'.repeat(100);
    assert.equal(actionLineFor('pwsh', { command: longCmd }), `ran pwsh: ${longCmd}`);

    assert.equal(actionLineFor('mcp_custom_tool', { foo: 'bar' }), 'called tool: mcp_custom_tool');
    assert.equal(actionLineFor('skill', { name: 'tdd' }), 'called tool: skill');
  });

  it('collapses newlines and tabs to single spaces', () => {
    assert.equal(
      actionLineFor('pwsh', { description: 'run\tbuild\nand\ntest' }),
      'ran pwsh: run build and test',
    );
  });
});

describe('foldItemsOf and foldTextOf', () => {
  it('carries a host compaction checkpoint fold forward as folded text', () => {
    const event: FakeEvent = {
      seq: 1,
      type: 'user/message',
      data: {
        id: 'usr-1',
        role: 'user',
        content: [{ type: 'text', text: '[cremator-folded v1] kept history' }],
        source: { kind: 'compact-checkpoint', compactionId: 'c1',
          plugin: 'cremator', form: 'fold' },
      },
    };
    const session = makeSession(new Map([[1, event]]), [1]);
    assert.deepEqual(foldItemsOf(session, [1]),
      [{ kind: 'folded', text: '[cremator-folded v1] kept history' }]);
  });

  it('interleaves reasoning, user, unpruned skill, prior folded, and actions chronologically while omitting receipts and runtime-context', () => {
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, '[cremator-folded v1] Prior folded block', 'cremator-folded')],
      [2, userEv(2, 'Please inspect and fix the parser', 'user')],
      [3, userEv(3, '[not retained] old receipt', 'cremator-receipt')],
      [4, userEv(4, 'runtime env info', 'runtime-context')],
      [5, devEv(5, 'dev note skipped')],
      [6, assistantEv(6, [
        { type: 'reasoning', text: 'First load the tdd skill and read parser.ts' },
        { type: 'tool-call', id: 'c_skill_ok', name: 'skill', arguments: JSON.stringify({ name: 'tdd' }) },
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/parser.ts' }) },
      ])],
      [7, toolResultEv(7, 'c_skill_ok', '# TDD Skill\nWrite failing tests first.')],
      [8, toolResultEv(8, 'c_read', 'export function parse() {}')],
      [9, assistantEv(9, [
        { type: 'reasoning', text: 'Apply edits across tools' },
        { type: 'tool-call', id: 'c_edit', name: 'edit', arguments: JSON.stringify({ file_path: 'src/parser.ts' }) },
        { type: 'tool-call', id: 'c_write', name: 'write', arguments: JSON.stringify({ file_path: 'test/parser.test.ts' }) },
        {
          type: 'tool-call',
          id: 'c_patch',
          name: 'apply_patch',
          arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: src/helper.ts\n+export const x = 1;' }),
        },
        { type: 'tool-call', id: 'c_grep', name: 'grep', arguments: JSON.stringify({ path: 'src', pattern: 'parse' }) },
        { type: 'tool-call', id: 'c_fetch', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://spec.example' }) },
        { type: 'tool-call', id: 'c_pwsh', name: 'pwsh', arguments: JSON.stringify({ description: 'run parser tests' }) },
        { type: 'tool-call', id: 'c_unknown', name: 'my_plugin_tool', arguments: JSON.stringify({ a: 1 }) },
        { type: 'tool-call', id: 'c_skill_pruned', name: 'skill', arguments: JSON.stringify({ name: 'old-skill' }) },
      ])],
      [10, toolResultEv(10, 'c_edit', 'ok')],
      [11, toolResultEv(11, 'c_write', 'ok')],
      [12, toolResultEv(12, 'c_patch', 'ok')],
      [13, toolResultEv(13, 'c_grep', 'matches')],
      [14, toolResultEv(14, 'c_fetch', 'html')],
      [15, toolResultEv(15, 'c_pwsh', 'pass')],
      [16, toolResultEv(16, 'c_unknown', 'done')],
      [17, toolResultEv(
        17,
        'c_skill_pruned',
        '[not retained] skill old-skill — about: loaded skill · necromancy recall:sha256:' + 'a'.repeat(64),
        true,
      )],
    ]);

    const shadowed = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
    const session = makeSession(events, [0, ...shadowed]);
    const items = foldItemsOf(session, shadowed);

    assert.deepEqual(items, [
      { kind: 'folded', text: '[cremator-folded v1] Prior folded block' },
      { kind: 'user', text: 'Please inspect and fix the parser' },
      { kind: 'reasoning', text: 'First load the tdd skill and read parser.ts' },
      { kind: 'skill', name: 'tdd', text: '# TDD Skill\nWrite failing tests first.' },
      { kind: 'action', line: 'read file: src/parser.ts' },
      { kind: 'reasoning', text: 'Apply edits across tools' },
      { kind: 'action', line: 'edited file: src/parser.ts' },
      { kind: 'action', line: 'wrote file: test/parser.test.ts' },
      { kind: 'action', line: 'applypatch: src/helper.ts' },
      { kind: 'action', line: 'grepped path: src (parse)' },
      { kind: 'action', line: 'webfetched: https://spec.example' },
      { kind: 'action', line: 'ran pwsh: run parser tests' },
      { kind: 'action', line: 'called tool: my_plugin_tool' },
      { kind: 'action', line: 'called tool: skill' },
    ]);

    const { text, counts } = foldTextOf(session, shadowed);
    assert.deepEqual(counts, {
      reasoning: 2,
      assistant: 0,
      user: 1,
      skill: 1,
      folded: 1,
      checkpoint: 0,
      kept: 0,
      action: 9,
    });
    assert.ok(text.startsWith('[cremator-folded v1]'));
    assert.ok(text.includes('[skill tdd]\n# TDD Skill\nWrite failing tests first.'));
    assert.ok(text.includes('[user]\nPlease inspect and fix the parser'));
    assert.ok(text.includes('edited file: src/parser.ts'));
    assert.ok(text.includes('called tool: skill'));
    assert.ok(!text.includes('old receipt'));
    assert.ok(!text.includes('runtime env info'));
    assert.ok(!text.includes('dev note skipped'));
  });

  it('recovers ADR-0085 marker-removed arguments via copyOriginBySeq and via tool/call log events', () => {
    const marker = JSON.stringify({ cremator: 'removed', v: 1, recall: 'recall:sha256:' + 'b'.repeat(64) });
    const events = new Map<number, FakeEvent>([
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_origin', name: 'edit', arguments: JSON.stringify({ file_path: 'src/from-origin.ts' }) },
      ])],
      [4, toolCallEv(4, 'c_log', 'write', JSON.stringify({ file_path: 'src/from-log.ts' }))],
      [11, toolCallEv(11, 'c_log', 'write', marker)],
      [10, assistantEv(10, [
        { type: 'tool-call', id: 'c_origin', name: 'edit', arguments: marker },
      ])],
      [12, assistantEv(12, [
        { type: 'tool-call', id: 'c_log', name: 'write', arguments: marker },
        { type: 'tool-call', id: 'c_lost', name: 'read', arguments: marker },
      ])],
    ]);

    const copyOriginBySeq = new Map<number, number>([[10, 2]]);
    const session = makeSession(events, [10, 12], 13);
    const items = foldItemsOf(session, [10, 12], copyOriginBySeq);

    assert.deepEqual(items, [
      { kind: 'action', line: 'edited file: src/from-origin.ts' },
      { kind: 'action', line: 'wrote file: src/from-log.ts' },
      { kind: 'action', line: 'called tool: read' },
    ]);
  });

  it('carries a T1-kept file result verbatim under its label', () => {
    const content = 'export function parse() {}\nexport const x = 1;';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'read the parser')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/parser.ts' }) },
      ])],
      [3, toolResultEv(3, 'c_read', content)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:result:c_read']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'read the parser' },
      { kind: 'kept', label: 'read file: src/parser.ts', text: content },
    ]);
    const { text } = foldTextOf(session, [1, 2, 3], undefined, kept);
    assert.ok(text.includes(`[kept read file: src/parser.ts]\n${content}`));
    assert.ok(!text.includes('\nread file: src/parser.ts'));
  });

  it('carries a T1-kept argument block verbatim under its call label', () => {
    const raw = JSON.stringify({ file_path: 'src/b.ts', old_string: 'a', new_string: 'b' });
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'edit the file')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_edit', name: 'edit', arguments: raw },
      ])],
      [3, toolResultEv(3, 'c_edit', 'ok')],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:arguments:c_edit']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'edit the file' },
      {
        kind: 'kept',
        label: 'arguments of edited file: src/b.ts',
        text: raw,
      },
    ]);
    const { text } = foldTextOf(session, [1, 2, 3], undefined, kept);
    assert.ok(text.includes(`[kept arguments of edited file: src/b.ts]\n${raw}`));
  });

  it('keeps indentation and CRLF endings in a live skill and a T1-kept result', () => {
    const skillBody = '    first skill line\r\n    second skill line\r\n';
    const keptBody = '    first kept line\r\n    second kept line\r\n';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'load the skill and read the file')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_skill', name: 'skill', arguments: JSON.stringify({ name: 'tdd' }) },
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/kept.ts' }) },
      ])],
      [3, toolResultEv(3, 'c_skill', skillBody)],
      [4, toolResultEv(4, 'c_read', keptBody)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 4]);
    const kept = new Set(['dsh:test-session:result:c_read']);

    const { text } = foldTextOf(session, [1, 2, 3, 4], undefined, kept);
    assert.ok(text.includes(`[skill tdd]\n${skillBody}`),
      'the live skill keeps its own indentation and line endings');
    assert.ok(text.includes(`[kept read file: src/kept.ts]\n${keptBody}`),
      'the kept result keeps its own indentation and ending newline');
  });

  it('does not carry a receipted result even when a keep names it', () => {
    const receipt = '[not retained] src/a.ts lines 1–2 · necromancy recall:sha256:'
      + 'd'.repeat(64);
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'read the file')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/a.ts' }) },
      ])],
      [3, toolResultEv(3, 'c_read', receipt)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:result:c_read']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'read the file' },
      { kind: 'action', line: 'read file: src/a.ts' },
    ]);
    const { text } = foldTextOf(session, [1, 2, 3], undefined, kept);
    assert.ok(!text.includes('[kept'));
    assert.ok(!text.includes('not retained'));
  });

  it('does not carry a pruned skill through its kept arguments (ISSUE-995)', () => {
    const raw = JSON.stringify({ name: 'tdd' });
    const receipt = '[not retained] skill tdd · necromancy recall:sha256:' + 'f'.repeat(64);
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'load the skill')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_skill', name: 'skill', arguments: raw },
      ])],
      [3, toolResultEv(3, 'c_skill', receipt)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:arguments:c_skill']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'load the skill' },
      { kind: 'action', line: 'called tool: skill' },
    ]);
    const { text } = foldTextOf(session, [1, 2, 3], undefined, kept);
    assert.ok(!text.includes('[kept'));
    assert.ok(!text.includes('tdd'));
    assert.ok(!text.includes('not retained'));
  });

  it('carries a kept result whose body only opens with the receipt words (ISSUE-1323)', () => {
    const body = '[not retained] is the heading this file prints.\n'
      + 'The rest of the body is the file the owner still wants.';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'read the notes')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'notes.md' }) },
      ])],
      [3, toolResultEv(3, 'c_read', body)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:result:c_read']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'read the notes' },
      { kind: 'kept', label: 'read file: notes.md', text: body },
    ]);
  });

  it('carries a kept skill whose body only opens with the receipt words (ISSUE-1323)', () => {
    const body = '[not retained] skill notes\n' + 'The skill body the model asked for.';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'load the skill')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_skill', name: 'skill', arguments: JSON.stringify({ name: 'tdd' }) },
      ])],
      [3, toolResultEv(3, 'c_skill', body)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:arguments:c_skill']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'load the skill' },
      { kind: 'skill', name: 'tdd', text: body },
    ]);
  });

  it("carries a kept result whose body opens with another tool's removal words (ISSUE-1323)", () => {
    const body = '[racoons] kept 0 of 12 lines for src/a.ts\n'
      + 'and the kept lines follow as ordinary content.';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'read the file')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/a.ts' }) },
      ])],
      [3, toolResultEv(3, 'c_read', body)],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:result:c_read']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'read the file' },
      { kind: 'kept', label: 'read file: src/a.ts', text: body },
    ]);
  });

  it('drops a receipt the host marked as an append, because the tombstone text decides (ISSUE-1323)', () => {
    const receipt = '[not retained] file src/a.ts lines 1-12 — about: old read · necromancy recall:sha256:'
      + 'a'.repeat(64);
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'read the file')],
      [2, assistantEv(2, [
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/a.ts' }) },
      ])],
      [3, { ...toolResultEv(3, 'c_read', receipt), surfaceOp: 'append' }],
    ]);
    const session = makeSession(events, [0, 1, 2, 3]);
    const kept = new Set(['dsh:test-session:result:c_read']);

    const items = foldItemsOf(session, [1, 2, 3], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'read the file' },
      { kind: 'action', line: 'read file: src/a.ts' },
    ]);
    const { text } = foldTextOf(session, [1, 2, 3], undefined, kept);
    assert.ok(!text.includes('not retained'));
  });

  it('carries reasoning verbatim whether or not a keep names it', () => {
    const reasoning = 'first step\nsecond step';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'think')],
      [2, assistantEv(2, [{ type: 'reasoning', text: reasoning }])],
    ]);
    const session = makeSession(events, [0, 1, 2]);
    const kept = new Set(['dsh:test-session:reasoning:2']);

    const items = foldItemsOf(session, [1, 2], undefined, kept);
    assert.deepEqual(items, [
      { kind: 'user', text: 'think' },
      { kind: 'reasoning', text: reasoning },
    ]);
  });
});

describe('quoteT2Fold kept content', () => {
  it('prices T1-kept content into the dry quote', () => {
    const content = 'line one\nline two\nline three\nline four';
    const events = new Map<number, FakeEvent>([
      [0, sysEv(0)],
      [1, userEv(1, 'read the file')],
      [2, assistantEv(2, [
        { type: 'reasoning', text: 'read it first' },
        { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/a.ts' }) },
      ])],
      [3, toolResultEv(3, 'c_read', content)],
      [4, userEv(4, 'now edit it')],
      [5, assistantEv(5, [{ type: 'reasoning', text: 'edit next' }])],
    ]);
    const session = makeSession(events, [0, 1, 2, 3, 4, 5]);
    const tiered = { ...DEFAULT_TIERED_COMPACTION, keepReasoningTurns: 1 };
    const kept = new Set(['dsh:test-session:result:c_read']);
    const common = {
      session: session as unknown as DshMountSession,
      tiered,
      turn: 3,
      step: 1,
    };

    const without = quoteT2Fold(common);
    const withKept = quoteT2Fold({ ...common, keptNodeIds: kept });

    assert.equal(without.ok, true);
    assert.equal(withKept.ok, true);
    if (!without.ok || !withKept.ok) return;
    assert.ok(without.text.includes('read file: src/a.ts'));
    assert.ok(!without.text.includes(content));
    assert.ok(withKept.text.includes(`[kept read file: src/a.ts]\n${content}`));
    assert.equal(withKept.replacementTokenCount > without.replacementTokenCount, true,
      'the carried content is priced into the replacement');
    assert.equal(withKept.shadowedTokenCount, without.shadowedTokenCount);
  });
});

describe('kept-unit durable record', () => {
  it('records only an answered keepall as a T1 keep', () => {
    const first = { id: 'u-result', nodeId: 'dsh:s:result:c1', kind: 'tool-result' };
    const second = { id: 'u-unanswered', nodeId: 'dsh:s:result:c2', kind: 'tool-result' };
    const outcome = {
      plan: { units: [first, second], askRows: [{ unit: first }, { unit: second }] },
      application: { kept: ['u-result', 'u-unanswered'], removals: [], refused: [],
        withheld: [], cancellations: [] },
      keepAllUnitIds: ['u-result'],
    } as unknown as RecordOnlyPruneOutcome;

    assert.deepEqual(keptUnitsOfPass(outcome), [
      { unitId: 'u-result', nodeId: 'dsh:s:result:c1', kind: 'tool-result' },
    ]);
    const unanswered = { ...outcome, keepAllUnitIds: [] } as unknown as RecordOnlyPruneOutcome;
    assert.deepEqual(keptUnitsOfPass(unanswered), []);
  });

  it('survives a restart in the per-session round file', () => {
    const root = mkdtempSync(join(tmpdir(), 'cremator-kept-units-'));
    try {
      const target = {
        databasePath: join(root, 'sessions', 's-keep', 'ledger.sqlite'),
        blobRoot: join(root, 'sessions', 's-keep', 'blobs'),
      };
      const rows = [{
        unitId: 'unit:sha256:' + 'e'.repeat(64),
        nodeId: 'dsh:s-keep:result:c_read',
        kind: 'tool-result' as const,
      }];
      assert.equal(writePruneRound(target, 2, () => {}, 's-keep', undefined, undefined, rows), true);
      assert.deepEqual(readKeptUnits(target), rows);
      assert.equal(writePruneRound(target, 3, () => {}, 's-keep'), true);
      assert.deepEqual(readKeptUnits(target), rows);

      const events = new Map<number, FakeEvent>([
        [0, sysEv(0)],
        [1, userEv(1, 'read the file')],
        [2, assistantEv(2, [
          { type: 'tool-call', id: 'c_read', name: 'read', arguments: JSON.stringify({ file_path: 'src/a.ts' }) },
        ])],
        [3, toolResultEv(3, 'c_read', 'file body')],
      ]);
      const session = makeSession(events, [0, 1, 2, 3], undefined, 's-keep');
      const keptNodeIds = new Set(readKeptUnits(target).map(unit => unit.nodeId));
      const { text } = foldTextOf(session, [1, 2, 3], undefined, keptNodeIds);
      assert.ok(text.includes('[kept read file: src/a.ts]\nfile body'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

runSuite("test/tiered-fold-and-cut.test.ts");
