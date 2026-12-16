
'use strict';

const TOKEN_FIELDS = Object.freeze(['input', 'output', 'reasoning']);
const CACHE_FIELDS = Object.freeze(['read', 'write']);

const KB = 1024;
const MB = 1024 * 1024;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function usedTokens(message) {
  if (!isObject(message)) return null;
  const tokens = message.tokens;
  if (!isObject(tokens)) return null;
  let total = 0;
  for (const field of TOKEN_FIELDS) total += count(tokens[field]);
  const cache = tokens.cache;
  for (const field of CACHE_FIELDS) total += count(isObject(cache) ? cache[field] : 0);
  return total;
}

function lastAssistantWithUsage(messages, boundaryMessageID) {
  if (!Array.isArray(messages) || messages.length === 0) return null;

  let start = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isObject(message) && message.type === 'compaction' && message.status === 'completed') {
      start = index + 1;
      break;
    }
  }

  let end = messages.length;
  if (typeof boundaryMessageID === 'string' && boundaryMessageID !== '') {
    const boundary = messages.findIndex((message) => isObject(message) && message.id === boundaryMessageID);
    if (boundary >= 0) end = boundary;
  }

  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index];
    if (!isObject(message)) continue;
    if (message.type !== 'assistant') continue;
    if (!isObject(message.tokens)) continue;
    return message;
  }
  return null;
}

function contextStatus(input) {
  const source = isObject(input) ? input : {};
  const used = usedTokens(lastAssistantWithUsage(source.messages, source.boundary));
  const limit = source.limit;
  if (used === null || typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return { used: null, limit: null, percent: null };
  }
  const percent = Math.round((used / limit) * 100);
  return { used, limit, percent: percent < 0 ? 0 : percent > 100 ? 100 : percent };
}

function oneDecimal(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatBytes(bytes) {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value >= MB) return `${oneDecimal(value / MB)} MB`;
  if (value >= KB) return `${oneDecimal(value / KB)} KB`;
  return `${Math.round(value)} B`;
}

function passLabel(pass) {
  const source = isObject(pass) ? pass : {};
  const removals = typeof source.removals === 'number' && Number.isFinite(source.removals) && source.removals > 0
    ? Math.floor(source.removals)
    : 0;
  const bytes = count(source.bytes);
  const keptLines = Math.floor(count(source.keptLines));
  const droppedLines = Math.floor(count(source.droppedLines));
  const head = `${removals} ${removals === 1 ? 'unit' : 'units'}`;
  if (droppedLines > 0) {
    const bytesPart = bytes > 0 ? ` · ~${formatBytes(bytes)}` : '';
    const linesPart = `kept ${keptLines} of ${keptLines + droppedLines} lines (${droppedLines} dropped)`;
    return `${head}${bytesPart} · ${linesPart}`;
  }
  return `${head} · ~${formatBytes(bytes)}`;
}

const REFUSAL_TEXT = Object.freeze({
  'no-rows': 'Nothing to cremate.',
  'no-session': 'No chat request to cremate yet.',
  'no-array': 'No chat request to cremate yet.',
  'ask-off': 'Cremation is off for this install.',
  'ask-in-flight': 'A cremation is already running.',
  'ask-standdown': 'Cremation skipped: the ledger is not healthy.',
  'claimed-unit': 'Nothing new to cremate.',
  'claimed-revision': 'This request was already cremated.',
  'request-unreadable': 'The saved request could not be read.',
  'closing': 'Cremation is shutting down.',
  'no-fire': 'Nothing was removed.',
  'ask-failed': 'The cremation ask failed; nothing was removed.',
  'busy': 'A cremation is already running.',
});

function refusalText(reason) {
  const named = typeof reason === 'string' && reason !== '' ? reason : 'no reason given';
  return REFUSAL_TEXT[named] ?? `Cremation: ${named}.`;
}

module.exports = {
  usedTokens,
  lastAssistantWithUsage,
  contextStatus,
  formatBytes,
  passLabel,
  refusalText,
};
