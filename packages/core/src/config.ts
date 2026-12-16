import type { DedupeClasses } from "./prune/dedupe/types.js";

export interface Thresholds {
  /**
   * Accepted and ignored. ADR-0014 (2026-10-23) scrapped the entry-time cap:
   * nothing reads these fields. They stay in the type and in `DEFAULT_CONFIG`
   * so an old config file that names them still loads and mounts; validation
   * never rejects their values.
   */
  readonly capBytes: number;
  /** Accepted and ignored; see `capBytes` (ADR-0014, 2026-10-23). */
  readonly capHeadBytes: number | null;
  readonly episodeNoNewPathSteps: number | null;
  readonly sealMaxLatencyTurns: 0 | 1;
}

export interface FreshZoneConfig {
  readonly maxNodes: number | null;
  readonly maxBytes: number | null;
}

/**
 * The two arms a host config row may name for the retired anchor A/B switch.
 * The arm belonged to the removed judge pass; an entry checkpoint renders its
 * anchors unconditionally (ADR-0028), so a mount accepts the key and reads
 * nothing from it. The type stays exported because the host-facing config row
 * still declares it, and a config file must never crash a mount.
 */
export type AnchorMode = "off" | "on";

/**
 * What the engine does with a settled verdict batch. `apply` plans the revert;
 * only the exact value `record-only` takes the agent's answers and applies
 * nothing. Enforcement defaults to `apply` for configs that omit the field:
 * the owner accepted the measured precision (spike-008 §5) as good enough to
 * ship and adopted no numeric bar (owner ruling 2026-10-23).
 */
export type ProtocolEnforcement = "record-only" | "apply";

/**
 * The verdict protocol's tuning values. PRD §3.7 and H-011 keep every number
 * here as configuration: defaults are provisional until measurement lands them.
 */
export interface ProtocolConfig {
  /** Size at or above which a processing unit must receive a verdict. */
  readonly barBytes: number;
  /** Smallest freed-byte payoff a revert cut must reach to be worth applying. */
  readonly minCutFreedBytes: number;
  /**
   * Enforcement mode. Absent means `apply`: the safe-for-progress value.
   * `record-only` is the opt-out and must be written explicitly.
   */
  readonly enforcement?: ProtocolEnforcement;
  /**
   * The superseded-read dedupe pass's per-class switches (ADR-0037 decision 6;
   * ISSUE-145). Absent means every class is off, which is the shipped state: a
   * config that omits this key plans exactly the prune it planned before the
   * pass existed. No class ships on by default, and class 4 is out of this
   * record's scope entirely.
   */
  readonly dedupe?: DedupeConfig;
}

/** The dedupe pass's switches; `classes` is the only knob it reads. */
export interface DedupeConfig {
  /** Per-class switch; absent or false plans nothing for that class. */
  readonly classes?: DedupeClasses;
}

/**
 * The bulk prune ask's answer grammar. `nokeepall` is the shipped default
 * (ADR-0056): it offers only `forgetall` and `keeplines`, and a whole unit is
 * kept as a `keeplines` over its whole range with summary `None`. `3option`,
 * the original contract byte for byte, stays selectable by name.
 */
export type PruneAskGrammar = "3option" | "nokeepall";

/**
 * The grammar a prune plan's label carries (ISSUE-522). The bulk grammars above
 * plus the table message's own two-verdict spelling, `jsonl-20-nokeepall`: an
 * adapter whose table prompt IS that message labels its plan with it, so the
 * label names the grammar the ask actually stated. It is a label, not a new
 * answer shape — `isTwoVerdictGrammar` decides the gate for every spelling.
 */
export type PrunePlanGrammar = PruneAskGrammar | "jsonl-20-nokeepall";

/**
 * What the table ask covers (ADR-0079). `results` is the shipped scope: one
 * table over tool results only, which is today's ask byte for byte. `expanded`
 * additionally offers tool-call arguments, resendable assistant reasoning and
 * checkpoint cards as
 * rows. Absent means `results`. This build resolves and carries the key, and
 * nothing reads it yet, so no row or ask byte moves.
 */
export type PruneAskScope = "results" | "expanded";

/**
 * How one bulk pass lays its rows out across sends (ADR-0081). `single` is the
 * shipped one-table-one-turn ask, byte for byte. `per-kind` grows ONE fork in
 * three turns — tool results, then reasoning, then arguments — each turn's text
 * being the shipped `jsonl-20-nokeepall` message over that turn's own rows.
 * Absent resolves to `single` — the product default everywhere (owner ruling,
 * 2026-11-30: "one turn be default"); see `DEFAULT_CONFIG` and the mount's
 * resolver. `per-kind`
 * needs the expanded scope and a two-verdict grammar; a lane that declares it
 * with either absent kind of support is refused by name.
 */
