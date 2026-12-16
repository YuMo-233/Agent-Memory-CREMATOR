import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOST_POINT_CAP_NUMERATOR = 6666;
export const HOST_POINT_CAP_DENOMINATOR = 10_000;

export type CompactionBuffer =
  | { readonly kind: 'percent'; readonly percent: number }
  | { readonly kind: 'tokens'; readonly tokens: number };

export interface ParsedCompactionConfig {
  readonly buffer: CompactionBuffer | null;
  readonly auto: boolean;
  readonly autoDeclared: boolean;
}

export interface ResolvedHostCompaction {
  readonly buffer: CompactionBuffer | null;
  readonly auto: boolean;
  readonly source: string;
}

export interface ResolvedHostPoint {
  readonly pointTokens: number | null;
  readonly auto: boolean;
  readonly source: string;
}

export interface HostConfigLookup {
  readonly directory: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readText?: (path: string) => string | null;
}

const PERCENT_PATTERN = /^([1-9]\d?(?:\.\d+)?)%$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stripJsonc(text: string): string {
  text = text.replace(/^\uFEFF/u, '');
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      i += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(text.length, i + 2);
      continue;
    }
    out += char;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/gu, '$1');
}

function bufferOf(value: unknown): CompactionBuffer | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0
      ? { kind: 'tokens', tokens: value } : null;
  }
  if (typeof value !== 'string') return null;
  const match = PERCENT_PATTERN.exec(value);
  if (match === null) return null;
  const percent = Number(match[1]);
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) return null;
  return { kind: 'percent', percent };
}

export function parseHostCompactionConfig(text: string): ParsedCompactionConfig | null {
  let root: unknown;
  try {
    root = JSON.parse(stripJsonc(text));
  } catch {
    return null;
  }
  if (!isRecord(root)) return null;
  const compaction = root['compaction'];
  if (compaction === undefined) return { buffer: null, auto: true, autoDeclared: false };
  if (!isRecord(compaction)) return { buffer: null, auto: true, autoDeclared: false };
  const auto = typeof compaction['auto'] === 'boolean' ? compaction['auto'] : true;
  return {
    buffer: bufferOf(compaction['buffer']),
    auto,
    autoDeclared: typeof compaction['auto'] === 'boolean',
  };
}

interface ConfigCandidate {
  readonly path: string;
}

function configCandidates(input: HostConfigLookup): ConfigCandidate[] {
  const env = input.env ?? {};
  const candidates: ConfigCandidate[] = [];
  const xdg = env['XDG_CONFIG_HOME'];
  const home = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  const globalDir = xdg !== undefined && xdg.length > 0 ? join(xdg, 'opencode')
    : home.length > 0 ? join(home, '.config', 'opencode') : null;
  if (globalDir !== null) {
    candidates.push({ path: join(globalDir, 'opencode.json') });
    candidates.push({ path: join(globalDir, 'opencode.jsonc') });
  }
  const explicit = env['OPENCODE_CONFIG'];
  if (explicit !== undefined && explicit.length > 0) candidates.push({ path: explicit });
  if (input.directory !== null && input.directory.length > 0) {
    candidates.push({ path: join(input.directory, 'opencode.jsonc') });
    candidates.push({ path: join(input.directory, 'opencode.json') });
  }
  const customDir = env['OPENCODE_CONFIG_DIR'];
  if (customDir !== undefined && customDir.length > 0) {
    candidates.push({ path: join(customDir, 'opencode.jsonc') });
    candidates.push({ path: join(customDir, 'opencode.json') });
  }
  return candidates;
}

function defaultReadText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function resolveHostCompactionConfig(input: HostConfigLookup): ResolvedHostCompaction {
  const readText = input.readText ?? defaultReadText;
  let auto = true;
  let buffer: CompactionBuffer | null = null;
  let source = 'none';
  for (const candidate of configCandidates(input)) {
    const text = readText(candidate.path);
    if (text === null) continue;
    const parsed = parseHostCompactionConfig(text);
    if (parsed === null) continue;
    if (parsed.autoDeclared) auto = parsed.auto;
    if (parsed.buffer !== null) {
      buffer = parsed.buffer;
      source = candidate.path;
    }
  }
  return { buffer, auto, source };
}

export function hostPointTokensOf(
  windowTokens: number, buffer: CompactionBuffer | null,
): number | null {
  if (!Number.isSafeInteger(windowTokens) || windowTokens < 1) {
    throw new Error('cremator: windowTokens must be a positive safe integer');
  }
  if (buffer === null) return null;
  const reserve = buffer.kind === 'percent'
    ? Math.ceil(windowTokens * buffer.percent / 100)
    : buffer.tokens;
  const point = windowTokens - reserve;
  return point > 0 ? point : null;
}

export function capTokensFromHostPoint(
  windowTokens: number, pointTokens: number | null,
): number {
  if (!Number.isSafeInteger(windowTokens) || windowTokens < 1) {
    throw new Error('cremator: windowTokens must be a positive safe integer');
  }
  const fallback = Math.floor(
    windowTokens * HOST_POINT_CAP_NUMERATOR / HOST_POINT_CAP_DENOMINATOR);
  const cap = pointTokens !== null && pointTokens < fallback ? pointTokens : fallback;
  return Math.min(windowTokens, Math.max(1, cap));
}

export function resolveHostPoint(
  input: HostConfigLookup & { readonly windowTokens: number },
): ResolvedHostPoint {
  const resolved = resolveHostCompactionConfig(input);
  return {
    pointTokens: hostPointTokensOf(input.windowTokens, resolved.buffer),
    auto: resolved.auto,
    source: resolved.source,
  };
}
