import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { isDeepStrictEqual } from 'node:util';
import { planRebuild } from '../src/rebuild-plan.js';
import type {
  RebuildNode, RebuildPendingVerdict, RebuildPlanInput, RebuildPlanOutcome,
} from '../src/rebuild-plan.js';

function fakeLog(): RebuildNode[] {
  return [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 2,
      toolCallIds: ['call_1'], unitDigests: ['digest-r1', 'digest-a1'] },
    { type: 'tool/call', seq: 4, callId: 'call_1', name: 'web_search' },
    { type: 'tool/result', seq: 5, visible: true, callId: 'call_1', contentBlocks: 1 },
    { type: 'assistant/message', seq: 6, visible: true, contentBlocks: 1,
      toolCallIds: ['call_2'], unitDigests: [] },
    { type: 'tool/call', seq: 7, callId: 'call_2', name: 'read_file' },
    { type: 'tool/result', seq: 8, visible: false, callId: 'call_2', contentBlocks: 1 },
    { type: 'tool/result', seq: 9, visible: true, callId: 'call_2', contentBlocks: 1 },
    { type: 'user/message', seq: 10, visible: true, contentBlocks: 1 },
    { type: 'developer/message', seq: 11, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 12, visible: true, contentBlocks: 2,
      toolCallIds: ['call_3'], unitDigests: ['digest-r2', 'digest-a3'] },
    { type: 'tool/call', seq: 13, callId: 'call_3', name: 'write_file' },
    { type: 'tool/result', seq: 14, visible: true, callId: 'call_3', contentBlocks: 0 },
    { type: 'system/message', seq: 15, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 16, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
  ];
}

function verdict(unitId: string, kind: RebuildPendingVerdict['kind'],
  nodeSeq: number | null, digest: string,
  action: RebuildPendingVerdict['action'] = 'forgetall'): RebuildPendingVerdict {
  return { unitId, kind, action, nodeSeq, digest };
}

function planInput(nodes: RebuildNode[], verdicts: readonly RebuildPendingVerdict[],
  options: Partial<RebuildPlanInput> = {}): RebuildPlanInput {
  return {
    nodes,
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts,
    ...options,
  };
}

function projected(outcome: RebuildPlanOutcome): string[] {
  assert.equal(outcome.ok, true, 'the plan was refused');
  if (!outcome.ok || outcome.plan === null) return [];
  return outcome.plan.copies.map(copy => {
    if (copy.kind === 'assistant') {
      return `assistant:${String(copy.seq)}-removes[${copy.removedUnitIds.join(',')}]`;
    }
    if (copy.kind === 'tool-call') return `call:${copy.callId}@${String(copy.callSeq)}`;
    if (copy.kind === 'tool-result') return `result:${String(copy.seq)}<-${copy.callId}`;
    return `message:${copy.role}:${String(copy.seq)}`;
  });
}

const EMPTY_SPAN = { start: 3, end: 16 };

test('plans the boundary at the earliest changed message and one copy per visible node after it', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
    verdict('unit-a3', 'tool-call-arguments', 12, 'digest-a3'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  const plan = outcome.plan;
  assert.equal(plan.boundarySeq, 3);
  assert.deepEqual(plan.shadowedRange, EMPTY_SPAN);
  assert.deepEqual(plan.shadowedSeqs, [3, 5, 6, 9, 10, 11, 12, 14, 15, 16]);
  assert.deepEqual(plan.removals.map(removal => removal.unitId), ['unit-r1', 'unit-a3']);
  assert.deepEqual(projected(outcome), [
    'assistant:3-removes[unit-r1]',
    'call:call_1@4',
    'result:5<-call_1',
    'assistant:6-removes[]',
    'call:call_2@7',
    'result:9<-call_2',
    'message:user:10',
    'message:developer:11',
    'assistant:12-removes[unit-a3]',
    'call:call_3@13',
    'result:14<-call_3',
    'message:system:15',
    'assistant:16-removes[]',
  ]);
  assert.equal(outcome.withheld.length, 0);
});

test('a unit two verdicts name is forgotten once, under the later verdict', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
    verdict('unit-r1', 'tool-call-arguments', 3, 'digest-a1'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  assert.deepEqual(outcome.plan.removals, [
    { unitId: 'unit-r1', kind: 'tool-call-arguments', nodeSeq: 3, digest: 'digest-a1' },
  ]);
  assert.deepEqual(outcome.plan.copies[0], {
    kind: 'assistant', seq: 3, toolCallIds: ['call_1'], removedUnitIds: ['unit-r1'],
  });
  assert.equal(outcome.withheld.length, 0);
});