export type PruneAskTurns = "single" | "per-kind";

export interface RacoonsConfig {
  readonly thresholds: Thresholds;
  readonly freshZone: FreshZoneConfig;
  readonly sealMode: "append" | "replace";
  readonly protocol: ProtocolConfig;
  /**
   * The size floor in bytes (ADR-0020 Decision 3): a tool result under it lands
   * whole and is never a candidate. Absent means `DEFAULT_CONFIG.floorBytes`;
   * a per-model table (`floorForModel`) overrides it where the mount sees the
   * model id. It is not `protocol.barBytes`, which keeps the bulk-pass job.
   */
  readonly floorBytes?: number;
  /**
   * The bulk prune ask's answer grammar. Absent is `nokeepall`, the shipped
   * default (ADR-0056): it offers only `forgetall` and `keeplines`, and a whole
   * unit is kept as a `keeplines` over its whole range with summary `None`.
   * `3option`, the original contract byte for byte, stays selectable by name.
   * `jsonl-20-nokeepall` is accepted too (ISSUE-522): it is the entry message's
   * spelling of the same two-verdict contract, so a host that names it gets the
   * entry asset and the two-verdict gate.
   */
  readonly pruneAskGrammar?: PrunePlanGrammar;
  /**
   * The table's unit scope (ADR-0079). Absent is `results`, the shipped ask:
   * tool results only. `expanded` admits tool-call arguments, resendable
   * assistant reasoning as tableable, withheld units. The mount reads the key;
   * core itself plans every unit a caller hands it, and a withheld unit never
   * enters a removal lane.
   */
  readonly pruneAskScope?: PruneAskScope;
  /**
   * The bulk ask's turn layout (ADR-0081). `single` is the shipped ask: one
   * user turn, one answer. `per-kind` keeps one fork and sends three turns —
   * tool results, reasoning, arguments — each with the shipped
   * `jsonl-20-nokeepall` message over that turn's rows, global indices, the end
   * anchor on the last turn, and one correction after the final answer. Absent
   * resolves to `single`, the product default everywhere (owner ruling,
   * 2026-11-30: "one turn be default"). The product default pair
   * (`results` + `single`) is byte-identical either way; a results-only pass
   * under `per-kind` composes exactly one turn.
   */
  readonly pruneAskTurns?: PruneAskTurns;
  /**
   * ADR-0130: the tier-1 bar a pass measures growth against while the host
   * window is unknown, in tokens. Absent is `DEFAULT_CONFIG.windowlessT1BarTokens`
   * (100,000). It stands in only while no window resolves; a known window keeps
   * half of itself, and an explicit bar still wins.
   */
  readonly windowlessT1BarTokens?: number;
  /**
   * ADR-0130: the post-pass reading, in tokens, at or over which the fold is
   * armed while the host window is unknown. Absent is
   * `DEFAULT_CONFIG.windowlessEscalationTokens` (160,000). A known window reads
   * the configured tier-2 post-pass ratio instead.
   */
  readonly windowlessEscalationTokens?: number;
}

/** The default size floor: the calibration note's average of its nine rows. */
export const DEFAULT_FLOOR_BYTES = 512;

/**
 * Per-model size floors, in bytes (authority:
 * `docs/research/floor-calibration-2026-10-26.md` §6).
 */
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

