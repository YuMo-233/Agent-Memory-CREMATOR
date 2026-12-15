import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import { renderRecords } from "../src/guard/render.js";
import type { Note } from "../src/rules/types.js";
import { encode } from "./guard-fixtures.js";


const note: Note = { id: "receipt", kind: "receipt", removalId: "r", unitId: "u",
  path: "src/example.ts", ranges: [{ startLine: 2, endLineInclusive: 4 }], label: "auth retry" };
const assets = { path: "src/example.ts", ranges: note.ranges, label: "auth retry",
  recallId: "recall:example" };

const CASES: readonly {
  readonly name: string;
  readonly run: () => void;
}[] = [
  {
    name: "a receipt record renders its archived recall id",
    run: () => {
      const records = renderRecords([note], { negative: new Map(), receipt: new Map([[note.id, assets]]) });
      assert.deepEqual(records[0]?.bytes,
        encode("[not retained] src/example.ts lines 2–4 — about: auth retry · necromancy recall:example"),
        "row: a receipt record renders its archived recall id — the line names the archive the ledger holds");
    },
  },
  {
    name: "a receipt whose label drifted from its note is refused",
    run: () => {
      assert.throws(() => renderRecords([note], { negative: new Map(),
        receipt: new Map([[note.id, { ...assets, label: "other" }]]) }),
      "row: a receipt whose label drifted from its note is refused — the assets and the note describe one receipt");
    },
  },
  {
    name: "a receipt whose ranges drifted from its note is refused",
    run: () => {
      assert.throws(() => renderRecords([note], { negative: new Map(),
        receipt: new Map([[note.id, { ...assets, ranges: [] }]]) }),
      "row: a receipt whose ranges drifted from its note is refused — the assets and the note describe one receipt");
    },
  },
];

test("record rendering — one row per rendered kind and drift rule", () => {
  for (const row of CASES) row.run();
});

runSuite("packages/core/test/render.test.ts");