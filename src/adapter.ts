import type {
  ApplicationPort, CapabilityFlags, Clock, ColdBoundary, Disposable, EngineInput, EngineResult,
  ForgetRequest, LedgerSourceReader, RecallId, RecallRecord, ToolSpec,
} from '@cremator/core';
import { createDshCapabilities } from './capabilities.js';
import type { DshTranscriptItem } from './envelope.js';
import { decideForget, forgetAnswer, forgetNotDurable, forgetUnavailable } from './forget-tool.js';
import type { DshForgetDecision, DshForgetValue } from './forget-tool.js';
import type { DshRevertSession } from './revert.js';
import { createDshTools, registerDshTools } from './tools.js';
import type { DshToolHost } from './tools.js';

export interface DshEngine {
  process(input: EngineInput): Promise<EngineResult>;
  recall(id: RecallId, options?: { readonly reader?: LedgerSourceReader }): Promise<RecallRecord>;
}

export interface DshAdapterPort extends ApplicationPort {
  transcript(): readonly DshTranscriptItem[];
  setColdBoundary(boundary: ColdBoundary): void;
  recallReader?(): LedgerSourceReader | null;
}

export interface DshAdapterOptions {
  readonly engine: DshEngine;
  readonly port: DshAdapterPort;
  readonly clock: Clock;
  readonly revert?: DshRevertSession;
  readonly tools?: DshToolHost;
  readonly onForget?: (decision: Extract<DshForgetDecision, { status: 'scheduled' }>) => void;
}

export interface DshAdapter {
  readonly capabilities: CapabilityFlags;
  onPreStep(eventId: string): Promise<EngineResult>;
  onResume(eventId: string): Promise<EngineResult>;
  onIdlePastTtl(eventId: string): Promise<EngineResult>;
  onModelSwitch(eventId: string): Promise<EngineResult>;
  recall(id: RecallId): Promise<RecallRecord>;
  forget(request: ForgetRequest): Promise<DshForgetValue>;
  toolSpecs(): readonly ToolSpec[];
  registerTools?(): Disposable;
}

export function createDshAdapter(options: DshAdapterOptions): DshAdapter {
  const { engine, port, clock } = options;
  const capabilities = createDshCapabilities(options.revert !== undefined);
  const queue = options.onForget;
  const forgetSource = queue === undefined || capabilities.revertHistory !== true
    ? undefined
    : async (request: ForgetRequest): Promise<DshForgetValue> => {
      const snapshot = await port.snapshot();
      const decision = decideForget({
        snapshot, sessionId: snapshot.sessionId, request,
        live: port.transcript(),
      });
      if (decision.status === 'scheduled') {
        try { queue(decision); }
        catch { return forgetAnswer(forgetNotDurable()); }
      }
      return forgetAnswer(decision);
    };
  const recallFromSource = (id: RecallId): Promise<RecallRecord> => {
    const reader = port.recallReader?.() ?? null;
    return reader === null ? engine.recall(id) : engine.recall(id, { reader });
  };
  const tools = createDshTools({ recall: id => recallFromSource(id),
    ...(forgetSource === undefined ? {} : { forget: forgetSource }) });
  const host = options.tools;
  const atRest = (eventId: string, reason: Extract<EngineInput, { kind: 'at-rest' }>['reason']) =>
    engine.process({ kind: 'at-rest', eventId, reason });
  const cold = (eventId: string, kind: ColdBoundary['kind']) => {
    port.setColdBoundary({ kind, observedAtMs: clock.nowMs() });
    return atRest(eventId, kind);
  };
  return {
    capabilities,
    onPreStep: eventId => atRest(eventId, 'step'),
    onResume: eventId => cold(eventId, 'resume'),
    onIdlePastTtl: eventId => cold(eventId, 'idle-past-ttl'),
    onModelSwitch: eventId => cold(eventId, 'model-switch'),
    recall: id => recallFromSource(id),
    forget: async request => {
      if (forgetSource === undefined) {
        return forgetUnavailable();
      }
      return forgetSource(request);
    },
    toolSpecs: () => tools.map(tool => tool.spec),
    ...(host === undefined ? {} : { registerTools: () => registerDshTools(host, tools) }),
  };
}
