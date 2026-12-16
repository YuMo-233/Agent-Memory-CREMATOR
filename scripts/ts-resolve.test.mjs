
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESOLVER = join(HERE, 'ts-resolve.mjs');

function fixtureRoot(paths) {
  const root = mkdtempSync(join(tmpdir(), 'cremator-ts-resolve-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'ts-resolve.mjs'), readFileSync(RESOLVER));
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths } }));
  return root;
}

function drive(root, specifiers) {
  const driver = join(root, 'drive.mjs');
  writeFileSync(driver, [
    "import { resolve } from './scripts/ts-resolve.mjs';",
    "const next = async (specifier) => ({ url: `dist:${specifier}`, shortCircuit: true });",
    'const out = [];',
    `for (const specifier of ${JSON.stringify(specifiers)}) {`,
    '  try {',
    '    const result = await resolve(specifier, { parentURL: import.meta.url }, next);',
    '    out.push({ specifier, url: result.url });',
    '  } catch (error) {',
    '    out.push({ specifier, error: error.message });',
    '  }',
    '}',
    'console.log(JSON.stringify(out));',
  ].join('\n') + '\n');
  const run = spawnSync(process.execPath, [driver], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('ISSUE-999: a mapped name whose source exists resolves to that source', () => {
  const root = fixtureRoot({ 'fake-pkg': ['./src/fake.ts'] });
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'fake.ts'), 'export const fake = true;\n');
    const [result] = drive(root, ['fake-pkg']);
    assert.ok(result.url.endsWith('/src/fake.ts'),
      `expected the mapped source, got ${String(result.url)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-999: a mapped name whose source is missing throws instead of using dist', () => {
  const root = fixtureRoot({ 'fake-pkg': ['./src/missing.ts'] });
  try {
    const [result] = drive(root, ['fake-pkg']);
    assert.equal(result.url, undefined,
      `a missing source target fell through to ${String(result.url)}`);
    assert.match(result.error ?? '', /fake-pkg/u);
    assert.match(result.error ?? '', /missing/u);
    assert.match(result.error ?? '', /refused/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-999: an unmapped name still falls through to the next resolver', () => {
  const root = fixtureRoot({ 'fake-pkg': ['./src/fake.ts'] });
  try {
    const [result] = drive(root, ['other-pkg']);
    assert.equal(result.url, 'dist:other-pkg');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ISSUE-999: a tsconfig without a paths table still resolves normally', () => {
  const root = fixtureRoot(undefined);
  try {
    const [result] = drive(root, ['fake-pkg']);
    assert.equal(result.error, undefined,
      `a tsconfig without paths threw: ${String(result.error)}`);
    assert.equal(result.url, 'dist:fake-pkg');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});