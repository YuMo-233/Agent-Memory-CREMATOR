import type { DshMountSession } from './plugin.js';

export interface JudgeRoute {
  readonly provider: string;
  readonly model: string;
}

export type JudgeRouteField = 'provider' | 'model';

export class JudgeRouteError extends Error {
  readonly code = 'invalid-route-field';
  readonly field: JudgeRouteField;

  constructor(field: JudgeRouteField) {
    super(`the ask's ${field} is not a string`);
    this.name = 'JudgeRouteError';
    this.field = field;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeJudgeRoute(value: unknown): JudgeRoute | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new JudgeRouteError('provider');
  for (const field of ['provider', 'model'] as const) {
    if (typeof value[field] !== 'string') throw new JudgeRouteError(field);
  }
  const provider = (value['provider'] as string).trim();
  const model = (value['model'] as string).trim();
  return provider === '' || model === '' ? null : { provider, model };
}

export function judgeRouteOf(host: DshMountSession | null | undefined,
  fallback?: JudgeRoute): JudgeRoute | null {
  if (fallback !== undefined) return normalizeJudgeRoute(fallback);
  const header = typeof host?.requestHeader === 'function' ? host.requestHeader() : undefined;
  const config = isRecord(header) && isRecord(header['config']) ? header['config'] : null;
  if (config === null) return null;
  const provider = typeof config['provider'] === 'string' ? config['provider'] : null;
  const model = typeof config['model'] === 'string' ? config['model'] : null;
  return provider === null || model === null || provider.trim() === '' || model.trim() === ''
    ? null : { provider: provider.trim(), model: model.trim() };
}
