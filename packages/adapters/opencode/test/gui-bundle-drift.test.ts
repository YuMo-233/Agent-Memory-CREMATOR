
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import type { CaseContext } from '../../../../test/support/cases.mjs';

const ADAPTER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = dirname(dirname(dirname(ADAPTER_DIR)));
const BUNDLE = 'packages/adapters/opencode/ui/gui-experimental.cjs';

type ViteModule = typeof import('vite');

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeNewlines(bytes: Buffer): string {
  return bytes.toString('utf8').replace(/\r\n/g, '\n');
}

function quoted(line: string | undefined): string {
  if (line === undefined) return '(no line)';
  const text = line.length > 200 ? `${line.slice(0, 200)}...` : line;
  return JSON.stringify(text);
}

function firstDifference(built: Buffer, other: Buffer, label: string, allowLineEndingOnly: boolean): string | null {
  if (built.equals(other)) return null;
  const builtText = normalizeNewlines(built);
  const otherText = normalizeNewlines(other);
  if (builtText === otherText) {
    return allowLineEndingOnly
      ? null
      : `${label} differs only in line endings (it holds CRLF, the build writes LF)`;
  }
  const builtLines = builtText.split('\n');
  const otherLines = otherText.split('\n');
  const count = Math.max(builtLines.length, otherLines.length);
  for (let index = 0; index < count; index += 1) {
    if (builtLines[index] === otherLines[index]) continue;
    return `${label} differs at line ${index + 1}: built ${quoted(builtLines[index])}, `
      + `${label} ${quoted(otherLines[index])}`;
  }
  return `${label} differs in bytes the line split does not show`;
}

function committedBundle(t: CaseContext): Buffer | null {
  try {
    return execFileSync('git', ['show', `HEAD:${BUNDLE}`], {
      cwd: REPO_ROOT,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      t.skip(`git cannot be run, so HEAD:${BUNDLE} cannot be read: ${messageOf(error)}`);
      return null;
    }
    throw new Error(`cannot read HEAD:${BUNDLE}: ${messageOf(error)}`);
  }
}

test('the committed GUI bundle is a byte-for-byte build of ui/gui-experimental.tsx', async (t) => {
  let vite: ViteModule;
  try {
    vite = await import('vite');
    await import('@opencode/plugin/gui/vite');
  } catch (error) {
    t.skip(`the GUI bundle cannot be built: ${messageOf(error)}`);
    return;
  }
  const { guiConfig } = await import('../vite.gui.config.js');

  const tempDir = mkdtempSync(join(tmpdir(), 'cremator-gui-drift-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const outFile = join(tempDir, 'gui-experimental.cjs');
  await vite.build({
    ...guiConfig(outFile),
    configFile: false,
    root: ADAPTER_DIR,
    logLevel: 'silent',
  });
  const built = readFileSync(outFile);
  const committed = committedBundle(t);
  if (committed === null) return;

  const differences = [
    firstDifference(built, committed, `committed HEAD:${BUNDLE}`, false),
    firstDifference(built, readFileSync(join(ADAPTER_DIR, 'ui', 'gui-experimental.cjs')), 'the working bundle', true),
  ].filter((difference): difference is string => difference !== null);

  assert.equal(differences.length, 0, 'the GUI bundle does not match a fresh build of its source '
    + `(${BUNDLE}):\n${differences.join('\n')}\n`
    + 'Run `npm run build -w cremator-opencode` and commit the rebuilt bundle with the source change.');
});

runSuite('packages/adapters/opencode/test/gui-bundle-drift.test.ts');

