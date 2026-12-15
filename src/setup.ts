import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync,
  rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { PROVIDES_COMPACTION_SERVICE } from './compaction-service.js';
import {
  CREMATOR_ROW_ID, CREMATOR_ROW_NAME, NATIVE_COMPACTION_IDS, buildPresetOverride,
} from './setup-preset.js';

export const SETUP_REFUSAL = 'cremator-dsh does not provide the compaction service yet, so '
  + 'this command will not turn native compaction off.';

export const SETUP_BLOCK_START = '# >>> cremator-setup: native compaction off '
  + '(generated; re-run after a dsh update)';
export const SETUP_BLOCK_END = '# <<< cremator-setup';

export const SETUP_PACKAGE_NAME = 'cremator-dsh';

const WEB_BUNDLE = '@deepseek-ai/dsh-web-app';

const PROFILE_PATCH_FILE = 'cordis.patch.yml';

export const BACKUP_SUFFIX = '.cremator.bak';

export const SETUP_HELP = `cremator-dsh-setup — turn off dsh's native compaction and mount cremator-dsh in its place.

Usage: cremator-dsh-setup [--write | --dry-run] [--profile <name> ...] [--dsh-home <dir>]

Default is a dry run: it prints the planned changes and writes nothing.
--write applies them. The command edits only each profile's cordis.patch.yml
and, on a web profile, one generated override per agent preset that declares
native compaction rows. It turns compaction-basic and tool-result-pruner off,
keeps command-compact, and puts one cremator-dsh/compaction row in their place.
Each file is backed up once as <file>.cremator.bak. Re-run after a dsh update.

Exit codes: 0 done or nothing to do, 2 refused (this build does not provide
the compaction service), 1 usage or read error.`;

