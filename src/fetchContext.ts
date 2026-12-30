// WHICH LIST is being read right now, and whether it was read to its end.
//
// The job-close sweep must tell "we looked and the posting is gone" from "we never looked". That
// takes two records: which list last saw each job (raw_jobs.origin_key) and when each list was last
// read COMPLETELY (source_fetches). This module supplies both.
//
// The unit matters as much as the fact. One source config reads many lists: a watchlist chunk is 25
// companies, a client has several boards. When the record was kept per source TYPE ("ats@acme"), one
// board that answered vouched for every board that did not, and their live postings were closed two
// weeks later. So the key is type@owner|unit, where the unit is the company, the board, or the exact
// search.
//
// "Completely" matters too. A scheduled run stops at the first page of postings it already has. That
// is a good way to find NEW jobs and no evidence at all about the ones on page two.
//
// AsyncLocalStorage because eight or more sources are in flight at once: a module-level variable would
// credit whichever started last. Outside a fetch (a repair script, a test, an import) every call here
// is a no-op, and a job with no recorded list is never closed.
import { AsyncLocalStorage } from "node:async_hooks";

interface Scan { source: string; unit: string; units: Map<string, { complete: boolean; full: boolean }> }
const store = new AsyncLocalStorage<Scan>();
const stopper = new AsyncLocalStorage<() => boolean>();

/** The key of the list being read: the one named, or the source's own. Null outside a fetch. */
export function currentSourceKey(unit?: string | null): string | null {
  const s = store.getStore();
  return s ? `${s.source}|${unit || s.unit}` : null;
}

/** Has the owner pressed Stop on this run? Long scans ask between pages. */
export const scanStopRequested = (): boolean => stopper.getStore()?.() ?? false;
/** The same question, to be asked later from outside this run (a queue it is waiting in). */
export const stopCheck = (): (() => boolean) | undefined => stopper.getStore();
export const withStop = <T>(shouldStop: () => boolean, fn: () => Promise<T>): Promise<T> => stopper.run(shouldStop, fn);

/**
 * Say how one list was read.
 *   complete — every posting on it was seen, so one that is missing is gone.
 *   full     — it was read as deep as the settings allow, even if that is not to the end (a page cap).
 *              Schedules use this to know when the next deep read is due.
 * Reported twice for one unit, the worse answer stands.
 */
export function reportScan(r: { unit?: string; complete: boolean; full?: boolean }): void {
  const s = store.getStore();
  if (!s) return;
  const unit = r.unit || s.unit, was = s.units.get(unit), full = r.full ?? r.complete;
  s.units.set(unit, { complete: r.complete && (was?.complete ?? true), full: full && (was?.full ?? true) });
}

/** Run `fn` with every job it stores attributed to this source. Returns what was reported inside. */
export async function withScan<T>(scan: { source: string; unit: string; shouldStop?: () => boolean }, fn: () => Promise<T>): Promise<T> {
  return store.run({ source: scan.source, unit: scan.unit, units: new Map() }, () => withStop(scan.shouldStop ?? (() => false), fn));
}

/** Every list reported on so far in this scan, by full key. */
export function scannedLists(): Array<{ key: string; complete: boolean; full: boolean }> {
  const s = store.getStore();
  return s ? [...s.units].map(([unit, r]) => ({ key: `${s.source}|${unit}`, ...r })) : [];
}
