#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function buildClient(sourcePath, targetPath) {
  const source = readFileSync(sourcePath, 'utf8');
  try {
    new Function(source);
  } catch (error) {
    throw new Error('build-client: client/client.js is not a classic script: '
      + (error instanceof Error ? error.message : String(error)));
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, source);
  return source;
}

function main() {
  const sourcePath = fileURLToPath(new URL('../client/client.js', import.meta.url));
  const targetPath = fileURLToPath(new URL('../dist/client.js', import.meta.url));
  try {
    buildClient(sourcePath, targetPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  console.log('build-client: wrote ' + targetPath);
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invoked === import.meta.url) main();