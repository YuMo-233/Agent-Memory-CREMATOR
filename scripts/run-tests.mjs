import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tests = [];

function addTests(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) addTests(full);
    else if (/\.test\.(?:ts|mjs)$/.test(entry.name)) tests.push(relative(root, full).replaceAll('\\', '/'));
  }
}

addTests(join(root, 'test'));
for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  if (entry.name === 'adapters') {
    for (const adapter of readdirSync(join(root, 'packages', 'adapters'), { withFileTypes: true })) {
      if (adapter.isDirectory()) addTests(join(root, 'packages', 'adapters', adapter.name, 'test'));
    }
  } else {
    addTests(join(root, 'packages', entry.name, 'test'));
  }
}
for (const entry of readdirSync(join(root, 'scripts'), { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith('.test.mjs')) tests.push(`scripts/${entry.name}`);
}
tests.sort();

if (tests.length === 0) {
  console.error('test runner: no test files found');
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--import', './scripts/ts-resolve-hooks.mjs', '--test', ...tests],
  { cwd: root, stdio: 'inherit' },
);
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exitCode = result.status ?? 1;

