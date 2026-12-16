
export interface ToolDefinitionLike {
  readonly name: string;
  readonly deferLoading?: boolean;
  readonly [key: string]: unknown;
}

export interface ToolUpdateLike {
  readonly messageId: string;
  readonly additions: readonly ToolDefinitionLike[];
}

export interface ToolHistoryShape {
  readonly tools: readonly ToolDefinitionLike[];
  readonly updates: readonly ToolUpdateLike[];
}

export interface PrefixToolHistorySession {
  toolHistory?(): ToolHistoryShape | undefined;
  eventAt?(seq: number): unknown;
  deriveEventMessage?(event: unknown): unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function prefixToolHistory(
  session: PrefixToolHistorySession,
  prefixSeqs: readonly number[],
): ToolHistoryShape | undefined {
  const history = session.toolHistory?.();
  if (history === undefined) return undefined;

  const members = new Set<string>();
  for (const seq of prefixSeqs) {
    const event = session.eventAt?.(seq);
    const message = session.deriveEventMessage?.(event);
    if (!isRecord(message) || message['role'] !== 'developer') continue;
    if (typeof message['id'] === 'string') members.add(message['id']);
  }

  const updates = history.updates.filter(u => members.has(u.messageId));

  const declaredNames = new Set(history.tools.map(t => t.name));
  const projectedBaseline: ToolDefinitionLike[] = [...history.tools];
  for (const update of history.updates) {
    for (const tool of update.additions) {
      if (declaredNames.has(tool.name)) continue;
      declaredNames.add(tool.name);
      projectedBaseline.push({ ...tool, deferLoading: true });
    }
  }

  return {
    tools: projectedBaseline,
    updates,
  };
}
