// In-memory pub/sub for fetch activity. EVERY fetch — Client Monitoring search, Account Monitoring
// watchlist, or an Account Check — reports start/progress/done here, and the dashboard's /api/activity
// SSE feed renders it live (the in-view progress bar + the top-right "active fetches" dock). A tab that
// opens mid-fetch gets the current state from the snapshot, so it never misses an in-flight run.

export type FetchKind = "search" | "watchlist" | "account-check" | "signal-check";

export interface FetchActivity {
  key: string;          // unique id: clientKey(name) for monitoring, accountKey(id) for account checks
  client: string;       // display label (client/watchlist/check name)
  kind: FetchKind;      // drives the dock's type chip + which view shows it prominently
  phase: "running" | "done" | "error";
  total: number;        // units of work (keyword sources count 1 each; a watchlist counts each domain; a check counts each domain)
  completed: number;    // units finished
  fetched: number;      // postings seen (cumulative)
  fresh: number;        // NEW postings / hits found (cumulative) — the headline counter
  matched: number;      // matched against this client (cumulative)
  startedAt: number;    // epoch ms
  error?: string;
}

// Stable key builders so producers and the overlap guard agree on the map key.
export const clientKey = (name: string) => "client:" + name;
export const accountKey = (id: string) => "ac:" + id;

type Listener = (event: string, data: FetchActivity) => void;
const listeners = new Set<Listener>();
const active = new Map<string, FetchActivity>(); // keyed by FetchActivity.key

export function subscribeFetch(l: Listener): () => void { listeners.add(l); return () => { listeners.delete(l); }; }
/** Snapshot of in-flight fetches — sent to a newly-connected feed so it can catch up. */
export function activeFetches(): FetchActivity[] { return [...active.values()]; }

function broadcast(event: string, data: FetchActivity): void { for (const l of [...listeners]) { try { l(event, data); } catch { /* a dead listener must not break the run */ } } }

export function fetchStarted(key: string, info: { client: string; kind: FetchKind; total: number }): void {
  active.set(key, { key, client: info.client, kind: info.kind, phase: "running", total: info.total, completed: 0, fetched: 0, fresh: 0, matched: 0, startedAt: Date.now() });
  broadcast("start", active.get(key)!);
}
/** Correct the unit total after the run has already claimed its key. Needed because the overlap
 *  guard must claim the key synchronously (see runClientSources), but the real unit count is only
 *  known after an awaited ATS-discovery step. */
export function fetchSetTotal(key: string, total: number): void {
  const a = active.get(key);
  if (!a) return;
  a.total = total;
  broadcast("progress", a);
}
export function fetchProgress(key: string, p: { completed: number; fetched: number; fresh: number; matched: number }): void {
  const a = active.get(key);
  if (!a) return;
  a.completed = p.completed; a.fetched = p.fetched; a.fresh = p.fresh; a.matched = p.matched;
  broadcast("progress", a);
}
export function fetchDone(key: string, totals: { fetched: number; fresh: number; matched: number }, error?: string): void {
  const a = active.get(key);
  const done: FetchActivity = {
    key, client: a?.client ?? key, kind: a?.kind ?? "search",
    phase: error ? "error" : "done",
    total: a?.total ?? 0, completed: a?.total ?? 0,
    fetched: totals.fetched, fresh: totals.fresh, matched: totals.matched,
    startedAt: a?.startedAt ?? Date.now(), error,
  };
  active.delete(key);
  broadcast("done", done);
}
/** Is a fetch currently running for this key? (Used to prevent overlapping manual + scheduled runs.) */
export function isFetching(key: string): boolean { return active.has(key); }
/** Is ANY fetch running? Used by auto-quit so closing the window can't kill work in flight. */
export function isAnyFetching(): boolean { return active.size > 0; }
