import type { DedupeClasses } from "./prune/dedupe/types.js";

export interface Thresholds {
  readonly capBytes: number;
  readonly capHeadBytes: number | null;
  readonly episodeNoNewPathSteps: number | null;
  readonly sealMaxLatencyTurns: 0 | 1;
}

export interface FreshZoneConfig {
  readonly maxNodes: number | null;
  readonly maxBytes: number | null;
}

export type AnchorMode = "off" | "on";

export type ProtocolEnforcement = "record-only" | "apply";

export interface ProtocolConfig {
  readonly barBytes: number;
  readonly minCutFreedBytes: number;
  readonly enforcement?: ProtocolEnforcement;
  readonly dedupe?: DedupeConfig;
}

export interface DedupeConfig {
  readonly classes?: DedupeClasses;
}

export type PruneAskGrammar = "3option" | "nokeepall";

export type PrunePlanGrammar = PruneAskGrammar | "jsonl-20-nokeepall";

export type PruneAskScope = "results" | "expanded";

export type PruneAskTurns = "single" | "per-kind";

export interface RacoonsConfig {
  readonly thresholds: Thresholds;
  readonly freshZone: FreshZoneConfig;
  readonly sealMode: "append" | "replace";
  readonly protocol: ProtocolConfig;
  readonly floorBytes?: number;
  readonly pruneAskGrammar?: PrunePlanGrammar;
  readonly pruneAskScope?: PruneAskScope;
  readonly pruneAskTurns?: PruneAskTurns;
  readonly windowlessT1BarTokens?: number;
  readonly windowlessEscalationTokens?: number;
}

export const DEFAULT_FLOOR_BYTES = 512;

export const FLOOR_BYTES_BY_MODEL: Readonly<Record<string, number>> = Object.freeze({
  "deepseek-v4-pro": 768,
  "deepseek-v4.1-flash-1017": 1280,
  "gpt-6-astra": 256,
  "claude-opus-5.5": 512,
  "claude-sonnet-5.5": 512,
  "glm-5.3": 256,
  "gemini-4-argon": 512,
  "grok-4.7": 256,
  "kimi-k3.1-pro": 256,
  "qwen3.8-max-prime": 256,
});

export function floorForModel(model: string | null | undefined): number {
  if (typeof model !== "string" || !Object.hasOwn(FLOOR_BYTES_BY_MODEL, model)) {
    return DEFAULT_FLOOR_BYTES;
  }
  return FLOOR_BYTES_BY_MODEL[model] ?? DEFAULT_FLOOR_BYTES;
}

export const DEFAULT_CONFIG: RacoonsConfig = {
  thresholds: {
    capBytes: 8 * 1024,
    capHeadBytes: null,
    episodeNoNewPathSteps: null,
    sealMaxLatencyTurns: 1,
  },
  freshZone: {
    maxNodes: null,
    maxBytes: null,
  },
  sealMode: "append",
  floorBytes: DEFAULT_FLOOR_BYTES,
  pruneAskGrammar: "nokeepall",
  pruneAskScope: "results",
  pruneAskTurns: "single",
  windowlessT1BarTokens: 100_000,
  windowlessEscalationTokens: 160_000,
  protocol: {
    barBytes: 512,
    minCutFreedBytes: 4096,
    enforcement: "apply",
  },
};

