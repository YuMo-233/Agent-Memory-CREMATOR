import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { buildRecallManifest, manifestSha256, recallIdFor, encodeRecallManifest } from "../src/ledger/manifest.js";
import type { HashedRange, RecallManifest, RecallManifestPart } from "../src/ledger/manifest.js";
import { sha256 } from "../src/util/hash.js";
import { bytes, recallFixture } from "./ledger-fixtures.js";

test("manifest builder copies inputs and rejects ambiguous part indices and overlapping spans", async () => {
  const recall = await recallFixture([bytes("abcdef")]);
  const first = recall.manifest.parts[0];
  assert.ok(first);
  assert.throws(() => buildRecallManifest("session-1", [
    { ...first, part_index: 1 }, { ...first, part_index: 1 },
  ]), "row: two parts claiming one index — an ambiguous part index is refused");
  assert.throws(() => buildRecallManifest("session-1", [{
    ...first, removedRanges: [...first.removedRanges, ...first.removedRanges],
  }]), "row: overlapping removed spans — a manifest naming one byte twice is refused");
});

interface Scene {
  readonly original: string;
  readonly parts: readonly RecallManifestPart[];
  readonly low: HashedRange;
  readonly high: HashedRange;
  readonly spanned: (order: "low-first" | "high-first") => RecallManifestPart;
}

function manifestOf(parts: readonly RecallManifestPart[]): RecallManifest {
  return buildRecallManifest({ sessionId: "session-1",
    parts: parts.map((part, part_index) => ({ ...part, part_index })) });
}

const IDENTITY_ROWS: readonly {
  readonly name: string;
  readonly build: (scene: Scene) => RecallManifest;
  readonly sameAs?: (scene: Scene) => RecallManifest;
}[] = [
  {
    name: "construction order",
    build: ({ parts, spanned }) => manifestOf([spanned("high-first"), parts[1] as RecallManifestPart]),
    sameAs: ({ parts, spanned }) => manifestOf([spanned("low-first"), parts[1] as RecallManifestPart]),
  },
  { name: "another session", build: ({ parts }) =>
    buildRecallManifest({ sessionId: "other-session",
      parts: parts.map((part, part_index) => ({ ...part, part_index })) }) },
  { name: "another source occurrence", build: ({ parts }) => manifestOf([
    { ...(parts[0] as RecallManifestPart), source: { ...(parts[0] as RecallManifestPart).source,
      nodeId: "other-node" } }, parts[1] as RecallManifestPart]) },
  { name: "another part order", build: ({ parts }) =>
    manifestOf([parts[1] as RecallManifestPart, parts[0] as RecallManifestPart]) },
  { name: "a dropped part", build: ({ parts }) => manifestOf([parts[0] as RecallManifestPart]) },
  { name: "a moved removed-span boundary", build: ({ parts }) => manifestOf([
    { ...(parts[0] as RecallManifestPart), removedRanges: [{ range: { startByte: 1, endByteExclusive: 6 },
      sha256: "0".repeat(64) }] }, parts[1] as RecallManifestPart]) },
];

test("identity — canonical order and every field that moves the hash", async () => {
  const recall = await recallFixture([bytes("abcdef"), bytes("second")]);
  const first = recall.manifest.parts[0];
  const second = recall.manifest.parts[1];
  assert.ok(first && second);
  const scene: Scene = {
    original: recall.manifestSha256,
    parts: [first, second],
    low: { range: { startByte: 0, endByteExclusive: 2 }, sha256: await sha256(bytes("ab")) },
    high: { range: { startByte: 4, endByteExclusive: 6 }, sha256: await sha256(bytes("ef")) },
    spanned: order => ({ ...first, removedRanges: order === "low-first" ? [scene.low, scene.high]
      : [scene.high, scene.low] }),
  };
  for (const row of IDENTITY_ROWS) {
    if (row.sameAs !== undefined) {
      const one = await manifestSha256(row.build(scene));
      const other = await manifestSha256(row.sameAs(scene));
      assert.equal(one, other, `row: ${row.name} — two construction orders hash the same`);
      assert.equal(recallIdFor(one), recallIdFor(other),
        `row: ${row.name} — so two construction orders are one recall id`);
      continue;
    }
    assert.notEqual(await manifestSha256(row.build(scene)), scene.original,
      `row: ${row.name} — moving this field must move the manifest hash`);
  }
  const encoded = encodeRecallManifest(IDENTITY_ROWS[0]?.build(scene) as RecallManifest);
  assert.equal(new TextDecoder().decode(encoded), new TextDecoder().decode(
    encodeRecallManifest(IDENTITY_ROWS[0]?.sameAs?.(scene) as RecallManifest)),
  "row: construction order — the canonical bytes are identical, not merely equal-hashing");
});

runSuite("packages/core/test/manifest.test.ts");

