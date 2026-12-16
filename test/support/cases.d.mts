/** The per-case test context the grouping helper passes to a case body. */
import type { MockTracker } from 'node:test';

export interface CaseContext {
  after(cleanup: () => unknown): void;
  diagnostic(message: unknown): void;
  skip(reason?: unknown): never;
  todo(reason?: unknown): never;
  mock: MockTracker;
  name: string;
}

export function test(name: string, body: (t: CaseContext) => unknown): void;
export function test(name: string, options: { skip?: unknown; only?: boolean; timeout?: number }, body: (t: CaseContext) => unknown): void;
export function it(name: string, body: (t: CaseContext) => unknown): void;
export function it(name: string, options: { skip?: unknown; only?: boolean; timeout?: number }, body: (t: CaseContext) => unknown): void;
export function describe(name: string, body: () => void): void;
export function before(hook: (t: CaseContext) => unknown): void;
export function after(hook: (t: CaseContext) => unknown): void;
export function beforeEach(hook: (t: CaseContext) => unknown): void;
export function afterEach(hook: (t: CaseContext) => unknown): void;
export function runSuite(title: string): void;
