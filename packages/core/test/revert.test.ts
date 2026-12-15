import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { chooseRevertCut, freedBytesOf, revertCost } from "../src/revert/cost.js";
import { chooseRevert, planRevertApplication } from "../src/revert/plan.js";
import type {
  RevertChoice, RevertCost, RevertInput, RevertItem, RevertPlan,
} from "../src/revert/types.js";

function item(index: number, byteLength: number): RevertItem {
  return { id: `entry-${index}`, nodeId: `node-${index}`, byteLength };
}

function partialItem(index: number, byteLength: number, freedByteLength: number): RevertItem {
  return { ...item(index, byteLength), freedByteLength };
}

const RECEIPT = 200;
const fixedReceipt = (): number => RECEIPT;

function docNarrative(): readonly RevertItem[] {
  return [
    item(0, 500), item(1, 500), item(2, 500),
    item(3, 400),
    item(4, 10_000), item(5, 10_000), item(6, 10_000),
    item(7, 10_000), item(8, 10_000), item(9, 10_000),
    item(10, 1_000),
  ];
}

function earlySmallVersusLateCluster(): readonly RevertItem[] {
  return [
    item(0, 500), item(1, 500), item(2, 500),
    item(3, 400),
    item(4, 10_000), item(5, 10_000), item(6, 10_000),
    item(7, 10_000), item(8, 10_000), item(9, 10_000),
    item(10, 30_000), item(11, 30_000),
    item(12, 1_000),
  ];
}

const EARLY_CLUSTER_FORGOTTEN: ReadonlySet<number> = new Set([3, 10, 11]);

function inputOf(
  nodes: readonly RevertItem[],
  forgotten: ReadonlySet<number>,
  overrides: Partial<RevertInput> = {},
): RevertInput {
  return {
    nodes,
    forgotten,
    freshStart: 0,
    receiptBytes: fixedReceipt,
    minCutFreedBytes: 10_000,
    ...overrides,
  };
}

function mustChoose(input: RevertInput): RevertChoice {
  const choice = chooseRevertCut(input);
  assert.ok(choice !== null, "expected a chosen cut");
  return choice;
}

function costOf(
  nodes: readonly RevertItem[],
  forgotten: ReadonlySet<number>,
  cutIndex: number,
  receiptBytes: (index: number) => number = fixedReceipt,
): RevertCost {
  return revertCost({ nodes, forgotten, cutIndex, receiptBytes });
}


interface CostRow {
  readonly name: string;
  readonly nodes: readonly RevertItem[];
  readonly forgotten: ReadonlySet<number>;
  readonly cutIndex: number;
  readonly expect: RevertCost;
}

const COST_ROWS: readonly CostRow[] = [
  {
    name: "the doc's own §2 example: one forgotten unit buys a 61 kB re-send",
    nodes: docNarrative(),
    forgotten: new Set([3]),
    cutIndex: 3,
    expect: {
      cutIndex: 3, freedBytes: 400, keptBytes: 61_000, receiptBytes: 200, netFreedBytes: -60_800,
    },
  },
  {
    name: "a cut whose freed bytes clear the floor can still net negative",
    nodes: earlySmallVersusLateCluster(),
    forgotten: EARLY_CLUSTER_FORGOTTEN,
    cutIndex: 3,
    expect: {
      cutIndex: 3, freedBytes: 60_400, keptBytes: 61_000, receiptBytes: 600, netFreedBytes: -1_200,
    },
  },
  {
    name: "the later cluster is positive: 60 000 freed, 1 000 kept, 400 receipts",
    nodes: earlySmallVersusLateCluster(),
    forgotten: EARLY_CLUSTER_FORGOTTEN,
    cutIndex: 10,
    expect: {
      cutIndex: 10, freedBytes: 60_000, keptBytes: 1_000, receiptBytes: 400, netFreedBytes: 58_600,
    },
  },
];


test("a partial keep frees only its dropped ranges and keeps the remainder in the request", () => {
  const nodes = [item(0, 500), partialItem(1, 1_000, 250), item(2, 3_000)];
  assert.deepEqual(costOf(nodes, new Set([1]), 1), {
    cutIndex: 1, freedBytes: 250, keptBytes: 750 + 3_000, receiptBytes: RECEIPT,
    netFreedBytes: 250 - 3_750 - RECEIPT,
  }, "row: partial keep — the kept lines are not a saving and they are paid again");
});

