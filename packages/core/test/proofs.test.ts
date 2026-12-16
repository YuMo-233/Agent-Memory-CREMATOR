import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { DEFAULT_CONFIG } from "../src/config.js";
import type { RacoonsConfig } from "../src/config.js";
import { checkProofs } from "../src/guard/checks-proofs.js";
import { Guard } from "../src/guard/guard.js";
import { context, ledger } from "./guard-fixtures.js";
import type { ValidationCode, ValidationInput } from "../src/guard/types.js";
import { isPlan } from "../src/guard/checks-shape.js";
import { createDefaultRules } from "../src/rules/defaults.js";
import { SupersededReadRule } from "../src/rules/superseded.js";
import type { Rule, RuleContext, RulePlan } from "../src/rules/types.js";
import type {
       CapabilityFlags, MessageNode, PathEvidence, ToolEvidence, ToolResultNode,
       TranscriptNode,
} from "../src/types/transcript.js";
import { UnitTracker } from "../src/units/tracker.js";
import { writtenAfterRead } from "../src/units/invalidation.js";
import type { ProcessingUnit } from "../src/units/types.js";
import { sha256Sync } from "../src/util/hash.js";
import { ruleContext } from "./rules-fixtures.js";


const encoder = new TextEncoder();
const sessionId = "session-c3";
const barBytes = 8;
const READ_PATH = "src/app.ts";
const READ_BYTES = "export const answer = 42;\n";

function config(): RacoonsConfig {
  return { ...DEFAULT_CONFIG, protocol: { ...DEFAULT_CONFIG.protocol, barBytes } };
}

function path(pathKey: string, outcome: PathEvidence["outcome"] = "hit"): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 1,
    byteLength: READ_BYTES.length, outcome };
}

function node(
  id: string,
  stepOrdinal: number,
  evidence: Omit<ToolEvidence, "source">,
  text = READ_BYTES,
): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    id, kind: "tool-result", turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: {
      ...evidence,
      source: { nodeId: id, sha256, byteLength: bytes.length },
    },
  };
}

function read(id: string, step: number, options: {
  readonly pathKey?: string;
  readonly targetKey?: string | null;
  readonly text?: string;
  readonly outcome?: PathEvidence["outcome"];
} = {}): ToolResultNode {
  const pathKey = options.pathKey ?? READ_PATH;
  const targetKey = options.targetKey === undefined ? pathKey : options.targetKey;
  return node(id, step, {
    kind: "read",
    target: targetKey === null ? null : { key: targetKey, label: targetKey },
    paths: [path(pathKey, options.outcome ?? "hit")],
    sourceRecallId: null,
  }, options.text ?? READ_BYTES);
}

function write(id: string, step: number, options: {
  readonly pathKey?: string;
  readonly targetKey?: string | null;
  readonly failed?: boolean;
} = {}): ToolResultNode {
  const pathKey = options.pathKey ?? READ_PATH;
  const targetKey = options.targetKey === undefined ? pathKey : options.targetKey;
  return node(id, step, {
    kind: "write",
    target: targetKey === null ? null : { key: targetKey, label: targetKey },
    paths: [path(pathKey, "unknown")],
    sourceRecallId: null,
    ...(options.failed === true ? { failed: true } : {}),
  }, "written bytes\n");
}

function other(id: string, step: number, pathKey = READ_PATH): ToolResultNode {
  return node(id, step, { kind: "other", target: null, paths: [path(pathKey, "unknown")],
    sourceRecallId: null }, "some other output\n");
}

function search(id: string, step: number, pathKey = READ_PATH): ToolResultNode {
  return node(id, step, { kind: "search",
    target: { key: "needle", label: "needle" }, paths: [path(pathKey, "hit")],
    sourceRecallId: null }, READ_BYTES);
}

function assistant(nodes: readonly ToolResultNode[]): MessageNode {
  const bytes = encoder.encode("assistant bytes");
  return {
    id: "assistant", kind: "message", role: "assistant", bytes,
    sha256: sha256Sync(bytes), byteLength: bytes.length, turnOrdinal: 1, stepOrdinal: 0,
    toolCallIds: nodes.map(entry => entry.callId),
  };
}

function capabilities(revertHistory: boolean): CapabilityFlags {
  return {
    mutateResult: true, rewriteHistory: false, atRest: true,
    liveTokens: false, log: true, appendRecords: true, rehydrateOnResume: false,
    revertHistory,
  };
}

function withoutSeam(): CapabilityFlags {
  return {
    mutateResult: true, rewriteHistory: false, atRest: true,
    liveTokens: false, log: true, appendRecords: true, rehydrateOnResume: false,
  };
}