export function validateConfig(config: unknown): string[] {
  if (!isRecord(config)) return ["config must be an object."];
  const problems: string[] = [];
  const thresholds = config["thresholds"];
  if (!isRecord(thresholds)) {
    problems.push("thresholds must be an object.");
  } else {
    checkCount(problems, "thresholds.episodeNoNewPathSteps", thresholds["episodeNoNewPathSteps"], true);
    if (thresholds["sealMaxLatencyTurns"] !== 0 && thresholds["sealMaxLatencyTurns"] !== 1) {
      problems.push("thresholds.sealMaxLatencyTurns must be 0 or 1.");
    }
  }

  const freshZone = config["freshZone"];
  if (!isRecord(freshZone)) {
    problems.push("freshZone must be an object.");
  } else {
    checkCount(problems, "freshZone.maxNodes", freshZone["maxNodes"], true);
    checkCount(problems, "freshZone.maxBytes", freshZone["maxBytes"], true);
  }
  if (config["sealMode"] !== "append" && config["sealMode"] !== "replace") {
    problems.push('sealMode must be "append" or "replace".');
  }
  if (config["floorBytes"] !== undefined) {
    checkPositiveCount(problems, "floorBytes", config["floorBytes"]);
  }
  if (config["windowlessT1BarTokens"] !== undefined) {
    checkPositiveCount(problems, "windowlessT1BarTokens", config["windowlessT1BarTokens"]);
  }
  if (config["windowlessEscalationTokens"] !== undefined) {
    checkCount(problems, "windowlessEscalationTokens", config["windowlessEscalationTokens"], false);
  }
  if (config["pruneAskGrammar"] !== undefined) {
    const grammar = config["pruneAskGrammar"];
    if (grammar !== "3option" && grammar !== "nokeepall"
      && grammar !== "jsonl-20-nokeepall") {
      problems.push('pruneAskGrammar must be "3option", "nokeepall" or '
        + '"jsonl-20-nokeepall" when declared.');
    }
  }
  if (config["pruneAskScope"] !== undefined) {
    const scope = config["pruneAskScope"];
    if (scope !== "results" && scope !== "expanded") {
      problems.push('pruneAskScope must be "results" or "expanded" when declared.');
    }
  }
  if (config["pruneAskTurns"] !== undefined) {
    const turns = config["pruneAskTurns"];
    if (turns !== "single" && turns !== "per-kind") {
      problems.push('pruneAskTurns must be "single" or "per-kind" when declared.');
    } else if (turns === "per-kind") {
      const declaredScope = config["pruneAskScope"];
      if (declaredScope !== undefined && declaredScope !== "expanded") {
        problems.push('pruneAskTurns "per-kind" requires pruneAskScope "expanded" '
          + "when the scope is declared; an absent scope is resolved by the mount.");
      }
    }
  }
  const protocol = config["protocol"];
  if (!isRecord(protocol)) {
    problems.push("protocol must be an object.");
  } else {
    checkCount(problems, "protocol.barBytes", protocol["barBytes"], false);
    checkCount(problems, "protocol.minCutFreedBytes", protocol["minCutFreedBytes"], false);
    const enforcement = protocol["enforcement"];
    if (enforcement !== undefined && enforcement !== "record-only" && enforcement !== "apply") {
      problems.push('protocol.enforcement must be "record-only" or "apply" when declared.');
    }
    checkDedupe(problems, protocol["dedupe"]);
  }
  return problems;
}

function checkDedupe(problems: string[], value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    problems.push("protocol.dedupe must be an object.");
    return;
  }
  const classes = value["classes"];
  if (classes === undefined) return;
  if (!isRecord(classes)) {
    problems.push("protocol.dedupe.classes must be an object.");
    return;
  }
  for (const [name, flag] of Object.entries(classes)) {
    if (name !== "supersededByReread" && name !== "callEcho") {
      problems.push(`protocol.dedupe.classes.${name} is not a class this build ships.`);
      continue;
    }
    if (typeof flag !== "boolean") {
      problems.push(`protocol.dedupe.classes.${name} must be a boolean.`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkCount(
  problems: string[],
  name: string,
  value: unknown,
  nullable: boolean,
): void {
  if (nullable && value === null) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    problems.push(`${name} must be a non-negative safe integer${nullable ? " or null" : ""}.`);
  }
}

function checkPositiveCount(problems: string[], name: string, value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    problems.push(`${name} must be a positive safe integer.`);
  }
}
