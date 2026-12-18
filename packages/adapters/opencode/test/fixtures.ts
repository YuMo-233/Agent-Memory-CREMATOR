import type {
  OpencodeContentPart, OpencodeMessage, OpencodeSessionContext, OpencodeToolResultValue,
} from '../src/host.js';

export function message(
  role: OpencodeMessage['role'], id: string | undefined,
  content: readonly OpencodeContentPart[], extra: Record<string, unknown> = {},
): OpencodeMessage {
  return {
    ...(id === undefined ? {} : { id }),
    role,
    content: [...content] as OpencodeContentPart[],
    ...extra,
  };
}

export function userMessage(id: string, content: readonly OpencodeContentPart[],
  extra: Record<string, unknown> = {}): OpencodeMessage {
  return message('user', id, content, extra);
}

export function assistantMessage(id: string, content: readonly OpencodeContentPart[],
  extra: Record<string, unknown> = {}): OpencodeMessage {
  return message('assistant', id, content, extra);
}

export function toolMessage(id: string, content: readonly OpencodeContentPart[],
  extra: Record<string, unknown> = {}): OpencodeMessage {
  return message('tool', id, content, extra);
}

export function text(value: string): OpencodeContentPart {
  return { type: 'text', text: value };
}

export function reasoning(value: string): OpencodeContentPart {
  return { type: 'reasoning', text: value,
    providerMetadata: { anthropic: { signature: 'sig_test' } } };
}

export function toolCall(
  id: string, name: string, input: Readonly<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): OpencodeContentPart {
  return { type: 'tool-call', id, name, input: { ...input }, ...extra };
}

export function toolResult(
  id: string, name: string, result: OpencodeToolResultValue,
  extra: Record<string, unknown> = {},
): OpencodeContentPart {
  return { type: 'tool-result', id, name, result, ...extra };
}

export function textResult(value: string): OpencodeToolResultValue {
  return { type: 'text', value };
}

export function jsonResult(value: unknown): OpencodeToolResultValue {
  return { type: 'json', value };
}

export function errorResult(value: string): OpencodeToolResultValue {
  return { type: 'error', value };
}

export function compactionPart(textValue: string | null = 'earlier summary'): OpencodeContentPart {
  return { type: 'compaction', provider: 'anthropic', text: textValue };
}

export function effortPart(effort = 'low'): OpencodeContentPart {
  return { type: 'effort', effort };
}

export function minimalConversation(): readonly OpencodeMessage[] {
  return [
    userMessage('msg_u1', [text('Read the note.')]),
    assistantMessage('msg_a1', [
      text('Reading NOTES.txt.'),
      toolCall('call_1', 'read', { filePath: 'NOTES.txt' }),
    ]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult('# Note\n\nbody\n'))]),
    assistantMessage('msg_a2', [text('The note says body.')]),
  ];
}

export function sessionContext(
  messages: readonly OpencodeMessage[],
  extra: Partial<OpencodeSessionContext> = {},
): OpencodeSessionContext {
  return {
    sessionID: sessionId,
    messages: [...messages] as OpencodeMessage[],
    tools: {},
    ...extra,
  };
}

export const sessionId = 'ses_test';

