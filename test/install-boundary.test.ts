import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSuite, test } from './support/cases.mjs';
import { PREINSTALL_RECORD_FILE } from '../src/preinstall-record.js';
import { writeInstall } from '../src/mount-state.js';
import { resolveSessionStorage } from '../src/plugin.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, oversizedBody, step } from './support/fake-session.js';
import { attach, cleanup, fakeMount, kinds, liveSurfaceTexts, preStep, requestPrune }
  from './support/fake-mount.js';
import { fakeSession } from './support/fake-session.js';

test('a fresh install into a session with history tables and removes the old result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-install-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const mount = fakeMount(root, journal, ESTIMATE_MESSAGE);
  try {
    const session = fakeSession('session-install');
    const body = oversizedBody(40 * 1024);
    step(session, body);
    session.append('turn/end', { turn: 1 });
    const surfaceSeq = (session.surface?.nodes ?? []).find(seq => session.eventAt?.(seq)?.type === 'tool/result');
    assert.notEqual(surfaceSeq, undefined, 'the fixture has one surface result');
    const preInstallId = `dsh:session-install:result:c1`;

    await mount.apply();
    attach(mount, session);
    mount.wire('session-install');
    requestPrune(session);
    await preStep(mount.listeners, session);

    const boundary = kinds(journal, 'install-boundary');
    assert.equal(boundary.length, 1, 'one install-boundary line');
    assert.equal(boundary[0]?.['fresh'], true, 'a mount with no durable state is a fresh install');
    assert.equal(boundary[0]?.['preInstall'], 1, 'the result already on the surface is recorded');

    const plan = kinds(journal, 'prune-plan')[0];
    assert.equal(plan?.['units'], 1, 'the bulk lane plans the inherited result');
    assert.equal(plan?.['askRows'], 1, 'and puts it on the ask table');
    assert.equal(kinds(journal, 'prune-table').length > 0, true, 'the ask left the seam');
    const verdict = kinds(journal, 'prune-verdict');
    assert.equal(verdict.length, 1, 'the inherited unit was tabled for removal');
    assert.equal(verdict[0]?.['action'], 'forgetall', 'the judged action is named');
    const applied = kinds(journal, 'prune-apply').filter(line => line['status'] === 'applied');
    assert.equal(applied.length, 1, 'the removal landed through the apply leg');
    assert.equal(applied[0]?.['removals'], 1);
    const liveTexts = liveSurfaceTexts(session);
    assert.equal(liveTexts.includes(body), false, 'the pre-install body left the model surface');
    assert.equal(liveTexts.some(text => text.startsWith('[not retained]')), true,
      'a recall record replaced the forgotten result');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-458: a failed install write on a first mount keeps the inherited set',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'racoons-install-write-'));
    const root = join(dir, 'racoons');
    const sessionId = 'session-install-write';
    const statePath = join(dirname(resolveSessionStorage(root, sessionId).databasePath),
      'mount-state.json');
    mkdirSync(statePath, { recursive: true });
    const journal1: JournalLine[] = [];
    const journal2: JournalLine[] = [];
    const first = fakeMount(root, journal1);
    const second = fakeMount(root, journal2);
    try {
      await first.apply();
      const session = fakeSession(sessionId);
      const body = oversizedBody(40 * 1024);
      step(session, body);
      session.append('turn/end', { turn: 1 });
      const surfaceSeq = (session.surface?.nodes ?? [])
        .find(seq => session.eventAt?.(seq)?.type === 'tool/result');
      assert.notEqual(surfaceSeq, undefined, 'the fixture has one surface result');
      const preInstallId = `dsh:${sessionId}:result:c1`;
      attach(first, session);
      await preStep(first.listeners, session);

      const failed = kinds(journal1, 'install-persist-error');
      assert.equal(failed.length, 1, 'the failed write is named, not silent');
      assert.equal(failed[0]?.['state'], 'inherited',
        'the line names the boundary the write was for');
      assert.equal(kinds(journal1, 'install-boundary').length, 0,
        'no boundary is claimed that the file does not hold');
      assert.equal(kinds(journal1, 'prune-apply').filter(line => line['status'] === 'applied').length,
        0, 'no pass ran, so nothing was removed');
      const surfaceText = (session.eventAt?.(surfaceSeq ?? -1)?.data as
        { message?: { content?: readonly { text?: string }[] } } | undefined)
        ?.message?.content?.map(block => block.text ?? '').join('') ?? '';
      assert.equal(surfaceText, body, 'the inherited result keeps every byte');

      rmSync(statePath, { recursive: true, force: true });
      await preStep(first.listeners, session);
      const boundary = kinds(journal1, 'install-boundary');
      assert.equal(boundary.length, 1, 'the retry journals the boundary it wrote');
      assert.equal(boundary[0]?.['state'], 'inherited',
        'the retried boundary names what was attempted, never restart');
      assert.equal(boundary[0]?.['preInstall'], 1, 'the computed inherited id is kept');
      await first.close();

      await second.apply();
      attach(second, session);
      await preStep(second.listeners, session);
      const remount = kinds(journal2, 'install-boundary');
      assert.equal(remount[0]?.['state'], 'restart', 'the next mount is a restart');
      assert.equal(remount[0]?.['preInstall'], 1,
        'the inherited id survives to the next mount');
    } finally {
      await first.close();
      await second.close();
      cleanup(dir);
    }
  });

