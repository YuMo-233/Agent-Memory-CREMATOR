#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETUP_HELP, runSetup } from './setup.js';
import type { SetupOptions, SetupResult } from './setup.js';

const HELP = SETUP_HELP;

interface Args {
  readonly options: SetupOptions;
  readonly help: boolean;
  readonly error: string | null;
}

export function parseArgs(argv: readonly string[]): Args {
  let write = false;
  let dryRun = false;
  const profiles: string[] = [];
  let dshHome: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--help' || arg === '-h') return { options: {}, help: true, error: null };
    if (arg === '--write') { write = true; continue; }
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--profile') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        return { options: {}, help: false, error: '--profile needs a profile name' };
      }
      profiles.push(value);
      index += 1;
      continue;
    }
    if (arg === '--dsh-home') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        return { options: {}, help: false, error: '--dsh-home needs a directory' };
      }
      dshHome = value;
      index += 1;
      continue;
    }
    return { options: {}, help: false, error: `unknown argument: ${arg}` };
  }
  if (write && dryRun) {
    return { options: {}, help: false, error: '--write and --dry-run cannot be used together' };
  }
  return { options: {
    ...(dshHome === undefined ? {} : { dshHome }),
    ...(profiles.length === 0 ? {} : { profiles }),
    dryRun: !write,
  }, help: false, error: null };
}

function describe(result: SetupResult, dryRun: boolean, out: (line: string) => void): void {
  out(`harness home: ${result.home}`);
  if (result.profiles.length === 0) out('no profiles found to configure');
  for (const profile of result.profiles) {
    out(`profile ${profile.profile} (${profile.shape}):`);
    for (const note of profile.notes) out(`  ${note}`);
    for (const change of profile.files) {
      const verb = change.action === 'create' ? 'create'
        : change.action === 'update' ? (dryRun ? 'would update' : 'updated')
          : change.action === 'unchanged' ? 'unchanged' : 'left alone';
      out(`  ${verb} ${change.file}`);
      if (change.backup !== null) out(`  backup: ${change.backup}`);
    }
  }
  out(dryRun ? 'dry run: no files written (re-run with --write to apply)'
    : `wrote ${String(result.wrote)} file(s)`);
}

function main(argv: readonly string[]): number {
  const parsed = parseArgs(argv);
  if (parsed.help) { process.stdout.write(`${HELP}\n`); return 0; }
  if (parsed.error !== null) {
    process.stderr.write(`${parsed.error}\n\n${HELP}\n`);
    return 1;
  }
  let result: SetupResult;
  try {
    result = runSetup(parsed.options);
  } catch (error) {
    process.stderr.write(`cremator-dsh-setup failed: ${
      error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (result.status === 'refused') {
    process.stdout.write(`${result.sentence ?? ''}\n`);
    return exitCodeFor(result);
  }
  describe(result, parsed.options.dryRun !== false, line => { process.stdout.write(`${line}\n`); });
  return exitCodeFor(result);
}

export function exitCodeFor(result: SetupResult): number {
  if (result.status === 'refused') return 2;
  return result.status === 'error' ? 1 : 0;
}

const SELF = fileURLToPath(import.meta.url);
function isSelf(argvPath: string | undefined): boolean {
  if (argvPath === undefined) return false;
  try {
    return realpathSync(resolve(argvPath)) === realpathSync(SELF);
  } catch {
    return false;
  }
}

if (isSelf(process.argv[1])) process.exitCode = main(process.argv.slice(2));
