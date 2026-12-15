
import status from './status.cjs';

const BASE_TITLE = 'Cremate memory trash';

const EVENTS = Object.freeze({
  started: 'rpc.cremator-opencode.started',
  ended: 'rpc.cremator-opencode.ended',
  failed: 'rpc.cremator-opencode.failed',
  applied: 'rpc.cremator-opencode.applied',
});

const CREMATE_RPC_RETRY_MS = 250;
const CREMATE_RPC_RETRY_LIMIT = 10;

function cremateUnavailable(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('rpc is unavailable');
}

async function callCremate(context, sessionID) {
  let last = null;
  for (let attempt = 1; attempt <= CREMATE_RPC_RETRY_LIMIT; attempt += 1) {
    try {
      return await context.client.rpc.call({
        rpcID: 'cremator-opencode',
        method: 'cremate',
        input: { sessionID },
      });
    } catch (error) {
      last = error;
      if (!cremateUnavailable(error) || attempt === CREMATE_RPC_RETRY_LIMIT) break;
      await new Promise((resolve) => setTimeout(resolve, CREMATE_RPC_RETRY_MS));
    }
  }
  throw last;
}

function payload(event) {
  if (event === null || typeof event !== 'object') return {};
  return event.data !== null && typeof event.data === 'object' ? event.data : {};
}

function words(value, fallback) {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function whole(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function modelLimit(context, session) {
  const selected = context.ui.model.current();
  if (selected === undefined) return undefined;
  const catalog = context.data.location.model.list(session === undefined ? undefined : session.location);
  if (catalog === undefined) return undefined;
  const match = catalog.find((entry) => entry !== null && typeof entry === 'object'
    && entry.providerID === selected.providerID
    && (entry.modelID === selected.modelID || entry.id === selected.modelID));
  if (match === undefined) return undefined;
  const limit = match.limit;
  const value = limit === null || typeof limit !== 'object' ? undefined : limit.context;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

const EMPTY_ENTRY = Object.freeze({ running: false, last: null, expectApplied: false, started: false });

function entryOf(store, sessionID) {
  const bySession = store === null || typeof store !== 'object' ? undefined : store.bySession;
  if (bySession === null || typeof bySession !== 'object') return EMPTY_ENTRY;
  if (typeof sessionID !== 'string' || sessionID === '') return EMPTY_ENTRY;
  const entry = bySession[sessionID];
  return entry === null || typeof entry !== 'object' ? EMPTY_ENTRY : entry;
}

function update(setStore, sessionID, mutate) {
  if (typeof sessionID !== 'string' || sessionID === '') return;
  setStore((draft) => {
    if (draft.bySession === null || typeof draft.bySession !== 'object') draft.bySession = {};
    const current = draft.bySession[sessionID];
    if (current === null || typeof current !== 'object') {
      draft.bySession[sessionID] = { running: false, last: null, expectApplied: false, started: false };
    }
    mutate(draft.bySession[sessionID]);
  });
}

function commandTitle(entry, sessionID, fill) {
  if (entry.running === true) return 'Cremating memory trash…';
  if (entry.last !== null && entry.last !== undefined) {
    return `${BASE_TITLE} · ${status.passLabel(entry.last)}`;
  }
  if (sessionID !== null && fill.percent !== null) return `${BASE_TITLE} · ${fill.percent}% ctx`;
  return BASE_TITLE;
}

export default {
  id: 'cremator-opencode-tui',
  setup(context) {
    const [store, setStore] = context.storage.memory('cremator-status', {
      initial: { bySession: {} },
    });

    const unsubscribe = [];

    unsubscribe.push(context.data.on(EVENTS.started, (event) => {
      const data = payload(event);
      if (data.trigger !== 'manual') return;
      update(setStore, data.sessionID, (entry) => {
        entry.running = true;
        entry.expectApplied = true;
        entry.started = true;
      });
      context.ui.toast.show({ message: 'Cremating memory trash…', variant: 'info' });
    }));

    unsubscribe.push(context.data.on(EVENTS.ended, (event) => {
      const data = payload(event);
      const fired = data.fired === true;
      update(setStore, data.sessionID, (entry) => {
        entry.running = false;
        if (!fired) entry.expectApplied = false;
      });
      if (fired) {
        context.ui.toast.show({
          message: `Cremation asked ${whole(data.rows)} row(s); removals apply at the next step.`,
          variant: 'info',
        });
        return;
      }
      context.ui.toast.show({
        message: status.refusalText(words(data.reason, 'no-fire')),
        variant: words(data.reason, 'no-fire') === 'ask-failed' ? 'error' : 'info',
      });
    }));

    unsubscribe.push(context.data.on(EVENTS.failed, (event) => {
      const data = payload(event);
      update(setStore, data.sessionID, (entry) => {
        entry.running = false;
        entry.expectApplied = false;
      });
      const reason = words(data.reason, 'no reason given');
      const failure = reason === 'error' || reason === 'ask-failed';
      context.ui.toast.show({
        message: failure ? 'Cremation failed.' : status.refusalText(reason),
        variant: failure ? 'error' : 'info',
      });
    }));

    unsubscribe.push(context.data.on(EVENTS.applied, (event) => {
      const data = payload(event);
      const expected = entryOf(store, data.sessionID).expectApplied === true;
      const last = {
        removals: whole(data.removals),
        bytes: whole(data.bytes),
        keptLines: whole(data.keptLines),
        droppedLines: whole(data.droppedLines),
      };
      update(setStore, data.sessionID, (entry) => {
        entry.last = last;
        entry.expectApplied = false;
      });
      if (!expected) return;
      context.ui.toast.show({ message: `Removed ${status.passLabel(last)}.`, variant: 'success' });
    }));

    context.keymap.layer(() => {
      const route = context.ui.router.current();
      const sessionID = route.type === 'session' ? route.sessionID : null;
      const entry = entryOf(store, sessionID);
      const session = sessionID === null ? undefined : context.data.session.get(sessionID);
      const boundary = session === undefined || session.revert === undefined
        ? undefined
        : session.revert.messageID;
      const fill = status.contextStatus({
        messages: sessionID === null ? [] : context.data.session.message.list(sessionID),
        limit: modelLimit(context, session),
        boundary,
      });
      return {
        mode: 'global',
        commands: [{
          id: 'cremator-opencode.cremate',
          title: commandTitle(entry, sessionID, fill),
          description: 'Run one CREMATOR table pass now.',
          group: 'CREMATOR',
          palette: true,
          slash: { name: 'cremate' },
          run: async () => {
            const current = context.ui.router.current();
            if (current.type !== 'session') {
              context.ui.toast.show({ message: 'Open a session first.' });
              return;
            }
            update(setStore, current.sessionID, (entry) => {
              entry.started = false;
            });
            try {
              await callCremate(context, current.sessionID);
            } catch (error) {
              if (entryOf(store, current.sessionID).started === true) return;
              context.ui.toast.show({
                message: `Cremation failed: ${error instanceof Error ? error.message : String(error)}`,
                variant: 'error',
              });
            }
          },
        }],
      };
    });

    return () => {
      for (const off of unsubscribe) off();
    };
  },
};
