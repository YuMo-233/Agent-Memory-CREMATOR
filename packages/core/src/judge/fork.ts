
import type { Sha256 } from "../types/identity.js";
import { hashMessage, hashSystem, hashTools, hashWireRequest } from "./fork-hash.js";
import type { ConversationRole, ConversationTurn } from "./assembly.js";

export {
  hashMessage, hashMessages, hashSystem, hashTools, hashWireRequest,
} from "./fork-hash.js";
export type { WireRequestFields } from "./fork-hash.js";

export type WireMessage = ConversationTurn;

export interface WireTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
  readonly [key: string]: unknown;
}

export interface WireRequest {
  readonly system: string;
  readonly tools: readonly WireTool[];
  readonly messages: readonly WireMessage[];
}

export interface WireFork {
  readonly seedHash: Sha256;
  readonly systemHash: Sha256;
  readonly toolsHash: Sha256;
  readonly system: string;
  readonly tools: readonly WireTool[];
  readonly messages: readonly WireMessage[];
  readonly messageHashes: readonly Sha256[];
}

export type ForkErrorCode =
  | "seed-hash-mismatch"
  | "system-hash-drift"
  | "tools-hash-drift"
  | "message-hash-drift"
  | "role-conflict"
  | "invalid-message";

export class ForkError extends Error {
  readonly code: ForkErrorCode;

  constructor(code: ForkErrorCode, message: string) {
    super(message);
    this.name = "ForkError";
    this.code = code;
  }
}

const MESSAGES: Readonly<Record<ForkErrorCode, string>> = {
  "seed-hash-mismatch":
    "The fork's copied-start bytes do not hash to main's last sent request.",
  "system-hash-drift": "The fork's system bytes changed after the copied start.",
  "tools-hash-drift": "The fork's tool list changed after the copied start.",
  "message-hash-drift": "A fork message changed after it was appended.",
  "role-conflict":
    "A fork refuses a second assistant turn in a row; a user ask after a user turn is legal.",
  "invalid-message": "A fork message has a known role and string text.",
};

export function forkErrorMessage(code: ForkErrorCode): string {
  return MESSAGES[code];
}

function fail(code: ForkErrorCode): never {
  throw new ForkError(code, MESSAGES[code]);
}

export function wireRequestHash(request: WireRequest): Sha256 {
  return hashWireRequest(request);
}

function deepFreeze(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  return Object.freeze(value);
}

export function seedFork(lastSentWireRequest: WireRequest): WireFork {
  const expected = hashWireRequest(lastSentWireRequest);
  const system = lastSentWireRequest.system;
  let tools: WireTool[];
  let messages: WireMessage[];
  try {
    tools = deepFreeze(structuredClone(lastSentWireRequest.tools)) as WireTool[];
    messages = structuredClone(lastSentWireRequest.messages) as WireMessage[];
  } catch {
    fail("seed-hash-mismatch");
  }
  const fork: WireFork = Object.freeze({
    seedHash: expected,
    systemHash: hashSystem(system),
    toolsHash: hashTools(tools),
    system,
    tools: Object.freeze(tools),
    messages: Object.freeze(messages),
    messageHashes: Object.freeze(messages.map(hashMessage)),
  });
  if (hashWireRequest(fork) !== expected) fail("seed-hash-mismatch");
  return fork;
}

function assertForkIntact(fork: WireFork): void {
  if (hashSystem(fork.system) !== fork.systemHash) fail("system-hash-drift");
  if (hashTools(fork.tools) !== fork.toolsHash) fail("tools-hash-drift");
  if (fork.messages.length !== fork.messageHashes.length) fail("message-hash-drift");
  for (let index = 0; index < fork.messages.length; index += 1) {
    if (hashMessage(fork.messages[index]) !== fork.messageHashes[index]) {
      fail("message-hash-drift");
    }
  }
}

const ROLES: readonly ConversationRole[] = Object.freeze(["user", "assistant", "tool"]);

function isMessage(value: unknown): value is WireMessage {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as { role?: unknown; text?: unknown };
  return typeof candidate.text === "string"
    && ROLES.includes(candidate.role as ConversationRole);
}

export function appendMessage(fork: WireFork, message: WireMessage): WireFork {
  assertForkIntact(fork);
  if (!isMessage(message)) fail("invalid-message");
  const last = fork.messages[fork.messages.length - 1];
  if (last !== undefined && last.role === message.role && message.role !== "user") {
    fail("role-conflict");
  }
  const added = structuredClone(message);
  const prefix = fork.messages.map(existing => structuredClone(existing));
  return Object.freeze({
    ...fork,
    messages: Object.freeze([...prefix, added]),
    messageHashes: Object.freeze([...fork.messageHashes, hashMessage(added)]),
  });
}

export function appendAsk(fork: WireFork, text: string): WireFork {
  return appendMessage(fork, { role: "user", text });
}

export function appendVerdict(fork: WireFork, text: string): WireFork {
  return appendMessage(fork, { role: "assistant", text });
}
