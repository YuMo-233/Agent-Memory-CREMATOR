import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import {
  BACKUP_SUFFIX, SETUP_BLOCK_END, SETUP_BLOCK_START, SETUP_HELP, SETUP_REFUSAL,
  discoverProfiles, resolveHarnessHome, runSetup,
} from '../src/setup.js';
import { CREMATOR_ROW_NAME, buildPresetOverride } from '../src/setup-preset.js';
import { PROVIDES_COMPACTION_SERVICE } from '../src/compaction-service.js';
import { exitCodeFor, parseArgs } from '../src/setup-cli.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BASE_PRESET = `- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
`;

const NO_NATIVE_PRESET = `- insert:
    - id: preset-minimal
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: minimal
        plugins:
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
            config:
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
`;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'cremator-setup-test-'));
}

function writeProfile(home: string, name: string, manifest: {
  bundles: readonly string[]; dependencies?: Record<string, string>;
}, patch?: string): string {
  const dir = join(home, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    dependencies: manifest.dependencies ?? {}, dsh: { profile: { bundles: manifest.bundles } },
  }, null, 2));
  if (patch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), patch);
  return dir;
}

function installWebBundle(home: string, presetText: string,
  presetFile = 'standard.patch.yml'): string {
  const dir = join(home, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-web-app');
  mkdirSync(join(dir, 'presets'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app',
    dsh: { bundle: { patch: ['./cordis.patch.yml', `./presets/${presetFile}`] } } }, null, 2));
  writeFileSync(join(dir, 'presets', presetFile), presetText);
  return dir;
}

const ENABLED = { providesCompactionService: true } as const;

function spawnSetupCli(args: readonly string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings',
    '--import', pathToFileURL(join(ROOT, 'scripts', 'ts-resolve-hooks.mjs')).href,
    join(ROOT, 'src', 'setup-cli.ts'), ...args], { encoding: 'utf8' });
}

test('ADR-0083: the harness home resolves like dsh does', () => {
  assert.equal(resolveHarnessHome({ DSH_HOME: 'C:/custom/dsh' }, 'C:/Users/x'),
    resolve('C:/custom/dsh'));
  assert.equal(resolveHarnessHome({}, 'C:/Users/x'), join('C:/Users/x', '.dsh'));
  assert.equal(resolveHarnessHome({ DSH_HOME: '   ' }, 'C:/Users/x'), join('C:/Users/x', '.dsh'));
  assert.equal(resolveHarnessHome({ DSH_HOME: '~/home-dsh' }, 'C:/Users/x'),
    join('C:/Users/x', 'home-dsh'));
  assert.equal(resolveHarnessHome({ DSH_HOME: 'relative-dsh' }, 'C:/Users/x'),
    resolve('relative-dsh'), 'a relative DSH_HOME resolves against the cwd, as dsh reads it');
});

test('ADR-0083: a dry run writes nothing and reports the plan', () => {
  const home = scratch();
  try {
    const dir = writeProfile(home, 'headless', {
      bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] }, '# mine\n[]\n');
    const before = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    const result = runSetup({ dshHome: home, ...ENABLED });
    assert.equal(result.status, 'done');
    assert.equal(result.wrote, 0);
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), before,
      'the profile config is untouched');
    assert.equal(existsSync(join(dir, `cordis.patch.yml${BACKUP_SUFFIX}`)), false,
      'a dry run creates no backup');
    assert.ok(result.profiles[0]?.notes.some(note => /turn off compaction-basic/u.test(note)));
    assert.equal(result.profiles[0]?.files[0]?.action, 'update');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: the base shape turns the native rows off, backs up once and is idempotent', () => {
  const home = scratch();
  try {
    const dir = writeProfile(home, 'headless', {
      bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] }, '# mine\n[]\n');
    const original = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    const first = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(first.wrote, 1);
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    assert.ok(text.includes(SETUP_BLOCK_START) && text.includes(SETUP_BLOCK_END));
    assert.match(text, /- id: compaction-basic\n  name: '@deepseek-ai\/dsh-compaction-basic'\n  disabled: true/u);
    assert.match(text, /- id: tool-result-pruner\n  name: '@deepseek-ai\/dsh-compaction-tool-result-pruner'\n  disabled: true/u);
    assert.ok(text.startsWith('# mine\n'), 'the user bytes before the block are preserved');
    assert.equal(text.includes('[]'), false,
      'the empty flow sequence is replaced: a block sequence cannot follow it');
    assert.equal(text.includes('command-compact'), false,
      'command-compact is left enabled and is never mentioned');
    const backup = join(dir, `cordis.patch.yml${BACKUP_SUFFIX}`);
    assert.equal(readFileSync(backup, 'utf8'), original, 'the backup is the pre-change file');
    const again = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(again.profiles[0]?.files[0]?.action, 'unchanged');
    assert.equal(again.wrote, 0, 'a second run changes nothing');
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), text);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: a dependency-only install inserts the plugin row and the client probe', () => {
  const home = scratch();
  try {
    const dir = writeProfile(home, 'headless', {
      bundles: ['@deepseek-ai/dsh-base'],
      dependencies: { 'cremator-dsh': 'link:../x' } }, '[]\n');
    runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    assert.match(text, /- insert:\n {4}- id: cremator-compaction\n {6}name: 'cremator-dsh\/compaction'/u);
    assert.match(text, /- id: cremator\n {6}name: 'cremator-dsh\/plugin'/u);
    assert.match(text, /- id: cremator-client\n {6}name: 'cremator-dsh'/u);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: rows that already say disabled need no change, and a conflicting row refuses', () => {
  const home = scratch();
  try {
    const satisfied = writeProfile(home, 'done', {
      bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] },
    "- id: compaction-basic\n  disabled: true\n- id: tool-result-pruner\n  disabled: true\n"
    + "- insert:\n    - id: cremator-compaction\n      name: 'cremator-dsh/compaction'\n");
    const before = readFileSync(join(satisfied, 'cordis.patch.yml'), 'utf8');
    const unchanged = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(unchanged.profiles[0]?.files[0]?.action, 'unchanged');
    assert.equal(readFileSync(join(satisfied, 'cordis.patch.yml'), 'utf8'), before);
    const conflicting = writeProfile(home, 'conflict', {
      bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] },
    '- id: compaction-basic\n  config:\n    thresholdRatio: 0.7\n');
    const conflictBefore = readFileSync(join(conflicting, 'cordis.patch.yml'), 'utf8');
    const result = runSetup({ dshHome: home, profiles: ['conflict'], ...ENABLED, dryRun: false });
    assert.equal(result.profiles[0]?.files[0]?.action, 'refused');
    assert.equal(readFileSync(join(conflicting, 'cordis.patch.yml'), 'utf8'), conflictBefore,
      'a conflicting user row is reported, never overwritten');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: the web shape reaches inside each preset and keeps the rest of the preset', () => {
  const home = scratch();
  try {
    installWebBundle(home, BASE_PRESET);
    const dir = writeProfile(home, 'web', {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'cremator-dsh'] },
    '# user layer\n- id: ui-theme\n  config:\n    preference: dark\n');
    const result = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(result.wrote, 1);
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    assert.ok(text.startsWith('# user layer\n'), 'the user rows stay first');
    assert.match(text, /- id: preset-standard\n  name: '@deepseek-ai\/dsh-agent-preset'\n  config:\n    id: standard\n    order: 1\n/u);
    assert.match(text, /- id: compaction-basic\n {12}disabled: true\n {12}name: '@deepseek-ai\/dsh-compaction-basic'/u);
    assert.match(text, /- id: tool-result-pruner\n {12}disabled: true\n {12}name: '@deepseek-ai\/dsh-compaction-tool-result-pruner'/u);
    assert.match(text, /- id: cremator-compaction\n {12}# takes the compaction slot from the native rows above\n {12}name: 'cremator-dsh\/compaction'/u);
    assert.match(text, /- id: command-compact\n {12}name: '@deepseek-ai\/dsh-command-compact'/u);
    assert.ok(text.includes("name: '@deepseek-ai/dsh-persona'"), 'other preset plugins survive');
    assert.equal(text.includes('- insert:'), false,
      'a bundle install needs no root insert row');
    const again = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(again.profiles[0]?.files[0]?.action, 'unchanged');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: a web dependency-only install inserts the plugin mount row at the root', () => {
  const home = scratch();
  try {
    installWebBundle(home, BASE_PRESET);
    const dir = writeProfile(home, 'web', {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      dependencies: { 'cremator-dsh': 'link:../x' } }, '[]\n');
    const result = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(result.wrote, 1);
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    const lines = text.split(/\r?\n/u);
    const at = lines.indexOf('- insert:');
    assert.notEqual(at, -1, 'the root insert is written');
    const root: string[] = [];
    for (let index = at + 1; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      if (line !== '' && !/^\s/u.test(line)) break;
      root.push(line);
    }
    assert.deepEqual(root, [
      '    - id: cremator', "      name: 'cremator-dsh/plugin'",
      '    - id: cremator-client', "      name: 'cremator-dsh'",
    ], 'the root carries the mount row and the client probe, never the slot row');
    assert.match(text, /- id: cremator-compaction\n {12}# takes the compaction slot from the native rows above\n {12}name: 'cremator-dsh\/compaction'/u);
    const again = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(again.profiles[0]?.files[0]?.action, 'unchanged');
    assert.equal(again.wrote, 0, 'a second run changes nothing');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: a re-run after a dsh update regenerates the preset override', () => {
  const home = scratch();
  try {
    const webDir = installWebBundle(home, BASE_PRESET);
    const dir = writeProfile(home, 'web', {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'cremator-dsh'] }, '[]\n');
    runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    writeFileSync(join(webDir, 'presets', 'standard.patch.yml'),
      BASE_PRESET.replace('          - id: persona\n            name: \'@deepseek-ai/dsh-persona\'',
        '          - id: persona\n            name: \'@deepseek-ai/dsh-persona\'\n'
        + '          - id: new-plugin\n            name: \'@deepseek-ai/dsh-new-plugin\''));
    const result = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(result.wrote, 1, 'the changed declaration is regenerated');
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    assert.ok(text.includes("name: '@deepseek-ai/dsh-new-plugin'"),
      'the override carries the updated preset');
    assert.equal(text.match(/- id: preset-standard/gu)?.length, 1, 'one override, not a duplicate');
    assert.equal(readFileSync(join(dir, `cordis.patch.yml${BACKUP_SUFFIX}`), 'utf8'), '[]\n',
      'the backup stays the first pre-change copy');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: a preset with no native rows is skipped, and a user override refuses', () => {
  const home = scratch();
  try {
    installWebBundle(home, NO_NATIVE_PRESET, 'minimal.patch.yml');
    const dir = writeProfile(home, 'web', {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'cremator-dsh'] }, '[]\n');
    const skipped = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(skipped.profiles[0]?.files[0]?.action, 'unchanged');
    assert.ok(skipped.profiles[0]?.notes.some(note => /no native compaction row/u.test(note)));
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), '[]\n');
    installWebBundle(home, BASE_PRESET);
    writeFileSync(join(dir, 'cordis.patch.yml'),
      "- id: preset-standard\n  config:\n    id: standard\n    plugins: []\n");
    const before = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
    const refused = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(refused.profiles[0]?.files[0]?.action, 'refused');
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: the command refuses, in one sentence, until the package provides the service', () => {
  const home = scratch();
  try {
    const dir = writeProfile(home, 'headless', {
      bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] }, '[]\n');
    const result = runSetup({ dshHome: home });
    assert.equal(result.status, 'refused');
    assert.equal(result.sentence, SETUP_REFUSAL);
    assert.equal(result.sentence?.match(/\./gu)?.length, 1, 'one sentence');
    assert.equal(result.wrote, 0);
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), '[]\n');
    assert.equal(existsSync(join(dir, `cordis.patch.yml${BACKUP_SUFFIX}`)), false);
    const forcedWrite = runSetup({ dshHome: home, dryRun: false });
    assert.equal(forcedWrite.status, 'refused');
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), '[]\n');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: an absent package is refused by name, and credentials are never touched', () => {
  const home = scratch();
  try {
    const dir = writeProfile(home, 'headless', { bundles: ['@deepseek-ai/dsh-base'] }, '[]\n');
    const credentials = join(home, '.credentials.yaml');
    writeFileSync(credentials, 'apiKey: do-not-read\n');
    const result = runSetup({ dshHome: home, ...ENABLED, dryRun: false });
    assert.equal(result.profiles[0]?.files.length, 0);
    assert.ok(result.profiles[0]?.notes.some(note => /is not installed in this profile/u.test(note)));
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), '[]\n');
    assert.equal(readFileSync(credentials, 'utf8'), 'apiKey: do-not-read\n');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: profiles are discovered under the harness home only', () => {
  const home = scratch();
  try {
    writeProfile(home, 'one', { bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] });
    writeProfile(home, 'two', { bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] });
    mkdirSync(join(home, 'profiles', 'node_modules'), { recursive: true });
    const found = discoverProfiles(home).map(dir => dir.split(/[\\/]/u).pop());
    assert.deepEqual(found, ['one', 'two']);
    const named = runSetup({ dshHome: home, profiles: ['missing'], ...ENABLED });
    assert.equal(named.profiles[0]?.profile, 'missing',
      'a named profile is reported even when it is missing');
    assert.equal(named.status, 'error');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ISSUE-1138: --dsh-home rejects a following flag as a missing directory', () => {
  const refused = spawnSetupCli(['--dsh-home', '--write']);
  assert.equal(refused.status, 1, 'a dash-led value is a usage error, not a harness home');
  assert.match(refused.stderr, /--dsh-home needs a directory/u);
  assert.ok(refused.stderr.includes(SETUP_HELP), 'the usage error carries the help');
  const home = scratch();
  try {
    const parsed = parseArgs(['--dsh-home', home, '--write']);
    assert.equal(parsed.error, null);
    assert.equal(parsed.options.dshHome, home);
    assert.equal(parsed.options.dryRun, false, '--write stays a flag beside the directory');
    assert.equal(runSetup({ ...parsed.options, providesCompactionService: true }).home, home,
      'the parsed directory reaches runSetup unchanged');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ISSUE-1139: a named profile that is missing or unreadable fails the run', () => {
  const home = scratch();
  try {
    writeProfile(home, 'broken', { bundles: ['@deepseek-ai/dsh-base', 'cremator-dsh'] });
    writeFileSync(join(home, 'profiles', 'broken', 'package.json'), '{ this is not json');
    const missing = runSetup({ dshHome: home, profiles: ['typo'], ...ENABLED });
    assert.equal(missing.status, 'error', 'a named profile that is not there is an error');
    assert.equal(missing.profiles[0]?.profile, 'typo');
    assert.ok(missing.profiles[0]?.notes.some(note => /was not found/u.test(note)));
    const unreadable = runSetup({ dshHome: home, profiles: ['broken'], ...ENABLED, dryRun: false });
    assert.equal(unreadable.status, 'error',
      'a named profile whose manifest cannot be read is an error');
    assert.equal(unreadable.profiles[0]?.profile, 'broken');
    assert.ok(unreadable.profiles[0]?.notes.some(note => /cannot read .*package\.json/u.test(note)),
      'the read error is stated');
    assert.equal(readFileSync(join(home, 'profiles', 'broken', 'package.json'), 'utf8'),
      '{ this is not json', 'the unreadable manifest is not replaced');
    assert.equal(unreadable.wrote, 0);
    const discovered = runSetup({ dshHome: home, ...ENABLED });
    assert.equal(discovered.status, 'done', 'an unreadable auto-discovered profile is not fatal');
    assert.ok(discovered.profiles.some(profile => profile.profile === 'broken'
      && profile.notes.some(note => /no readable package.json in this profile; skipped/u.test(note))));
    assert.equal(exitCodeFor(missing), 1, 'the CLI exits 1 for a named profile it did not find');
    assert.equal(exitCodeFor(unreadable), 1, 'the CLI exits 1 for a named profile it could not read');
    assert.equal(exitCodeFor(discovered), 0, 'a discovered unreadable profile stays exit 0');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ADR-0083: an unexpected preset shape is a named refusal, never a guessed edit', () => {
  assert.equal(buildPresetOverride('[]\n').status, 'error');
  assert.equal(buildPresetOverride('- insert:\n    - id: not-a-preset\n      config: {}\n').status,
    'error');
  const noGroup = BASE_PRESET.replace(/ {10}- id: compaction\n/u, '          - id: other\n');
  const edit = buildPresetOverride(noGroup);
  assert.equal(edit.status, 'skip');
});

test('ISSUE-959: every cremator-dsh subpath a setup row names is exported and loads', async () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    exports?: Record<string, unknown>;
  };
  const names = new Set<string>();
  const edit = buildPresetOverride(BASE_PRESET);
  assert.equal(edit.status, 'ok');
  if (edit.status === 'ok') {
    for (const line of edit.override.lines) {
      const match = /^\s*name:\s*'([^']+)'\s*$/u.exec(line);
      if (match?.[1] !== undefined) names.add(match[1]);
    }
  }
  const home = scratch();
  try {
    const dir = writeProfile(home, 'headless', {
      bundles: ['@deepseek-ai/dsh-base'],
      dependencies: { 'cremator-dsh': 'link:../x' } }, '[]\n');
    assert.equal(runSetup({ dshHome: home, ...ENABLED, dryRun: false }).wrote, 1);
    for (const match of readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
      .matchAll(/name:\s*'([^']+)'/gu)) names.add(match[1] ?? '');
  } finally { rmSync(home, { recursive: true, force: true }); }
  const owned = [...names].filter(name => name === 'cremator-dsh'
    || name.startsWith('cremator-dsh/'));
  assert.ok(owned.includes('cremator-dsh'), 'the setup names the package root');
  assert.ok(owned.includes(CREMATOR_ROW_NAME), 'the preset names the compaction row');
  for (const name of owned) {
    const subpath = name === 'cremator-dsh' ? '.' : `./${name.slice('cremator-dsh/'.length)}`;
    assert.ok(Object.hasOwn(manifest.exports ?? {}, subpath),
      `${name} names the subpath ${subpath}, which package.json does not export`);
    const loaded: unknown = await import(name);
    assert.equal(typeof loaded, 'object', `${name} did not load a module`);
  }
});


runSuite("test/setup.test.ts");