test('ISSUE-458: a failed install write on a restart keeps the result eligible', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-restart-write-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-restart-write';
  const target = resolveSessionStorage(root, sessionId);
  const statePath = join(dirname(target.databasePath), 'mount-state.json');
  writeInstall(target, { generation: 1, installedAtMs: 1, preInstallNodeIds: [],
    sessionId }, () => {}, sessionId);
  chmodSync(statePath, 0o444);
  const journal: JournalLine[] = [];
  const mount = fakeMount(root, journal);
  try {
    await mount.apply();
    const session = fakeSession(sessionId);
    step(session, oversizedBody(40 * 1024));
    session.append('turn/end', { turn: 1 });
    attach(mount, session);
    await preStep(mount.listeners, session);

    const failed = kinds(journal, 'install-persist-error');
    assert.equal(failed.length, 1, 'the failed write is named');
    assert.equal(failed[0]?.['state'], 'restart',
      'a genuine restart keeps its classification, not inherited');

    chmodSync(statePath, 0o666);
    await preStep(mount.listeners, session);
    const boundary = kinds(journal, 'install-boundary').at(-1);
    assert.equal(boundary?.['state'], 'restart');
    assert.equal(boundary?.['preInstall'], 0, 'a restart promotes nothing to pre-install');
    assert.equal(boundary?.['generation'], 2, 'the generation advances from the recorded one');
  } finally {
    try { chmodSync(statePath, 0o666); } catch {  }
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-477: the ledger fallback keeps the inherited set as identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-ledger-inherited-'));
  const root = join(dir, 'racoons');
  const sessionId = 'session-ledger-inherited';
  const statePath = join(dirname(resolveSessionStorage(root, sessionId).databasePath),
    'mount-state.json');
  const proofPath = join(dirname(resolveSessionStorage(root, sessionId).databasePath),
    PREINSTALL_RECORD_FILE);
  mkdirSync(statePath, { recursive: true });
  const journal1: JournalLine[] = [];
  const journal2: JournalLine[] = [];
  const first = fakeMount(root, journal1);
  const second = fakeMount(root, journal2);
  try {
    await first.apply();
    const session = fakeSession(sessionId);
    const body = oversizedBody(40 * 1024);
    step(session, body);
    session.append('turn/end', { turn: 1 });
    attach(first, session);
    await preStep(first.listeners, session);
    assert.equal(kinds(journal1, 'install-persist-error').length > 0, true,
      'the install write really failed');
    const preInstallId = `dsh:${sessionId}:result:c1`;
    const proof = JSON.parse(readFileSync(proofPath, 'utf8')) as {
      readonly ids?: readonly string[] };
    assert.deepEqual(proof.ids, [preInstallId],
      'the computed inherited set is durable before the first pass');
    await first.close();

    const db = new DatabaseSync(resolveSessionStorage(root, sessionId).databasePath);
    try {
      db.prepare(`INSERT INTO ledger_events
        (event_key, session_id, intent_id, kind, at_ms, payload_json)
        VALUES (?, ?, NULL, 'validation', 1, ?)`).run(
        'prior-validation', sessionId,
        JSON.stringify({ kind: 'validation', sessionId, eventKey: 'prior-validation',
          atMs: 1, eventId: 'prior', ok: true, issues: [] }));
    } finally { db.close(); }

    await second.apply();
    const again = fakeSession(sessionId);
    step(again, body);
    again.append('turn/end', { turn: 1 });
    attach(second, again);
    await preStep(second.listeners, again);
    const fallback = kinds(journal2, 'install-fallback');
    assert.equal(fallback.length, 1, 'the fallback is named for the operator');
    assert.equal(fallback[0]?.['reason'], 'ledger-rows', 'the ledger rescued classification');
    assert.equal(fallback[0]?.['source'], 'preinstall-record',
      'the journal names the durable proof as the source of the set');
    assert.equal(fallback[0]?.['preInstall'], 1, 'the inherited set is still recorded');
    assert.equal(kinds(journal2, 'prune-apply')
      .filter(line => line['status'] === 'applied').length, 0,
    'no pass ran, so nothing was removed');
  } finally {
    await first.close();
    await second.close();
    cleanup(dir);
  }
});

runSuite("test/install-boundary.test.ts");

