
export const CANONICAL_ACTION_KEYS = ["keepall", "keeplines", "forgetall", "forgetlines"] as const;

export type CanonicalActionKey = (typeof CANONICAL_ACTION_KEYS)[number];

export function normalizeActionKey(raw: string): CanonicalActionKey | null {
  if (typeof raw !== "string") return null;
  const lower = raw.toLowerCase();
  const singular = lower.endsWith("s") ? lower.slice(0, -1) : lower;
  switch (singular) {
    case "keepall": return "keepall";
    case "keepline": return "keeplines";
    case "forgetall": return "forgetall";
    case "forgetline": return "forgetlines";
    default: return null;
  }
}
