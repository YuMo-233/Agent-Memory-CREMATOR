#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, posix, relative, sep } from 'node:path';
import { init, parse } from 'es-module-lexer';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_SRC = join(ROOT, 'packages', 'core', 'src');

const ALWAYS_ALLOWED = new Set(['node:crypto', 'crypto']);

const SCOPED_ALLOWED = new Map([
  ['ledger/', new Set(['node:sqlite', 'node:fs', 'node:fs/promises', 'node:path', 'node:os'])],
]);

const FORBIDDEN = [
  /^@deepseek-ai\//,
  /^dsh(-|$)/,
  /^@racoons\/adapter/,
  /^cremator-dsh$/,
  /^node:http/,
  /^node:https/,
  /^node:net/,
  /^node:tls/,
  /^node:dgram/,
  /^node:child_process/,
  /^undici$/,
  /^axios$/,
  /^openai$/,
  /^@anthropic/,
  /^(node:)?worker_threads$/,
];

const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

await init();

export function specifiers(source) {
  const text = source.replace(/^\uFEFF/, '');
  const [imports] = parse(text);
  const specs = [];
  const covered = new Set();
  let unverifiable = 0;
  for (const entry of imports) {
    if (entry.type === 'import-meta') continue;
    if (typeof entry.specifier !== 'string') {
      unverifiable += 1;
      continue;
    }
    covered.add(entry.start);
    specs.push(entry.specifier);
  }

  REQUIRE_RE.lastIndex = 0;
  let m;
  while ((m = REQUIRE_RE.exec(text)) !== null) {
    const specStart = m.index + m[0].indexOf(m[1]);
    if (covered.has(specStart)) continue;
    specs.push(m[1]);
  }

  return { specs, unverifiable };
}

function leavesRoot(relToCore, spec) {
  const target = posix.normalize(posix.join(posix.dirname(relToCore), spec));
  return target === '..' || target.startsWith('../');
}

export function judge(relToCore, source) {
  const out = [];
  let scanned;
  try {
    scanned = specifiers(source);
  } catch (error) {
    out.push(`${relToCore}: cannot parse for import extraction (${error.message}); cannot verify`);
    return out;
  }

  if (scanned.unverifiable > 0) {
    out.push(`${relToCore}: dynamic import with a non-literal specifier cannot be verified`);
  }

  for (const spec of scanned.specs) {
    if (spec.startsWith('.')) {
      if (leavesRoot(relToCore, spec)) {
        out.push(`${relToCore}: relative import "${spec}" leaves packages/core/src`);
      }
      continue;
    }

    const forbidden = FORBIDDEN.find((re) => re.test(spec));
    if (forbidden) {
      out.push(`${relToCore}: forbidden import "${spec}"`);
      continue;
    }

    if (ALWAYS_ALLOWED.has(spec)) continue;

    const scope = [...SCOPED_ALLOWED.entries()].find(([prefix]) => relToCore.startsWith(prefix));
    if (scope && scope[1].has(spec)) continue;

    if (spec.startsWith('node:')) {
      out.push(`${relToCore}: builtin "${spec}" not allowed at this path`);
    } else {
      out.push(`${relToCore}: bare package import "${spec}" not allowed in core`);
    }
  }
  return out;
}

async function collect(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collect(full)));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

export async function scan(dir = CORE_SRC) {
  const files = await collect(dir);
  if (files.length === 0) {
    console.error('purity: no source files found under packages/core/src. Cannot verify.');
    return null;
  }

  const violations = [];
  for (const file of files) {
    const relToCore = relative(dir, file).split(sep).join('/');
    violations.push(...judge(relToCore, await readFile(file, 'utf8')));
  }
  return { count: files.length, violations };
}

const SELF = fileURLToPath(import.meta.url);
function isSelf(argvPath) {
  if (argvPath === undefined) return false;
  try {
    return realpathSync(argvPath) === realpathSync(SELF);
  } catch {
    return false;
  }
}

if (isSelf(process.argv[1])) {
  const result = await scan(process.argv[2] ?? CORE_SRC);
  if (result === null) process.exit(1);

  if (result.violations.length > 0) {
    console.error(`purity: ${result.violations.length} violation(s)\n`);
    for (const v of result.violations) console.error(`  ${v}`);
    process.exit(1);
  }

  console.log(`purity: ${result.count} core files clean`);
}
