import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const CASES_URL = new URL('./cases.mjs', import.meta.url).href;

interface Run {
  status: number | null;
  output: string;
}

function fixture(dir: string, body: readonly string[]): string {
  const path = join(dir, 'fixture.mjs');
  writeFileSync(path, [
    `import { test, runSuite } from ${JSON.stringify(CASES_URL)};`,
    ...body,
    "runSuite('fixture');",
  ].join('\n') + '\n');
  return path;
}

function environment(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  delete env['CREMATOR_CASE_FILTER'];
  delete env['CREMATOR_CASE_TRACE'];
  return { ...env, ...extra };
}

function runFixture(path: string, extraEnv: Record<string, string> = {},
  flags: readonly string[] = []): Run {
  const result = spawnSync(process.execPath, ['--test', ...flags, path], {
    encoding: 'utf8',
    env: environment(extraEnv),
    timeout: 60_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test('ISSUE-971: the name filter runs only matching cases and names them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-cases-'));
  try {
    const path = fixture(dir, [
      "test('alpha passes', () => {});",
      "test('alpha second', () => {});",
      "test('alpha skipped', { skip: 'not now' }, () => {});",
      "test('beta fails', () => { throw new Error('beta must not run under the filter'); });",
    ]);
    const run = runFixture(path, { CREMATOR_CASE_FILTER: 'alpha' });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /case filter "alpha": ran alpha passes/u);
    assert.match(run.output, /case filter "alpha": ran alpha second/u);
    assert.match(run.output,
      /case filter "alpha": ran 2 case\(s\), skipped 1 case\(s\), 1 case\(s\) did not match/u);
    assert.doesNotMatch(run.output, /beta must not run under the filter/u,
      'the failing neighbour ran although the filter did not select it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-971: a filter that selects zero cases fails the run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-cases-'));
  try {
    const marker = join(dir, 'marks');
    const path = fixture(dir, [
      "import { appendFileSync } from 'node:fs';",
      "test('a passing case', () => { appendFileSync(process.env.MARKER, 'ran\\n'); });",
    ]);
    const run = runFixture(path, { CREMATOR_CASE_FILTER: 'no-such-case', MARKER: marker });
    assert.notEqual(run.status, 0, 'a run that selected zero cases exited zero');
    assert.match(run.output, /selected zero cases in fixture/u);
    assert.match(run.output, /no-such-case/u);
    assert.equal(existsSync(marker), false, 'a case ran although the filter selected nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-971: an unfiltered run still runs every case', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-cases-'));
  try {
    const marker = join(dir, 'marks');
    const path = fixture(dir, [
      "import { appendFileSync } from 'node:fs';",
      "test('first', () => { appendFileSync(process.env.MARKER, 'first\\n'); });",
      "test('second', () => { appendFileSync(process.env.MARKER, 'second\\n'); });",
    ]);
    const run = runFixture(path, { MARKER: marker });
    assert.equal(run.status, 0, run.output);
    assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n'), ['first', 'second']);
    assert.doesNotMatch(run.output, /case filter/u,
      'the default path printed filter lines although no filter was set');
    assert.doesNotMatch(run.output, /CASE FILTER WARNING/u,
      'the default path printed a name-pattern warning although no flag was passed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-999: --test-name-pattern throws at load and no case runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-cases-'));
  try {
    const marker = join(dir, 'marks');
    const path = fixture(dir, [
      "import { appendFileSync } from 'node:fs';",
      "test('a passing case', () => { appendFileSync(process.env.MARKER, 'ran\\n'); });",
    ]);
    const run = runFixture(path, { MARKER: marker }, ['--test-name-pattern=no-match']);
    assert.notEqual(run.status, 0, 'a name-pattern run that selected nothing exited zero');
    assert.match(run.output, /--test-name-pattern/u);
    assert.match(run.output, /CREMATOR_CASE_FILTER/u);
    assert.equal(existsSync(marker), false,
      'a case ran although the name pattern selects no case');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-999: each skipped case prints its name and its reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-cases-'));
  try {
    const path = fixture(dir, [
      "test('declared skip', { skip: 'waiting on the wire' }, () => {});",
      "test('runtime skip', (t) => { t.skip('no baseline root'); });",
    ]);
    const run = runFixture(path);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /skipped: declared skip: waiting on the wire/u);
    assert.match(run.output, /skipped: runtime skip: no baseline root/u);
    assert.match(run.output, /2 case\(s\) skipped/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});