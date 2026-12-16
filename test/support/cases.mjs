
import { appendFileSync } from 'node:fs';
import { mock as nodeMock, test as nodeTest } from 'node:test';

const cases = [];
const hooks = { before: [], after: [], beforeEach: [], afterEach: [] };
const suites = [];

function record(name, optionsOrFn, maybeFn) {
  const options = typeof optionsOrFn === 'function' ? {} : (optionsOrFn ?? {});
  const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;
  if (typeof fn !== 'function') throw new TypeError(`case "${name}": body is not a function`);
  cases.push({ name, fn, skip: options.skip, timeout: options.timeout });
}

export function test(name, optionsOrFn, maybeFn) {
  record(name, optionsOrFn, maybeFn);
}

export function it(name, optionsOrFn, maybeFn) {
  const options = typeof optionsOrFn === 'function' ? {} : (optionsOrFn ?? {});
  const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;
  const label = suites.length ? `${suites.join(' > ')} > ${name}` : name;
  record(label, options, fn);
}

export function describe(name, fn) {
  suites.push(name);
  try {
    fn();
  } finally {
    suites.pop();
  }
}

export function before(fn) { hooks.before.push(fn); }
export function after(fn) { hooks.after.push(fn); }
export function beforeEach(fn) { hooks.beforeEach.push(fn); }
export function afterEach(fn) { hooks.afterEach.push(fn); }

class CaseSkip extends Error {
  constructor(reason) {
    super(String(reason ?? 'skipped'));
    this.name = 'CaseSkip';
  }
}

function trace(line) {
  const file = process.env['CREMATOR_CASE_TRACE'];
  if (!file) return;
  try { appendFileSync(file, line + '\n'); } catch {  }
}

function label(name, error) {
  const named = error instanceof Error ? error : new Error(String(error));
  if (!named.message.startsWith(`case: ${name}`)) named.message = `case: ${name}: ${named.message}`;
  return named;
}

function context(t, cleanups, name) {
  return {
    after: (fn) => { cleanups.push(fn); },
    diagnostic: (message) => { t.diagnostic(String(message)); },
    skip: (reason) => { throw new CaseSkip(reason); },
    todo: () => { throw new CaseSkip('todo'); },
    mock: nodeMock,
    name,
  };
}

async function runCleanups(cleanups) {
  let first;
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup(); } catch (error) { first ??= error; }
  }
  if (first) throw first;
}

function resetMocks() {
  try { nodeMock.restoreAll(); } catch {  }
  try { nodeMock.timers.reset(); } catch {  }
}

async function runCase(entry, t) {
  const cleanups = [];
  const caseContext = context(t, cleanups, entry.name);
  try {
    if (!entry.timeout) {
      await entry.fn(caseContext);
      return { skipped: false };
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`timed out after ${entry.timeout}ms`));
      }, entry.timeout);
      Promise.resolve().then(() => entry.fn(caseContext)).then(
        (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
        (error) => { if (settled) return; settled = true; clearTimeout(timer); reject(error); },
      );
    });
    return { skipped: false };
  } catch (error) {
    if (error instanceof CaseSkip) return { skipped: true, reason: error.message };
    throw error;
  } finally {
    try { await runCleanups(cleanups); } finally { resetMocks(); }
  }
}

const CASE_FILTER_ENV = 'CREMATOR_CASE_FILTER';
const NAME_PATTERN_FLAG = '--test-name-pattern';

function caseFilter() {
  const filter = process.env[CASE_FILTER_ENV];
  return typeof filter === 'string' && filter !== '' ? filter : null;
}

function seesNamePatternFlag() {
  return process.execArgv.some(
    arg => arg === NAME_PATTERN_FLAG || arg.startsWith(`${NAME_PATTERN_FLAG}=`),
  );
}

if (seesNamePatternFlag()) {
  throw new Error(`${NAME_PATTERN_FLAG} cannot select a case here (a file has one test titled `
    + `after its path); set ${CASE_FILTER_ENV}=<text> to filter cases by name.`);
}

export function runSuite(title) {
  nodeTest(title, async (t) => {
    const filter = caseFilter();
    const selected = filter === null ? cases : cases.filter(entry => entry.name.includes(filter));
    if (filter !== null && selected.length === 0) {
      throw new Error(`case filter "${filter}" selected zero cases in ${title}; `
        + 'the run selected nothing');
    }
    if (!cases.length) return;
    try {
      for (const hook of hooks.before) await hook(t);
      let skipped = 0;
      let ran = 0;
      for (const entry of selected) {
        if (entry.skip) {
          skipped += 1;
          t.diagnostic(`skipped: ${entry.name}: ${String(entry.skip)}`);
          trace(`skip\t${title}\t${entry.name}\t${String(entry.skip)}`);
          continue;
        }
        for (const hook of hooks.beforeEach) await hook(t);
        let outcome;
        try {
          outcome = await runCase(entry, t);
        } catch (error) {
          trace(`fail\t${title}\t${entry.name}\t`);
          throw label(entry.name, error);
        }
        if (outcome.skipped) {
          skipped += 1;
          t.diagnostic(`skipped: ${entry.name}: ${outcome.reason}`);
          trace(`skip\t${title}\t${entry.name}\t${outcome.reason}`);
        } else {
          ran += 1;
          trace(`pass\t${title}\t${entry.name}\t`);
          if (filter !== null) t.diagnostic(`case filter "${filter}": ran ${entry.name}`);
        }
        for (const hook of hooks.afterEach) await hook(t);
      }
      if (filter !== null) {
        t.diagnostic(`case filter "${filter}": ran ${ran} case(s), skipped ${skipped} case(s), `
          + `${cases.length - selected.length} case(s) did not match`);
      }
      if (skipped) t.diagnostic(`${skipped} case(s) skipped`);
    } finally {
      for (const hook of hooks.after) await hook(t);
    }
  });
}

