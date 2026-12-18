
import { runSuite, test } from '../test/support/cases.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = [
  { dir: '.', name: 'cremator-dsh' },
  { dir: 'packages/core', name: '@cremator/core' },
  { dir: 'packages/adapters/opencode', name: 'cremator-opencode' },
];
const REPO = 'https://github.com/zman406986/Agent-Memory-CREMATOR';
const NODE_RANGE = '>=22.16.0 <23.0.0 || >=24.0.0';
const DSH_PACKAGE = '@deepseek-ai/dsh';
const ADAPTERS = PACKAGES.filter(({ dir }) => dir === '.' || dir.startsWith('packages/adapters/'));

function manifest(dir) {
  return JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'));
}

function lockPackages() {
  return JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')).packages;
}

function lockKey(dir) {
  return dir === '.' ? '' : dir;
}

function collectSources(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSources(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function commentSpans(source) {
  const spans = [];
  for (const match of source.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu)) {
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

function hostImports(source) {
  const comments = commentSpans(source);
  const found = [];
  for (const match of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/gu)) {
    const specifier = match[1];
    if (specifier !== DSH_PACKAGE && !specifier.startsWith(`${DSH_PACKAGE}/`)) continue;
    const at = match.index;
    if (comments.some(([start, end]) => at >= start && at < end)) continue;
    const lineStart = source.lastIndexOf('\n', at) + 1;
    const lineEnd = source.indexOf('\n', at);
    found.push(source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim());
  }
  return found;
}

const HOST_VERSION_PATTERN =
  /\b(?:dsh_?version|host_?version|DSH_VERSION|compare_?versions|semver)\b|(?:[<>]=?|[!=]=)\s*['"]\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?['"]|['"]\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?['"]\s*(?:[<>]=?|[!=]=)/giu;

function hostVersionOffenders(source) {
  const comments = commentSpans(source);
  const found = [];
  const seen = new Set();
  for (const match of source.matchAll(HOST_VERSION_PATTERN)) {
    const at = match.index;
    if (comments.some(([start, end]) => at >= start && at < end)) continue;
    const lineStart = source.lastIndexOf('\n', at) + 1;
    const lineEnd = source.indexOf('\n', at);
    const line = source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim();
    if (seen.has(line)) continue;
    seen.add(line);
    found.push(line);
  }
  return found;
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/u.exec(value);
  assert.ok(match, `unparseable version ${value}`);
  return match.slice(1).map(Number);
}

function compareTriples(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function satisfies(version, range) {
  const target = parseVersion(version);
  return range.split('||').some((alternative) => alternative.trim().split(/\s+/u).every((token) => {
    const match = /^(>=|<)(.+)$/u.exec(token);
    assert.ok(match, `unparseable comparator ${token}`);
    const bound = parseVersion(match[2]);
    return match[1] === '>=' ? compareTriples(target, bound) >= 0 : compareTriples(target, bound) < 0;
  }));
}

test('every publishable manifest names the repository, homepage, bugs and author', () => {
  const locked = lockPackages();
  for (const { dir, name } of PACKAGES) {
    const pkg = manifest(dir);
    assert.equal(pkg.name, name);
    assert.equal(pkg.private, false, `${name} is not publishable`);
    assert.deepEqual(pkg.repository, {
      type: 'git',
      url: `git+${REPO}.git`,
      directory: dir,
    }, `${name} repository metadata drifted`);
    assert.equal(pkg.homepage, `${REPO}#readme`, `${name} homepage drifted`);
    assert.equal(pkg.bugs?.url, `${REPO}/issues`, `${name} bugs URL drifted`);
    assert.equal(pkg.author?.url, 'https://github.com/zman406986', `${name} author drifted`);
    const lockedEntry = locked[lockKey(dir)];
    assert.ok(lockedEntry, `package-lock.json has no workspace entry for ${name} (${dir})`);
    assert.equal(lockedEntry.version, pkg.version,
      `package-lock.json records ${name} version ${lockedEntry.version}, but ${dir}/package.json declares ${pkg.version}`);
  }
});

test('the Node range excludes every 23.x', () => {
  for (const { dir, name } of PACKAGES) {
    assert.equal(manifest(dir).engines?.node, NODE_RANGE, `${name} engines.node drifted`);
  }
  assert.equal(NODE_RANGE, '>=22.16.0 <23.0.0 || >=24.0.0',
    'the declared floor must contain DatabaseSync.prototype.isTransaction');
  assert.ok(satisfies('22.16.0', NODE_RANGE));
  assert.ok(satisfies('22.15.9', NODE_RANGE) === false);
  assert.ok(satisfies('22.12.9', NODE_RANGE) === false);
  assert.ok(satisfies('23.0.0', NODE_RANGE) === false);
  assert.ok(satisfies('23.1.0', NODE_RANGE) === false);
  assert.ok(satisfies('23.3.9', NODE_RANGE) === false);
  assert.ok(satisfies('23.4.0', NODE_RANGE) === false);
  assert.ok(satisfies('24.0.0', NODE_RANGE));
});

test('source maps are off in every build config, and src is not in files', () => {
  for (const { dir, name } of PACKAGES) {
    const config = JSON.parse(readFileSync(join(ROOT, dir, 'tsconfig.build.json'), 'utf8'));
    assert.equal(config.compilerOptions.sourceMap, false, `${name} emits source maps`);
    assert.equal(config.compilerOptions.declarationMap, false, `${name} emits declaration maps`);
    const files = manifest(dir).files;
    assert.ok(!files.includes('src'), `${name} ships src without a reader for it`);
  }
  const sources = collectSources(join(ROOT, 'src'));
  assert.ok(sources.length > 0, 'scan found no source files; a scan over nothing proves nothing');
  const offenders = [];
  for (const file of sources) {
    for (const line of hostImports(readFileSync(file, 'utf8'))) {
      offenders.push(`${relative(ROOT, file)}: ${line}`);
    }
  }
  assert.deepEqual(offenders, [],
    'no source file may import @deepseek-ai/dsh, `import type` included: the host SDK is only an '
    + 'optional peer of the root manifest, so a type-only import is still a shipped dependency edge');
});

test('every adapter core range admits no older core, and the lock agrees with its manifest', () => {
  const { version } = manifest('packages/core');
  const locked = lockPackages();
  for (const { dir, name } of ADAPTERS) {
    const range = manifest(dir).dependencies['@cremator/core'];
    const floor = /^\^(\d+\.\d+\.\d+)$/u.exec(range);
    assert.ok(floor, `${name} declares an unparseable core range: ${range}`);
    assert.ok(compareTriples(parseVersion(floor[1]), parseVersion(version)) >= 0,
      `${name} admits a core older than the shipped ${version}: ${range}`);
    const lockedRange = locked[lockKey(dir)]?.dependencies?.['@cremator/core'];
    assert.equal(lockedRange, range,
      `package-lock.json and ${dir}/package.json disagree on the @cremator/core range: lock "${lockedRange}", manifest "${range}"`);
  }
});

test('the adapter never refuses a host by dsh version', () => {
  const root = manifest('.');
  assert.equal('dsh' in (root.engines ?? {}), false,
    'the root manifest declares engines.dsh, which makes dsh refuse a host outside the range');
  const range = root.peerDependencies?.[DSH_PACKAGE];
  assert.equal(range, '>=0.0.0-0', 'the @deepseek-ai/dsh peer range must stay open');
  assert.ok(!range.includes('<'),
    'an upper bound on the @deepseek-ai/dsh peer range is the refusal the owner forbids');
  assert.equal(root.peerDependenciesMeta?.[DSH_PACKAGE]?.optional, true,
    'the @deepseek-ai/dsh peer must stay optional');
  const sources = collectSources(join(ROOT, 'src'));
  assert.ok(sources.length > 0, 'scan found no source files; a scan over nothing proves nothing');
  const offenders = [];
  for (const file of sources) {
    for (const line of hostVersionOffenders(readFileSync(file, 'utf8'))) {
      offenders.push(`${relative(ROOT, file)}: ${line}`);
    }
  }
  assert.deepEqual(offenders, [],
    'no adapter source may compare a dsh host version: behavior selects on probed capabilities, '
    + 'never a version number');
});

runSuite("scripts/package-metadata.test.mjs");