test('copies a replaced tool result once, in its replaced form', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  const resultCopies = outcome.plan.copies
    .filter(copy => copy.kind === 'tool-result' && copy.callId === 'call_2');
  assert.equal(resultCopies.length, 1);
  assert.equal(resultCopies[0]?.kind === 'tool-result' ? resultCopies[0].seq : -1, 9);
  assert.ok(!outcome.plan.shadowedSeqs.includes(8));
});

test('plans the copy of a tool result whose content is empty', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  const empty = outcome.plan.copies.find(copy =>
    copy.kind === 'tool-result' && copy.seq === 14);
  assert.ok(empty !== undefined, 'the empty-content result copy is missing');
});

test('plans the user, system and developer nodes that sit in the span', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  const roles = outcome.plan.copies
    .filter(copy => copy.kind === 'message')
    .map(copy => copy.kind === 'message' ? copy.role : '');
  assert.deepEqual(roles, ['user', 'developer', 'system']);
});

test('a verdict the pass resolved to no node stays withheld as no-visible-unit', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-lost', 'tool-call-arguments', null, 'digest-x'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.plan, null);
  assert.deepEqual(outcome.withheld, [{
    unitId: 'unit-lost', kind: 'tool-call-arguments', action: 'forgetall',
    reason: 'no-visible-unit',
  }]);
});

test('a verdict whose node the surface no longer shows stays withheld as no-longer-visible', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-gone', 'assistant-reasoning', 8, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.plan, null);
  assert.deepEqual(outcome.withheld.map(entry => entry.reason), ['no-longer-visible']);
});

test('a verdict whose unit bytes changed since the pass stays withheld as unit-changed', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-stale', 'assistant-reasoning', 3, 'digest-old'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.plan, null);
  assert.deepEqual(outcome.withheld.map(entry => entry.reason), ['unit-changed']);
});

test('a real partial keep-span stays withheld as partial-answer', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-part', 'tool-call-arguments', 3, 'digest-a1', 'keeplines'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.plan, null);
  assert.deepEqual(outcome.withheld.map(entry => entry.reason), ['partial-answer']);
});

test('a keep of the whole unit stays withheld as keep-whole', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    { unitId: 'unit-keep-all', kind: 'tool-call-arguments', action: 'keepall',
      nodeSeq: 3, digest: 'digest-a1' },
    { unitId: 'unit-keep-lines', kind: 'assistant-reasoning', action: 'keeplines',
      keepWhole: true, nodeSeq: 3, digest: 'digest-r1' },
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.plan, null);
  assert.deepEqual(outcome.withheld, [
    { unitId: 'unit-keep-all', kind: 'tool-call-arguments', action: 'keepall',
      reason: 'keep-whole' },
    { unitId: 'unit-keep-lines', kind: 'assistant-reasoning', action: 'keeplines',
      reason: 'keep-whole' },
  ]);
});

test('the block proceeds around a withheld verdict and copies the node as it stands', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
    verdict('unit-stale', 'tool-call-arguments', 12, 'digest-old'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  assert.deepEqual(outcome.withheld.map(entry => entry.reason), ['unit-changed']);
  assert.deepEqual(outcome.plan.removals.map(removal => removal.unitId), ['unit-r1']);
  assert.deepEqual(projected(outcome).filter(line => line.startsWith('assistant:12')), [
    'assistant:12-removes[]',
  ]);
});

test('refuses the whole plan while a native compaction is open', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ], { nativeCompactionOpen: true }));
  assert.deepEqual(outcome, { ok: false, reason: 'native-compaction-open', final: false, withheld: [] });
});

test('refuses a boundary at node 0', () => {
  const outcome = planRebuild(planInput([
    { type: 'assistant/message', seq: 1, visible: true, contentBlocks: 2,
      toolCallIds: [], unitDigests: ['digest-0'] },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
  ], [verdict('unit-zero', 'assistant-reasoning', 1, 'digest-0')]));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'boundary-is-node-0');
});

test('refuses a boundary that cuts an advertised call away from its result', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: ['call_1'], unitDigests: [] },
    { type: 'tool/call', seq: 4, callId: 'call_1', name: 'web_search' },
    { type: 'assistant/message', seq: 5, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: ['digest-r1'] },
    { type: 'tool/result', seq: 6, visible: true, callId: 'call_1', contentBlocks: 1 },
  ];
  const outcome = planRebuild(planInput(nodes, [
    verdict('unit-r1', 'assistant-reasoning', 5, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'boundary-unbalanced');
});

test('refuses a tail that leaves an advertised call without its result', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: ['digest-r1'] },
    { type: 'assistant/message', seq: 4, visible: true, contentBlocks: 1,
      toolCallIds: ['call_9'], unitDigests: [] },
  ];
  const outcome = planRebuild(planInput(nodes, [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'tail-unbalanced');
});

