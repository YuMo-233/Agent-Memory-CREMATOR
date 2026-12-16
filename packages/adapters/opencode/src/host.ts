
export interface OpencodeTokenUsage {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cache: {
    readonly read: number;
    readonly write: number;
  };
  readonly [field: string]: unknown;
}

export type OpencodeMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface OpencodeContentPart {
  readonly type: string;
  readonly [field: string]: unknown;
}

export interface OpencodeTextPart extends OpencodeContentPart {
  readonly type: 'text';
  readonly text: string;
}

export interface OpencodeReasoningPart extends OpencodeContentPart {
  readonly type: 'reasoning';
  readonly text: string;
}

export interface OpencodeMediaSource {
  readonly type: string;
  readonly url?: string;
  readonly [field: string]: unknown;
}

export interface OpencodeMediaAsset {
  readonly source: OpencodeMediaSource;
  readonly [field: string]: unknown;
}

export interface OpencodeMediaPart extends OpencodeContentPart {
  readonly type: 'media';
  readonly media: OpencodeMediaAsset;
  readonly filename?: string;
}

export interface OpencodeToolCallPart extends OpencodeContentPart {
  readonly type: 'tool-call';
  readonly id: string;
  readonly name: string;
  readonly namespace?: string;
  readonly input: unknown;
}

export interface OpencodeToolContentText {
  readonly type: 'text';
  readonly text: string;
}

export interface OpencodeToolContentFile {
  readonly type: 'file';
  readonly uri: string;
  readonly mime: string;
  readonly name?: string;
}

export type OpencodeToolContent = OpencodeToolContentText | OpencodeToolContentFile;

export type OpencodeToolResultValue =
  | { readonly type: 'json'; readonly value: unknown }
  | { readonly type: 'text'; readonly value: unknown }
  | { readonly type: 'error'; readonly value: unknown }
  | { readonly type: 'content'; readonly value: readonly OpencodeToolContent[] };

export interface OpencodeToolResultPart extends OpencodeContentPart {
  readonly type: 'tool-result';
  readonly id: string;
  readonly name: string;
  readonly namespace?: string;
  readonly result: OpencodeToolResultValue;
  readonly providerExecuted?: boolean;
}

export interface OpencodeCompactionPart extends OpencodeContentPart {
  readonly type: 'compaction';
  readonly provider: string;
  readonly id?: string;
  readonly encrypted?: string;
  readonly text?: string | null;
}

export interface OpencodeEffortPart extends OpencodeContentPart {
  readonly type: 'effort';
  readonly effort?: string;
  readonly previous?: string;
}

export interface OpencodeMessage {
  readonly id?: string;
  readonly role: OpencodeMessageRole;
  content: OpencodeContentPart[];
  readonly racoonsRecordId?: string;
  readonly racoonsReceiptOf?: string;
  readonly racoonsForgottenNodeId?: string;
  readonly [field: string]: unknown;
}

export interface OpencodeSessionContext {
  readonly sessionID: string;
  readonly model?: unknown;
  readonly system?: readonly unknown[];
  messages: OpencodeMessage[];
  readonly options?: Readonly<Record<string, unknown>>;
  readonly agent?: unknown;
  tools?: Record<string, { readonly description: string;
    readonly input: Readonly<Record<string, unknown>> }>;
  readonly [field: string]: unknown;
}

export interface OpencodeCompactionContext extends OpencodeSessionContext {
  readonly result?: unknown;
}

export interface OpencodeToolContext {
  readonly sessionID: string;
  readonly agent?: string;
  readonly messageID?: string;
  readonly id?: string;
  readonly [field: string]: unknown;
}

