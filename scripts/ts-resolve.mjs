
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const TSCONFIG = join(ROOT, 'tsconfig.json');

function readPaths() {
  let raw;
  try {
    raw = readFileSync(TSCONFIG, 'utf8');
  } catch (error) {
    throw new Error(`ts-resolve: cannot read ${TSCONFIG} (${error.message}); refused to fall back to dist/`);
  }
  try {
    return JSON.parse(raw).compilerOptions?.paths ?? {};
  } catch (error) {
    throw new Error(`ts-resolve: cannot parse ${TSCONFIG} (${error.message}); refused to fall back to dist/`);
  }
}

const PATHS = readPaths();

function sourceTarget(specifier) {
  for (const [name, targets] of Object.entries(PATHS)) {
    if (name !== specifier) continue;
    for (const target of targets) {
      const candidate = join(ROOT, target);
      if (existsSync(candidate)) return pathToFileURL(candidate).href;
    }
    throw new Error(`ts-resolve: ${specifier} is mapped in ${TSCONFIG} but its source target `
      + `is missing (${targets.join(', ')}); refused to fall back to the built package`);
  }
  return undefined;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL !== undefined) {
    const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(candidate))) {
      return { url: candidate.href, shortCircuit: true };
    }
  }
  const source = sourceTarget(specifier);
  if (source !== undefined) return { url: source, shortCircuit: true };
  return nextResolve(specifier, context);
}