/**
 * The size floor for one model id: the table's exact entry, else the default
 * (authority: `docs/research/floor-calibration-2026-10-26.md` §6).
 */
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
  // ADR-0020 Decision 3: the measured default, not a provisional guess
  // (`docs/research/floor-calibration-2026-10-26.md` §6).
  floorBytes: DEFAULT_FLOOR_BYTES,
  // ADR-0056: the bulk prune ask ships the two-option contract; `3option` stays
  // selectable by name.
  pruneAskGrammar: "nokeepall",
  // ADR-0079: the table still covers tool results only. `expanded` is the
  // opt-in groundwork; nothing reads it in this build.
  pruneAskScope: "results",
  // Owner ruling 2026-11-30 ("one turn be default"): the product default is the
  // one-turn layout, byte for byte today's message. ADR-0081's `per-kind` stays
  // an option; a declared `per-kind` needs the expanded scope.
  pruneAskTurns: "single",
  // Owner ruling 2026-12-08 (ADR-0130): a pass with no window is measured
  // against these two numbers — "by default t1 at 100k and escalate at 160k".
  windowlessT1BarTokens: 100_000,
  windowlessEscalationTokens: 160_000,
  // Provisional (H-011): measurement sets these.
  protocol: {
    // Owner ruling 2026-11-08 (ADR-0051): the eligibility floor is 512 bytes;
    // the 8,192-byte minimum is removed.
    barBytes: 512,
    minCutFreedBytes: 4096,
    // Owner ruling 2026-10-23: measured precision accepted, no numeric bar
    // adopted; a wired verdict source applies by default (ADR-0008).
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
    // ADR-0014 (2026-10-23): the entry-time cap is scrapped. `capBytes` and
    // `capHeadBytes` are accepted-and-ignored, not validated: an old config file
    // naming them must never crash a mount, and no value of theirs has meaning.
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
  // ADR-0020 Decision 3: the size floor is optional (the default is 512) but a
  // declared value must be a positive integer; zero would floor nothing.
  if (config["floorBytes"] !== undefined) {
    checkPositiveCount(problems, "floorBytes", config["floorBytes"]);
  }
  // ADR-0130 (ISSUE-1332): the two unknown-window numbers are optional (absent
  // is the shipped default), but a declared one must be a token count: a zero
  // tier-1 bar fires tier 1 at the first reading, and a fractional or non-finite
  // value is not a reading at all.
  if (config["windowlessT1BarTokens"] !== undefined) {
    checkPositiveCount(problems, "windowlessT1BarTokens", config["windowlessT1BarTokens"]);
  }
  if (config["windowlessEscalationTokens"] !== undefined) {
    checkCount(problems, "windowlessEscalationTokens", config["windowlessEscalationTokens"], false);
  }
  // The bulk ask's grammar is optional (absent is `nokeepall`, the shipped
  // default in `DEFAULT_CONFIG`); a declared value must be one this build can
  // render and read. `jsonl-20-nokeepall` names the table asset for the same
  // two-verdict contract (ISSUE-522).
  if (config["pruneAskGrammar"] !== undefined) {
    const grammar = config["pruneAskGrammar"];
    if (grammar !== "3option" && grammar !== "nokeepall"
      && grammar !== "jsonl-20-nokeepall") {
      problems.push('pruneAskGrammar must be "3option", "nokeepall" or '
        + '"jsonl-20-nokeepall" when declared.');
    }
  }
  // ADR-0079: the table's scope is optional (absent is `results`); a declared
  // value must be one this build names. A typo is refused by name rather than
  // silently keeping today's scope under a row that says it widened.
  if (config["pruneAskScope"] !== undefined) {
    const scope = config["pruneAskScope"];
    if (scope !== "results" && scope !== "expanded") {
      problems.push('pruneAskScope must be "results" or "expanded" when declared.');
    }
  }
  // ADR-0081: the turn layout is optional (absent is the product default
  // `single`, owner ruling 2026-11-30). A declared value must be one this build
  // names. `per-kind` needs the expanded scope because a results-only table has
  // one kind and one turn. Only a DECLARED scope is judged here: an absent scope
  // is resolved by the mount (`src/plugin.ts`: `results` in single-tier mode,
  // `expanded` in tiered mode), and `tieredCompaction` is not a core config key,
  // so this validator cannot know which default applies (ISSUE-1006).
  if (config["pruneAskTurns"] !== undefined) {
    const turns = config["pruneAskTurns"];
    if (turns !== "single" && turns !== "per-kind") {
      problems.push('pruneAskTurns must be "single" or "per-kind" when declared.');
    } else if (turns === "per-kind") {
      // A declared scope must be expanded; absence belongs to the mount's
      // resolver, which knows the mode. Refusing absence here would contradict
      // the mount's resolved config whenever tiering is on (ISSUE-1006).
      const declaredScope = config["pruneAskScope"];
      if (declaredScope !== undefined && declaredScope !== "expanded") {
        problems.push('pruneAskTurns "per-kind" requires pruneAskScope "expanded" '
          + "when the scope is declared; an absent scope is resolved by the mount.");
      }
    }
  }
  // Optional with a default: absent is valid, a declared value must be a count.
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

/**
 * The dedupe switches (ADR-0037 decision 6; ISSUE-145; ISSUE-151). Absent is
 * every class off, which is the shipped state and why no default is written into
 * `DEFAULT_CONFIG`. A declared class must be a boolean, and a class this build
 * does not ship is refused BY NAME: a switch that silently plans nothing would
 * read as "on" in a launch row while removing nothing.
 *
 * This build ships class 2 (`supersededByReread`) and class 1's exact-echo
 * subset (`callEcho`). Class 3 and class 4 are declared in the type for later
 * phases and are refused here until each one's probe closes.
 */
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

/** A limit of zero would advertise a label the agent cannot write. */
function checkPositiveCount(problems: string[], name: string, value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    problems.push(`${name} must be a positive safe integer.`);
  }
}