test("a removal that drops no bytes frees nothing and the chooser refuses its cut", () => {
  const nodes = [item(0, 500), partialItem(1, 1_000, 0), item(2, 3_000)];
  assert.deepEqual(costOf(nodes, new Set([1]), 1), {
    cutIndex: 1, freedBytes: 0, keptBytes: 1_000 + 3_000, receiptBytes: RECEIPT,
    netFreedBytes: -4_000 - RECEIPT,
  }, "row: an empty drop frees zero and keeps the whole node");
  assert.equal(chooseRevertCut(inputOf(nodes, new Set([1]), { minCutFreedBytes: 0 })), null,
    "row: a cut that frees nothing never wins, even with the floor removed");
});


interface SelectionProbe {
  readonly floor: number;
  readonly freshStart?: number;
  readonly cutIndex: number | null;
  readonly cost?: RevertCost;
}

interface SelectionRow {
  readonly name: string;
  readonly nodes: readonly RevertItem[];
  readonly forgotten: ReadonlySet<number>;
  readonly receiptBytes?: (index: number) => number;
  readonly probes: readonly SelectionProbe[];
  readonly loserIndex?: number;
  readonly tieWithIndex?: number;
}

const SELECTION_ROWS: readonly SelectionRow[] = [
  {
    name: "an early small cut loses and the later dense cluster wins the cut",
    nodes: earlySmallVersusLateCluster(),
    forgotten: EARLY_CLUSTER_FORGOTTEN,
    probes: [{ floor: 10_000, cutIndex: 10, cost: {
      cutIndex: 10, freedBytes: 60_000, keptBytes: 1_000, receiptBytes: 400, netFreedBytes: 58_600,
    } }],
    loserIndex: 3,
  },
  {
    name: "a cut with a non-positive net is refused even with the freed floor removed",
    nodes: earlySmallVersusLateCluster(),
    forgotten: new Set([3]),
    probes: [{ floor: 10_000, cutIndex: null }, { floor: 0, cutIndex: null }],
  },
  {
    name: "a tie on netFreedBytes picks the smaller cut index",
    nodes: [
      item(0, 2_000), item(1, 500), item(2, 400),
      item(3, 5_000), item(4, 1_000), item(5, 9_000),
    ],
    forgotten: new Set([1, 3, 5]),
    receiptBytes: () => 100,
    probes: [{ floor: 5_000, cutIndex: 1, cost: {
      cutIndex: 1, freedBytes: 14_500, keptBytes: 1_400, receiptBytes: 300, netFreedBytes: 12_800,
    } }],
    tieWithIndex: 3,
  },
  {
    name: "a cut freeing less than minCutFreedBytes is rejected, and exactly the floor passes",
    nodes: [item(0, 500), item(1, 1_000), item(2, 500)],
    forgotten: new Set([1]),
    receiptBytes: () => 100,
    probes: [
      { floor: 1_001, cutIndex: null },
      { floor: 1_000, cutIndex: 1, cost: {
        cutIndex: 1, freedBytes: 1_000, keptBytes: 500, receiptBytes: 100, netFreedBytes: 400,
      } },
    ],
  },
];


interface CandidateRow {
  readonly name: string;
  readonly nodes: readonly RevertItem[];
  readonly forgotten: ReadonlySet<number>;
  readonly probes: readonly SelectionProbe[];
}

const CANDIDATE_ROWS: readonly CandidateRow[] = [
  {
    name: "an empty forgotten set",
    nodes: earlySmallVersusLateCluster(),
    forgotten: new Set<number>(),
    probes: [{ floor: 0, cutIndex: null }],
  },
  {
    name: "a forgotten index below the fresh zone",
    nodes: [item(0, 1_000), item(1, 1_000), item(2, 5_000), item(3, 100)],
    forgotten: new Set([1, 2]),
    probes: [
      { floor: 0, freshStart: 3, cutIndex: null },
      { floor: 0, freshStart: 2, cutIndex: 2 },
    ],
  },
];

test("candidates outside the forgotten set or below the fresh zone are never cut", () => {
  for (const row of CANDIDATE_ROWS) {
    for (const probe of row.probes) {
      const rowName = `${row.name} @ freshStart ${String(probe.freshStart ?? 0)}`;
      const choice = chooseRevertCut(inputOf(row.nodes, row.forgotten,
        { minCutFreedBytes: probe.floor, freshStart: probe.freshStart ?? 0 }));
      const actual = choice === null ? null : choice.cutIndex;
      assert.equal(actual, probe.cutIndex, `row: ${rowName} — wrong prefix node cut`);
    }
  }
});


