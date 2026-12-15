
import type { KeptLineSpan } from "./types.js";

export type EntryAnswer =
  | { readonly action: "keepall" }
  | {
    readonly action: "keeplines";
    readonly ranges: readonly KeptLineSpan[];
    readonly summary: string;
  }
  | {
    readonly action: "forgetlines";
    readonly ranges: readonly KeptLineSpan[];
    readonly summary: string;
  }
  | { readonly action: "forgetall"; readonly summary: string };
