
export type ConversationRole = "user" | "assistant" | "tool";

export interface ConversationTurn {
  readonly role: ConversationRole;
  readonly text: string;
}

export const TURN_SEPARATOR = "\n\n";

export function renderHistory(turns: readonly ConversationTurn[]): string {
  return turns.map((turn) => turn.text).join(TURN_SEPARATOR);
}
