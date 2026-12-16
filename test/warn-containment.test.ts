
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshMountEvent, DshMountSession,
} from '../src/plugin.js';
import {
  RacoonsStorageRetryError, createRacoonsMount, resolvePluginConfig,
} from '../src/plugin.js';
import { resolveStorage } from '../src/storage.js';

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
      log.push(event);
      return event;
    },
  };
  return session;
}

type Line = { kind: string; [field: string]: unknown };

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

test('ISSUE-442: a throwing warn cannot alter the storage retry budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-warn-retry-'));
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not a directory');
  const root = join(blocker, 'racoons');
  const lines: Line[] = [];
  let warns = 0;
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => lines.push(record),
    warn: () => { warns += 1; throw new Error('the warn sink throws'); },
  });
  try {
    const session = fakeSession('session-442-retry');
    await assert.rejects(mount.sessionFor(session.id, session),
      (error: unknown) => error instanceof RacoonsStorageRetryError,
      'the retry error is thrown unchanged, never replaced by the warn');
    assert.equal(lines.filter((line) => line.kind === 'storage-retry').length, 1,
      'the first failure is the one named retry');

    const entry = await mount.sessionFor(session.id, session);
    assert.ok(entry.ledger !== undefined, 'the second attempt installs the refusing ledger');
    const unavailable = lines.filter((line) => line.kind === 'storage-unavailable');
    assert.equal(unavailable.length, 1, 'the retry budget was spent by opens, not by the warn');
    assert.equal(lines.filter((line) => line.kind === 'storage-retry').length, 1,
      'no second retry line was written');
    assert.equal(warns, 1, 'the throwing warn was contained after one attempt');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

runSuite("test/warn-containment.test.ts");

