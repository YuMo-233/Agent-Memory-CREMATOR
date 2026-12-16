
import type { Sha256 } from "../types/identity.js";
import { canonicalManifestBytes } from "../util/bytes.js";
import { sha256Sync } from "../util/hash.js";

export interface WireRequestFields {
  readonly system: string;
  readonly tools: readonly unknown[];
  readonly messages: readonly unknown[];
}

export function hashWireRequest(fields: WireRequestFields): Sha256 {
  return sha256Sync(canonicalManifestBytes({
    system: fields.system,
    tools: fields.tools,
    messages: fields.messages,
  }));
}

export function hashSystem(system: string): Sha256 {
  return sha256Sync(canonicalManifestBytes(system));
}

export function hashTools(tools: readonly unknown[]): Sha256 {
  return sha256Sync(canonicalManifestBytes(tools));
}

export function hashMessage(message: unknown): Sha256 {
  return sha256Sync(canonicalManifestBytes(message));
}

export function hashMessages(messages: readonly unknown[]): readonly Sha256[] {
  return messages.map(message => hashMessage(message));
}