test('refuses a programmatic tool call in the range as unsupported-node', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: ['call_p'], unitDigests: ['digest-r1'] },
    { type: 'tool/result', seq: 4, visible: true, callId: 'call_p', contentBlocks: 1 },
  ];
  const outcome = planRebuild(planInput(nodes, [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ], { programmaticCallIds: new Set(['call_p']) }));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'unsupported-node');
});

test('refuses a not-started result in the range as unsupported-node', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: ['digest-r1'] },
    { type: 'tool/result', seq: 4, visible: true, callId: 'call_x', contentBlocks: 1 },
  ];
  const outcome = planRebuild(planInput(nodes, [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'unsupported-node');
});

test('refuses a node an image offload event names as unsupported-node', () => {
  const outcome = planRebuild(planInput(fakeLog(), [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ], { imageOffloadSeqs: new Set([10]) }));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'unsupported-node');
});

function assertSurfaceSpan(shadowedSeqs: readonly number[],
  shadowedRange: { readonly start: number; readonly end: number },
  surface: readonly number[]): void {
  const start = surface.indexOf(shadowedRange.start);
  const end = surface.indexOf(shadowedRange.end);
  if (start < 0 || end < start
    || !isDeepStrictEqual(surface.slice(start, end + 1), shadowedSeqs)) {
    throw new Error('compaction/prune shadowedSeqs do not name an exact current surface span');
  }
}

test('the shadowed span is the surface\'s own slice from the boundary: a replacement stands at its surface place', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 3, visible: false, contentBlocks: 1 },
    { type: 'assistant/message', seq: 4, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: ['digest-r1'] },
    { type: 'assistant/message', seq: 6, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
    { type: 'user/message', seq: 11, visible: true, contentBlocks: 1 },
  ];
  const surface = [2, 11, 4, 6];
  const verdicts = [verdict('unit-r1', 'assistant-reasoning', 4, 'digest-r1')];

  const outcome = planRebuild(planInput(nodes, verdicts, { surfaceSeqs: surface }));
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.plan === null) return;
  const plan = outcome.plan;
  assert.deepEqual(plan.shadowedSeqs, [4, 6]);
  assert.deepEqual(plan.shadowedRange, { start: 4, end: 6 });
  assert.deepEqual(projected(outcome), ['assistant:4-removes[unit-r1]', 'assistant:6-removes[]']);
  assertSurfaceSpan(plan.shadowedSeqs, plan.shadowedRange, surface);

  const logOrdered = planRebuild(planInput(nodes, verdicts));
  assert.equal(logOrdered.ok, true);
  if (!logOrdered.ok || logOrdered.plan === null) return;
  const perturbed = logOrdered.plan;
  assert.deepEqual(perturbed.shadowedSeqs, [4, 6, 11]);
  assert.throws(() => assertSurfaceSpan(perturbed.shadowedSeqs,
    perturbed.shadowedRange, surface),
  /compaction\/prune shadowedSeqs do not name an exact current surface span/);
  assertSurfaceSpan(plan.shadowedSeqs, plan.shadowedRange, surface);
});

test('a visible node the surface does not show refuses as unsupported-node', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: ['digest-r1'] },
    { type: 'assistant/message', seq: 4, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
  ];
  const outcome = planRebuild(planInput(nodes, [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ], { surfaceSeqs: [1, 2, 3] }));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'unsupported-node');
});

test('ISSUE-845: a message whose every block is the forgotten reasoning gets no copy', () => {
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 1, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      reasoningBlocks: 1, toolCallIds: [], unitDigests: ['digest-r1'] },
    { type: 'assistant/message', seq: 4, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
  ];
  const outcome = planRebuild(planInput(nodes, [
    verdict('unit-r1', 'assistant-reasoning', 3, 'digest-r1'),
  ]));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.notEqual(outcome.plan, null);
  if (outcome.plan === null) return;
  assert.deepEqual(outcome.plan.shadowedSeqs, [3, 4]);
  assert.deepEqual(projected(outcome), ['assistant:4-removes[]']);
});

runSuite("test/rebuild-plan.test.ts");