export interface OpencodeToolResult {
  readonly output?: unknown;
  readonly content?: string | readonly OpencodeToolContent[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface OpencodeToolOptions {
  readonly codemode?: boolean;
  readonly namespace?: string;
  readonly permission?: string;
}

export interface OpencodeToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly output?: Readonly<Record<string, unknown>>;
  readonly options?: OpencodeToolOptions;
  readonly execute: (
    input: unknown, context: OpencodeToolContext,
  ) => Promise<OpencodeToolResult>;
}

export interface OpencodeToolEditor {
  add(tool: OpencodeToolDefinition): void;
}

export interface OpencodeAfterToolInput {
  readonly tool: string;
  readonly sessionID: string;
  readonly id: string;
  readonly agent?: string;
  readonly messageID?: string;
  readonly input?: unknown;
  readonly status?: 'completed' | 'error';
  result?: OpencodeToolResult;
  readonly error?: unknown;
  readonly [field: string]: unknown;
}

export type OpencodeStepRequestKind = 'main' | 'ask' | 'generate';

export interface OpencodeHostEvent {
  readonly type: string;
  readonly data?: Readonly<Record<string, unknown>> & {
    readonly requestKind?: OpencodeStepRequestKind;
    readonly request_kind?: OpencodeStepRequestKind;
  };
  readonly [field: string]: unknown;
}

export interface OpencodeGenerateInput {
  readonly sessionID: string;
  readonly prompt: string;
}

export interface OpencodeGenerateOutput {
  readonly text: string;
  readonly tokens?: unknown;
  readonly cost?: unknown;
  readonly usage?: unknown;
}

export interface OpencodeCompactInput {
  readonly sessionID: string;
  readonly id: string;
  readonly delivery: 'steer';
}

export interface OpencodeCompactOutput {
  readonly id: string;
  readonly sessionID: string;
  readonly [field: string]: unknown;
}

export interface OpencodeCommandInvocation {
  readonly sessionID: string;
  readonly prompt?: unknown;
  readonly delivery?: unknown;
  readonly [field: string]: unknown;
}

export interface OpencodeCommandDefinition {
  readonly name: string;
  readonly description?: string;
  readonly execute: (input: OpencodeCommandInvocation) => Promise<void>;
}

export interface OpencodeCommandEditor {
  add(definition: OpencodeCommandDefinition): void;
}

export interface OpencodeCommandDomain {
  transform(
    callback: (editor: OpencodeCommandEditor) => Promise<void> | void,
  ): Promise<unknown>;
}

export interface OpencodeRpcEvents {
  emit(name: string, data: Readonly<Record<string, unknown>>): Promise<void>;
}

export interface OpencodeRpcRegistration {
  readonly events?: OpencodeRpcEvents;
  dispose?(): Promise<void> | void;
}

export interface OpencodeRpcDomain {
  register(
    definition: Readonly<Record<string, unknown>>,
    handlers: Readonly<Record<string,
      (input: unknown, context: unknown) => Promise<unknown>>>,
  ): Promise<OpencodeRpcRegistration>;
}

export interface OpencodeIdleHookInput {
  readonly sessionID: string;
  readonly background?: readonly unknown[];
  readonly [field: string]: unknown;
}

export interface OpencodeModelInfo {
  readonly limit?: { readonly context?: number };
  readonly [field: string]: unknown;
}

export type OpencodeModelCatalog =
  | {
    readonly get: (providerID: string, modelID: string) => OpencodeModelInfo | undefined;
    readonly list?: () => Promise<unknown> | unknown;
  }
  | {
    readonly get?: undefined;
    readonly list: () => Promise<unknown> | unknown;
  };

export interface OpencodeLocationInfo {
  readonly directory?: string;
  readonly workspaceID?: string;
  readonly [field: string]: unknown;
}

export interface OpencodePluginContext {
  readonly options?: Readonly<Record<string, unknown>>;
  readonly location?: OpencodeLocationInfo;
  readonly session: {
    hook(
      name: 'context',
      callback: (input: OpencodeSessionContext) => Promise<void> | void,
    ): Promise<unknown>;
    hook(
      name: 'compaction',
      callback: (input: OpencodeCompactionContext) => Promise<void> | void,
    ): Promise<unknown>;
    hook(
      name: 'generate',
      callback: (input: OpencodeSessionContext) => Promise<void> | void,
    ): Promise<unknown>;
    hook(
      name: 'experimental.idle',
      callback: (input: OpencodeIdleHookInput) => Promise<void> | void,
    ): Promise<unknown>;
    generate?(
      input: OpencodeGenerateInput,
    ): Promise<OpencodeGenerateOutput>;
    compact?(
      input: OpencodeCompactInput,
    ): Promise<OpencodeCompactOutput>;
    context?(input: { readonly sessionID: string }): Promise<unknown>;
    get?(input: { readonly sessionID: string }): Promise<unknown>;
  };
  readonly tool: {
    transform(callback: (editor: OpencodeToolEditor) => Promise<void> | void): Promise<unknown>;
    hook(
      name: 'execute.after',
      callback: (input: OpencodeAfterToolInput) => Promise<void> | void,
    ): Promise<unknown>;
  };
  readonly command?: OpencodeCommandDomain;
  readonly model?: OpencodeModelCatalog;
  readonly rpc?: OpencodeRpcDomain;
  readonly event: {
    subscribe(options?: { readonly types?: readonly string[] }): AsyncIterable<OpencodeHostEvent>;
  };
}

export type OpencodeCleanup = () => Promise<void> | void;

export interface OpencodePluginDefinition {
  readonly id: string;
  readonly setup: (context: OpencodePluginContext) => Promise<OpencodeCleanup>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function opencodeIsErrorResult(part: OpencodeToolResultPart): boolean {
  if (part.result.type === 'error') return true;
  const value = part.result.value;
  return part.name === 'question'
    && isRecord(value) && value['error'] !== undefined && value['error'] !== null;
}