export interface SetupOptions {
  readonly dshHome?: string;
  readonly profiles?: readonly string[];
  readonly dryRun?: boolean;
  readonly providesCompactionService?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

export interface SetupFileChange {
  readonly file: string;
  readonly action: 'create' | 'update' | 'unchanged' | 'refused';
  readonly details: readonly string[];
  readonly backup: string | null;
}

export interface ProfileSetup {
  readonly profile: string;
  readonly shape: 'base' | 'web' | 'unknown';
  readonly files: readonly SetupFileChange[];
  readonly notes: readonly string[];
}

export interface SetupResult {
  readonly status: 'refused' | 'done' | 'error';
  readonly sentence: string | null;
  readonly home: string;
  readonly profiles: readonly ProfileSetup[];
  readonly wrote: number;
}

export function resolveHarnessHome(env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()): string {
  const configured = env['DSH_HOME'];
  const raw = typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim() : null;
  if (raw === null) return join(home, '.dsh');
  const expanded = raw === '~' ? home
    : raw.startsWith('~/') || raw.startsWith('~\\') ? join(home, raw.slice(2)) : raw;
  return resolve(expanded);
}

export function discoverProfiles(home: string): readonly string[] {
  let entries: string[];
  try {
    entries = readdirSync(join(home, 'profiles'));
  } catch {
    return [];
  }
  return entries
    .filter(name => name !== 'node_modules')
    .map(name => join(home, 'profiles', name))
    .filter(dir => existsSync(join(dir, 'package.json')));
}

interface ProfileManifest {
  readonly bundles: readonly string[];
  readonly dependencies: Readonly<Record<string, string>>;
}

type ManifestRead =
  | { readonly manifest: ProfileManifest }
  | { readonly error: string };

function readManifest(profileDir: string): ManifestRead {
  try {
    const raw = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dsh?: { profile?: { bundles?: unknown } };
      dependencies?: unknown;
    };
    const bundles = Array.isArray(raw.dsh?.profile?.bundles)
      ? raw.dsh.profile.bundles.filter((row): row is string => typeof row === 'string') : [];
    const dependencies = raw.dependencies !== null && typeof raw.dependencies === 'object'
      && !Array.isArray(raw.dependencies)
      ? raw.dependencies as Record<string, string> : {};
    return { manifest: { bundles, dependencies } };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

interface PatchRow {
  readonly id: string;
  readonly lines: readonly string[];
}

interface PatchRead {
  readonly block: readonly string[] | null;
  readonly blockAt: number;
  readonly blockEnd: number;
  readonly rows: readonly PatchRow[];
  readonly allLines: readonly string[];
  readonly outsideLines: readonly string[];
}

function readPatch(text: string): PatchRead {
  const lines = text === '' ? [] : text.split(/\r?\n/u);
  const start = lines.findIndex(line => line.startsWith(SETUP_BLOCK_START));
  const end = lines.findIndex((line, index) => index > start && line.startsWith(SETUP_BLOCK_END));
  const block = start >= 0 && end > start ? lines.slice(start, end + 1) : null;
  const outside = block === null ? lines : [...lines.slice(0, start), ...lines.slice(end + 1)];
  const rows: PatchRow[] = [];
  for (let index = 0; index < outside.length; index += 1) {
    const match = /^-\s+id:\s*['"]?([A-Za-z0-9._-]+)['"]?\s*$/u.exec(outside[index] ?? '');
    if (match === null) continue;
    let stop = outside.length;
    for (let next = index + 1; next < outside.length; next += 1) {
      if (/^-\s/u.test(outside[next] ?? '')) { stop = next; break; }
    }
    rows.push({ id: match[1] ?? '', lines: outside.slice(index, stop) });
    index = stop - 1;
  }
  return { block, blockAt: start, blockEnd: end, rows, allLines: lines, outsideLines: outside };
}

function rowSaysDisabled(row: PatchRow): boolean {
  return row.lines.some(line => /^\s+disabled:\s*true\s*$/u.test(line));
}

function presetPatchFiles(webDir: string): readonly string[] {
  let declared: unknown;
  try {
    const manifest = JSON.parse(readFileSync(join(webDir, 'package.json'), 'utf8')) as {
      dsh?: { bundle?: { patch?: unknown } };
    };
    declared = manifest.dsh?.bundle?.patch;
  } catch {
    return [];
  }
  const files = typeof declared === 'string' ? [declared]
    : Array.isArray(declared) ? declared.filter((row): row is string => typeof row === 'string') : [];
  return files
    .filter(file => file.split(/[\\/]/u).includes('presets'))
    .map(file => join(webDir, file))
    .filter(file => existsSync(file));
}

function resolveWebAppDir(profileDir: string): string | null {
  try {
    return dirname(createRequire(join(profileDir, 'package.json'))
      .resolve(`${WEB_BUNDLE}/package.json`));
  } catch {
    return null;
  }
}

interface Desired {
  readonly body: readonly string[];
  readonly notes: readonly string[];
  readonly conflict: string | null;
  readonly error: string | null;
}

function baseDesired(installedAsBundle: boolean, patch: PatchRead): Desired {
  const body: string[] = [];
  const notes: string[] = [];
  for (const id of NATIVE_COMPACTION_IDS) {
    const existing = patch.rows.find(row => row.id === id);
    if (existing !== undefined) {
      if (rowSaysDisabled(existing)) {
        notes.push(`${id} is already turned off in the profile config`);
        continue;
      }
      return { body, notes, error: null,
        conflict: `the profile config already sets ${id} and does not turn it off; `
          + 'edit that row by hand or remove it, then re-run' };
    }
    const name = id === 'compaction-basic'
      ? '@deepseek-ai/dsh-compaction-basic'
      : '@deepseek-ai/dsh-compaction-tool-result-pruner';
    body.push(`- id: ${id}`, `  name: '${name}'`, '  disabled: true');
    notes.push(`turn off ${id}`);
  }
  const mounted = patch.outsideLines
    .some(line => /name:\s*['"]?cremator-dsh\/plugin['"]?/u.test(line));
  const slotPresent = patch.outsideLines
    .some(line => /name:\s*['"]?cremator-dsh\/compaction['"]?/u.test(line));
  const inserts: string[] = [];
  if (!slotPresent) {
    inserts.push(`    - id: ${CREMATOR_ROW_ID}`, `      name: '${CREMATOR_ROW_NAME}'`);
    notes.push(`add one ${CREMATOR_ROW_NAME} row`);
  } else {
    notes.push(`a ${CREMATOR_ROW_NAME} row is already present`);
  }
  if (!installedAsBundle && !mounted) {
    inserts.push('    - id: cremator', `      name: 'cremator-dsh/plugin'`,
      '    - id: cremator-client', `      name: '${SETUP_PACKAGE_NAME}'`);
    notes.push('add the mount row and the client probe row');
  } else if (installedAsBundle) {
    notes.push(`${SETUP_PACKAGE_NAME} is a profile bundle; its own patch mounts the plugin row`);
  }
  if (inserts.length > 0) body.push('- insert:', ...inserts);
  return { body, notes, conflict: null, error: null };
}

function webDesired(patch: PatchRead, profileDir: string, installedAsBundle: boolean): Desired {
  const notes: string[] = [];
  const webDir = resolveWebAppDir(profileDir);
  if (webDir === null) {
    return { body: [], notes, conflict: null,
      error: `cannot find ${WEB_BUNDLE} from this profile; install it first` };
  }
  const files = presetPatchFiles(webDir);
  if (files.length === 0) {
    return { body: [], notes, conflict: null,
      error: `${WEB_BUNDLE} declares no preset patch files` };
  }
  const body: string[] = [];
  const mounted = patch.outsideLines
    .some(line => /name:\s*['"]?cremator-dsh\/plugin['"]?/u.test(line));
  if (!installedAsBundle && !mounted) {
    body.push('- insert:', '    - id: cremator', `      name: 'cremator-dsh/plugin'`,
      '    - id: cremator-client', `      name: '${SETUP_PACKAGE_NAME}'`);
    notes.push('add the mount row and the client probe row');
  }
  for (const file of files) {
    const edit = buildPresetOverride(readFileSync(file, 'utf8'));
    if (edit.status === 'skip') { notes.push(`${basename(file)}: ${edit.reason}`); continue; }
    if (edit.status === 'error') {
      return { body: [], notes, conflict: null, error: `${basename(file)}: ${edit.reason}` };
    }
    const presetId = edit.override.presetId;
    if (patch.rows.some(row => row.id === presetId)) {
      return { body: [], notes, error: null,
        conflict: `the profile config already overrides ${presetId}; edit it by hand or `
          + 'remove it, then re-run' };
    }
    body.push(`# cremator-setup: ${presetId} generated from ${WEB_BUNDLE} ${basename(file)}`,
      ...edit.override.lines);
    notes.push(`${presetId}: turned off ${edit.override.disabled.join(', ')} and added `
      + CREMATOR_ROW_NAME);
  }
  return { body, notes, conflict: null, error: null };
}

function blockMatches(block: readonly string[] | null, desired: readonly string[]): boolean {
  if (desired.length === 0) return block === null;
  if (block === null || block.length !== desired.length + 2) return false;
  return block[0] === SETUP_BLOCK_START && block[block.length - 1] === SETUP_BLOCK_END
    && desired.every((line, index) => block[index + 1] === line);
}

function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${String(process.pid)}.cremator.tmp`;
  try {
    writeFileSync(temp, text, 'utf8');
    renameSync(temp, path);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {  }
    throw error;
  }
}

function backupOnce(path: string): string | null {
  if (!existsSync(path)) return null;
  const backup = `${path}${BACKUP_SUFFIX}`;
  if (!existsSync(backup)) copyFileSync(path, backup);
  return backup;
}

function withBlock(text: string, read: PatchRead, desired: readonly string[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  if (desired.length === 0) {
    if (read.block === null) return text;
    const kept = [...read.allLines.slice(0, read.blockAt), ...read.allLines.slice(read.blockEnd + 1)];
    return kept.join(eol);
  }
  const block = [SETUP_BLOCK_START, ...desired, SETUP_BLOCK_END];
  if (read.block !== null) {
    return [...read.allLines.slice(0, read.blockAt), ...block,
      ...read.allLines.slice(read.blockEnd + 1)].join(eol);
  }
  const meaningful = read.allLines.filter(line => line.trim() !== '');
  const emptySequence = meaningful.every(line => line.trim() === '[]'
    || line.trimStart().startsWith('#'));
  const kept = emptySequence
    ? read.allLines.filter(line => line.trim() !== '[]')
    : [...read.allLines];
  while (kept.length > 0 && (kept[kept.length - 1] ?? '').trim() === '') kept.pop();
  return `${kept.join(eol)}${kept.length === 0 ? '' : `${eol}${eol}`}${block.join(eol)}${eol}`;
}

function setupProfile(dir: string, dryRun: boolean, named: boolean): ProfileSetup {
  const profile = basename(dir);
  const manifestRead = readManifest(dir);
  if ('error' in manifestRead) {
    return { profile, shape: 'unknown', files: [],
      notes: [named
        ? `cannot read ${join(dir, 'package.json')}: ${manifestRead.error}`
        : 'no readable package.json in this profile; skipped'] };
  }
  const manifest = manifestRead.manifest;
  const installedAsBundle = manifest.bundles.includes(SETUP_PACKAGE_NAME);
  const installedAsDependency = Object.hasOwn(manifest.dependencies, SETUP_PACKAGE_NAME);
  if (!installedAsBundle && !installedAsDependency) {
    return { profile,
      shape: manifest.bundles.includes(WEB_BUNDLE) ? 'web' : 'base', files: [],
      notes: [`${SETUP_PACKAGE_NAME} is not installed in this profile; install it with `
        + `dsh plugin --profile ${profile} add ${SETUP_PACKAGE_NAME}, then re-run`] };
  }
  const shape = manifest.bundles.includes(WEB_BUNDLE) ? 'web' : 'base';
  const file = join(dir, PROFILE_PATCH_FILE);
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const read = readPatch(before);
  const desired = shape === 'web'
    ? webDesired(read, dir, installedAsBundle) : baseDesired(installedAsBundle, read);
  const details = [...desired.notes];
  if (desired.error !== null) {
    return { profile, shape, notes: [...details, desired.error],
      files: [{ file, action: 'refused', details, backup: null }] };
  }
  if (desired.conflict !== null) {
    return { profile, shape, notes: [...details, desired.conflict],
      files: [{ file, action: 'refused', details, backup: null }] };
  }
  if (blockMatches(read.block, desired.body)) {
    return { profile, shape, notes: details,
      files: [{ file, action: 'unchanged', details, backup: null }] };
  }
  const existed = existsSync(file);
  if (dryRun) {
    return { profile, shape, notes: details,
      files: [{ file, action: existed ? 'update' : 'create', details, backup: null }] };
  }
  const backup = backupOnce(file);
  writeFileAtomic(file, withBlock(before, read, desired.body));
  return { profile, shape, notes: details,
    files: [{ file, action: existed ? 'update' : 'create', details, backup }] };
}

export function runSetup(options: SetupOptions = {}): SetupResult {
  const home = options.dshHome ?? resolveHarnessHome(options.env, options.home);
  if (!(options.providesCompactionService ?? PROVIDES_COMPACTION_SERVICE)) {
    return { status: 'refused', sentence: SETUP_REFUSAL, home, profiles: [], wrote: 0 };
  }
  const dryRun = options.dryRun ?? true;
  const named = options.profiles;
  const profiles: readonly ProfileSetup[] = named === undefined
    ? discoverProfiles(home).map(dir => setupProfile(dir, dryRun, false))
    : named.map(name => {
      const dir = join(home, 'profiles', name);
      return existsSync(dir) ? setupProfile(dir, dryRun, true)
        : { profile: name, shape: 'unknown', files: [],
          notes: [`the profile named ${name} was not found under ${join(home, 'profiles')}`] };
    });
  const wrote = dryRun ? 0
    : profiles.reduce((sum, profile) => sum + profile.files
      .filter(change => change.action === 'create' || change.action === 'update').length, 0);
  const failed = named !== undefined && profiles.some(profile => profile.shape === 'unknown');
  return { status: failed ? 'error' : 'done', sentence: null, home, profiles, wrote };
}
