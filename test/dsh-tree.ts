
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface DshTree {
  readonly packages: string;
  readonly version: string;
}

function npmGlobalRootViaFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-npm-root-'));
  const out = join(dir, 'root.txt');
  const fd = openSync(out, 'w');
  try {
    const run = spawnSync('npm', ['root', '-g'], { shell: true, stdio: ['ignore', fd, 'ignore'] });
    if (run.error) {
      throw new Error(`cremator: \`npm root -g\` could not start (${run.error.message}). `
        + 'This host refused both a piped child and a file-captured child (EPERM); under the '
        + 'DSH Windows sandbox that is an environment limit, not a missing installed dsh tree. '
        + 'Run the gate outside the sandbox.');
    }
    return readFileSync(out, 'utf8').trim();
  } finally {
    closeSync(fd);
    try { rmSync(dir, { recursive: true, force: true }); } catch {
    }
  }
}

function npmGlobalRoot(): string {
  try {
    return execFileSync('npm', ['root', '-g'],
      { encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'EPERM') throw error;
    return npmGlobalRootViaFile();
  }
}

export function installedDshTree(): DshTree {
  const globalRoot = npmGlobalRoot();
  if (globalRoot.length === 0) {
    throw new Error('cremator: `npm root -g` named no global root');
  }
  const dsh = join(globalRoot, '@deepseek-ai', 'dsh');
  const packages = join(dsh, 'node_modules', '@deepseek-ai');
  const manifest = JSON.parse(readFileSync(join(dsh, 'package.json'), 'utf8')) as {
    version?: string;
  };
  if (typeof manifest.version !== 'string') {
    throw new Error(`cremator: the installed dsh manifest at ${dsh} names no version`);
  }
  return { packages, version: manifest.version };
}