function contextOf(nodes: readonly ToolResultNode[], overrides: {
  readonly capabilities?: CapabilityFlags;
  readonly input?: RuleContext["input"];
  readonly cache?: RuleContext["snapshot"]["cache"];
  readonly freshZone?: RuleContext["freshZone"];
  readonly config?: RacoonsConfig;
} = {}): RuleContext {
  const transcript: TranscriptNode[] = [assistant(nodes), ...nodes];
  return ruleContext({
    config: overrides.config ?? config(),
    capabilities: overrides.capabilities ?? capabilities(true),
    input: overrides.input ?? { kind: "at-rest", eventId: "at-rest-1", reason: "step" },
    snapshot: {
      sessionId,
      nodes: transcript,
      cache: overrides.cache ?? { kind: "warm", watermarkNodeIndex: 0 },
    },
    freshZone: overrides.freshZone ?? { startNodeIndex: 0, endNodeIndexExclusive: transcript.length },
  });
}

function unitOf(context: RuleContext, nodeId: string): ProcessingUnit {
  const unit = new UnitTracker({ sessionId, barBytes }).units(context.snapshot)
    .find(candidate => candidate.nodeId === nodeId);
  if (unit === undefined) throw new Error(`no unit for ${nodeId}`);
  return unit;
}

function only<const T>(items: readonly T[], what: string): T {
  assert.equal(items.length, 1, `expected exactly one ${what}`);
  const item = items[0];
  if (item === undefined) throw new Error(`missing ${what}`);
  return item;
}

function codes(issues: readonly { readonly code: ValidationCode }[]): ValidationCode[] {
  return [...new Set(issues.map(issue => issue.code))];
}

function validationOf(ruleCtx: RuleContext, plan: RulePlan): ValidationInput {
  return {
    input: ruleCtx.input, snapshot: ruleCtx.snapshot, capabilities: ruleCtx.capabilities,
    config: ruleCtx.config, plans: [plan], sealedEpisodeIds: [], nowMs: 10,
  };
}


test("an exact later re-read of one target burns only the earlier copy", () => {
  const first = read("result-1", 1);
  const second = read("result-2", 2);
  const context = contextOf([first, second]);
  const plan = new SupersededReadRule().plan(context);
  assert.ok(plan !== null);
  assert.equal(plan.ruleId, "superseded-read");
  const removal = only(plan.removals, "removal");
  const note = only(plan.notes, "note");
  assert.equal(removal.id, unitOf(context, "result-1").id, "the earlier copy is the one burnt");
  assert.deepEqual(removal.sources[0]?.ranges, [{ startByte: 0,
    endByteExclusive: first.bytes.length }]);
  assert.equal(note.kind === "proof-receipt" ? note.proofKind : null, "superseded-read");
  assert.equal(note.kind === "proof-receipt" ? note.path : null, READ_PATH);
  assert.equal(isPlan(plan), true);
});

const GUARD_ROWS: readonly { readonly name: string; readonly rule: Rule;
  readonly nodes: readonly ToolResultNode[] }[] = [
  { name: "superseded-read", rule: new SupersededReadRule(),
    nodes: [read("result-1", 1), read("result-2", 2)] },
];


const NEGATIVE_ROWS: readonly { readonly name: string; readonly rule: Rule;
  readonly nodes: readonly ToolResultNode[]; readonly control: readonly ToolResultNode[];
  readonly config?: RacoonsConfig; readonly controlConfig?: RacoonsConfig }[] = [
  { name: "a same-path re-read with different bytes leaves the first read alone",
    rule: new SupersededReadRule(),
    nodes: [read("result-1", 1), read("result-2", 2, { text: "export const answer = 43;\n" })],
    control: [read("result-1", 1), read("result-2", 2)] },
  { name: "the same bytes behind a different target key are not a superseded read",
    rule: new SupersededReadRule(),
    nodes: [
      read("result-1", 1, { targetKey: "src/a.ts", pathKey: "src/a.ts" }),
      read("result-2", 2, { targetKey: "src/b.ts", pathKey: "src/b.ts" }),
    ],
    control: [read("result-1", 1), read("result-2", 2)] },
];

test("a proof plans nothing without the revert seam: the one flag ADR-0018 reads", () => {
  for (const row of GUARD_ROWS) {
    const flags: readonly { readonly name: string; readonly capabilities: CapabilityFlags }[] = [
      { name: "revertHistory false", capabilities: capabilities(false) },
      { name: "revertHistory absent", capabilities: withoutSeam() },
    ];
    for (const flag of flags) {
      const context = contextOf(row.nodes, { capabilities: flag.capabilities });
      assert.equal(row.rule.plan(context), null, `row: ${row.name} with ${flag.name}`);
    }
    assert.ok(row.rule.plan(contextOf(row.nodes, { capabilities: capabilities(true) })) !== null,
      `row: ${row.name} — the seam-declared control must plan`);
  }
});

runSuite("packages/core/test/proofs.test.ts");

