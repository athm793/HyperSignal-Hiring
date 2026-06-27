// In-memory pub/sub for fetch activity. EVERY fetch — manual ("Fetch New Jobs") or scheduled (cron) —
// reports start/progress/done here, and the dashboard's /api/activity SSE feed renders it live (a
// progress bar, a running "new jobs found" counter, and a completion notification). A tab that opens
// mid-fetch gets the current state from the snapshot, so it never misses an in-flight run.

export interface FetchActivity {
  client: string;
  phase: "running" | "done" | "error";
  total: number;        // sources to run for this client
  completed: number;    // sources finished
  fetched: number;      // postings seen (cumulative)
  fresh: number;        // NEW postings stored (cumulative) — the headline counter
  matched: number;      // matched against this client (cumulative)
  startedAt: number;    // epoch ms
  error?: string;
}

type Listener = (event: string, data: FetchActivity) => void;
const listeners = new Set<Listener>();
const active = new Map<string, FetchActivity>();

export function subscribeFetch(l: Listener): () => void { listeners.add(l); return () => { listeners.delete(l); }; }
/** Snapshot of in-flight fetches — sent to a newly-connected feed so it can catch up. */
export function activeFetches(): FetchActivity[] { return [...active.values()]; }

function broadcast(event: string, data: FetchActivity): void { for (const l of [...listeners]) { try { l(event, data); } catch { /* a dead listener must not break the run */ } } }

export function fetchStarted(client: string, total: number): void {
  active.set(client, { client, phase: "running", total, completed: 0, fetched: 0, fresh: 0, matched: 0, startedAt: Date.now() });
  broadcast("start", active.get(client)!);
}
export function fetchProgress(client: string, p: { completed: number; fetched: number; fresh: number; matched: number }): void {
  const a = active.get(client);
  if (!a) return;
  a.completed = p.completed; a.fetched = p.fetched; a.fresh = p.fresh; a.matched = p.matched;
  broadcast("progress", a);
}
export function fetchDone(client: string, totals: { fetched: number; fresh: number; matched: number }, error?: string): void {
  const a = active.get(client);
  const done: FetchActivity = {
    client, phase: error ? "error" : "done",
    total: a?.total ?? 0, completed: a?.total ?? 0,
    fetched: totals.fetched, fresh: totals.fresh, matched: totals.matched,
    startedAt: a?.startedAt ?? Date.now(), error,
  };
  active.delete(client);
  broadcast("done", done);
}
/** Is a fetch currently running for this client? (Used to prevent overlapping manual + scheduled runs.) */
export function isFetching(client: string): boolean { return active.has(client); }
