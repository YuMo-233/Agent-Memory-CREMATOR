import type { RacoonsConfig } from "../config.js";
import { SealRule } from "./seal.js";
import { SupersededReadRule } from "./superseded.js";
import type { Rule, RuleContext, RulePlan } from "./types.js";

export class VerdictRule implements Rule {
  readonly id = "verdict" as const;

  plan(_context: RuleContext): RulePlan | null {
    return null;
  }
}

export function createDefaultRules(_config: RacoonsConfig): readonly Rule[] {
  return [new SealRule(), new VerdictRule(), new SupersededReadRule()];
}