function anchorFixture(): readonly RevertItem[] {
  return [
    item(0, 100), item(1, 100),
    item(2, 2_000),
    item(3, 100),
    item(4, 3_000),
    item(5, 100),
  ];
}

function mustPlan(input: Parameters<typeof planRevertApplication>[0]): RevertPlan {
  const plan = planRevertApplication(input);
  assert.ok(plan !== null, "expected a plan");
  return plan;
}

interface PlanningRow {
  readonly name: string;
  readonly nodes: readonly RevertItem[];
  readonly forgotten: ReadonlySet<number>;
  readonly cutIndex: number;
  readonly cost: RevertCost;
  readonly survivors: readonly string[];
  readonly appends: readonly { readonly afterNodeId: string | null; readonly noteId: string }[];
}

const PLANNING_ROWS: readonly PlanningRow[] = [
  {
    name: "a plan carries the chosen cut, survivors in order and receipts at their anchors",
    nodes: anchorFixture(),
    forgotten: new Set([2, 4]),
    cutIndex: 2,
    cost: { cutIndex: 2, freedBytes: 5_000, keptBytes: 200, receiptBytes: 200, netFreedBytes: 4_600 },
    survivors: ["node-3", "node-5"],
    appends: [
      { afterNodeId: "node-1", noteId: "receipt:2" },
      { afterNodeId: "node-3", noteId: "receipt:4" },
    ],
  },
  {
    name: "a cut at the transcript head anchors its first receipt at the head",
    nodes: [item(0, 5_000), item(1, 100), item(2, 3_000), item(3, 100)],
    forgotten: new Set([0, 2]),
    cutIndex: 0,
    cost: { cutIndex: 0, freedBytes: 8_000, keptBytes: 200, receiptBytes: 200, netFreedBytes: 7_600 },
    survivors: ["node-1", "node-3"],
    appends: [
      { afterNodeId: null, noteId: "receipt:0" },
      { afterNodeId: "node-1", noteId: "receipt:2" },
    ],
  },
];


test("an out-of-range forgotten index is a named error, never silently ignored (ISSUE-322)", () => {
  const nodes = [item(0, 100), item(1, 5_000), item(2, 100)];
  assert.throws(
    () => chooseRevertCut(inputOf(nodes, new Set([5]), { minCutFreedBytes: 0 })),
    /Forgotten index 5 is outside the transcript/,
    "an out-of-range forgotten index must surface a named error",
  );
  assert.throws(
    () => chooseRevertCut(inputOf(nodes, new Set([-1]), { minCutFreedBytes: 0 })),
    /Forgotten index -1 is outside the transcript/,
    "a negative forgotten index must surface a named error",
  );
  assert.throws(
    () => chooseRevertCut(inputOf(nodes, new Set([1.5]), { minCutFreedBytes: 0 })),
    /Forgotten index 1.5 is outside the transcript/,
    "a non-integer forgotten index must surface a named error",
  );
});

test("a shifted forgotten index naming a different node is detected (ISSUE-322)", () => {
  const nodes = [item(0, 100), item(1, 5_000), item(2, 100)];
  const stale = inputOf(nodes, new Set([1]), {
    minCutFreedBytes: 0,
    forgottenNodeIds: new Map([[1, "node-2"]]),
  });
  assert.throws(
    () => chooseRevertCut(stale),
    /Forgotten index 1 names node-1, not the declared node-2/,
    "a shifted index marking a different node must surface a named error",
  );
  assert.throws(
    () => chooseRevertCut(inputOf(nodes, new Set([1]), {
      minCutFreedBytes: 0, forgottenNodeIds: new Map([[2, "node-2"]]),
    })),
    /Forgotten index 1 has no declared node identity/,
    "an undeclared identity for a forgotten index must surface a named error",
  );
  const choice = chooseRevertCut(inputOf(nodes, new Set([1]), {
    minCutFreedBytes: 0, forgottenNodeIds: new Map([[1, "node-1"]]),
  }));
  assert.ok(choice !== null, "a matching identity must still choose the cut");
  assert.equal(choice.cutIndex, 1, "the matching-identity control cuts index 1");
});

runSuite("packages/core/test/revert.test.ts");

