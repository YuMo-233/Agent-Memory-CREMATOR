import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import {
  ForkError, appendAsk, appendMessage, appendVerdict, seedFork, wireRequestHash,
} from "../src/judge/fork.js";
import type { ForkErrorCode, WireFork, WireRequest, WireTool } from "../src/judge/fork.js";

const SYSTEM = "You are the verdict judge. Decide one tool result.";
const VERDICT = '{"keepall":true}';

function tool(name: string, description = `${name} tool`): WireTool {
  return { name, description, parameters: { type: "object", properties: {} } };
}

function request(): WireRequest {
  return {
    system: SYSTEM,
    tools: [tool("forget"), tool("recall")],
    messages: [
      { role: "user", text: "Read src/example.ts" },
      { role: "assistant", text: "Reading it now." },
      { role: "tool", text: "line one\nline two" },
    ],
  };
}

function seeded(): WireFork {
  const sent = request();
  return seedFork({
    ...sent,
    messages: [...sent.messages, { role: "assistant", text: "The tool answered." }],
  });
}

function seededOnUser(): WireFork {
  const sent = request();
  return seedFork({
    ...sent,
    messages: [...sent.messages, { role: "user", text: "one more thing" }],
  });
}

function forkError(code: ForkErrorCode): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ForkError && error.code === code;
}

function drifting(): WireRequest {
  const target = [{ role: "user" as const, text: "sent" }];
  const messages = new Proxy(target, {
    get(object, property, receiver) {
      if (property === "0") return { role: "user" as const, text: "re-rendered" };
      return Reflect.get(object, property, receiver);
    },
  });
  return { system: SYSTEM, tools: [], messages };
}

const APPEND_DEFECTS: readonly {
  readonly row: string;
  readonly code: ForkErrorCode;
  readonly run: (seed: WireFork) => unknown;
}[] = [
  {
    row: "an earlier message rewritten after the seed",
    code: "message-hash-drift",
    run: seed => {
      const asked = appendAsk(seed, "Judge this unit.");
      (asked.messages[0] as { text: string }).text = "mutated after seeding";
      return appendVerdict(asked, VERDICT);
    },
  },
  {
    row: "a system grown by one extra word",
    code: "system-hash-drift",
    run: seed => appendVerdict({ ...seed, system: `${seed.system} extra` }, VERDICT),
  },
  {
    row: "a tool list grown by one extra tool",
    code: "tools-hash-drift",
    run: seed => appendVerdict({ ...seed, tools: [...seed.tools, tool("expand")] }, VERDICT),
  },
  {
    row: "a second assistant turn through appendVerdict",
    code: "role-conflict",
    run: seed => appendVerdict(seed, VERDICT),
  },
  {
    row: "a second assistant turn through appendMessage",
    code: "role-conflict",
    run: seed => appendMessage(seed, { role: "assistant", text: "second answer" }),
  },
];

test("a defective fork is refused with its own typed code, and the refusal changes nothing", () => {
  for (const { row, code, run } of APPEND_DEFECTS) {
    const seed = seeded();
    const before = [...seed.messageHashes];
    assert.throws(() => run(seed), forkError(code), `row: ${row} — expected ${code}`);
    assert.equal(seed.messages.length, 4, `row: ${row} — a refusal appends nothing`);
    assert.deepEqual(seed.messageHashes, before, `row: ${row} — a refusal rewrites no prefix hash`);
    assert.equal(seed.messages[0]?.text, "Read src/example.ts",
      `row: ${row} — the defect must not reach the seed fork`);
    assert.equal(appendAsk(seed, "probe").messages.length, 5,
      `row: ${row} — the seed fork still appends after the refusal`);
  }
  assert.throws(() => seedFork(drifting()), forkError("seed-hash-mismatch"),
    "row: a copy that re-renders one message — expected seed-hash-mismatch");
});

const LEGAL_GROWTH: readonly {
  readonly row: string;
  readonly seed: "assistant" | "user";
  readonly steps: readonly ("ask" | "verdict" | "userMessage")[];
}[] = [
  { row: "an ask after the user's last turn", seed: "user", steps: ["ask", "verdict", "ask"] },
  { row: "a second ask with no answer between", seed: "assistant", steps: ["ask", "ask"] },
  { row: "a user message after a user ask", seed: "assistant", steps: ["ask", "userMessage"] },
  { row: "a verdict after an ask that follows a verdict", seed: "assistant",
    steps: ["ask", "verdict", "ask", "verdict"] },
];

const STEP_ROLE = { ask: "user", verdict: "assistant", userMessage: "user" } as const;

function grow(fork: WireFork, step: keyof typeof STEP_ROLE): WireFork {
  if (step === "ask") return appendAsk(fork, "Judge this unit.");
  if (step === "verdict") return appendVerdict(fork, VERDICT);
  return appendMessage(fork, { role: "user", text: "same role" });
}

test("user after user is legal: the judge ask appends whatever the seed's last turn was", () => {
  for (const { row, seed: kind, steps } of LEGAL_GROWTH) {
    const seed = kind === "user" ? seededOnUser() : seeded();
    const seedLength = seed.messages.length;
    let current = seed;
    for (const [index, step] of steps.entries()) {
      let next: WireFork;
      try {
        next = grow(current, step);
      } catch (error) {
        assert.fail(`row: ${row} — step ${index} (${step}) was refused: `
          + (error instanceof Error ? error.message : String(error)));
      }
      assert.equal(next.messages.length, current.messages.length + 1,
        `row: ${row} — step ${index} (${step}) appends exactly one message`);
      assert.equal(next.messages[next.messages.length - 1]?.role, STEP_ROLE[step],
        `row: ${row} — step ${index} (${step}) appends its own role`);
      current = next;
    }
    assert.equal(seed.messages.length, seedLength, `row: ${row} — the seed fork is untouched`);
    assert.equal(seedLength, 4, `row: ${row} — the seed keeps main's four messages`);
  }
});

runSuite("packages/core/test/judge-fork.test.ts");

