// Central controller: holds the active client set and re-applies schedules when
// config changes (so UI edits take effect without a restart).
import { createHash } from "node:crypto";
import { loadClients, seedFromYaml } from "./config.ts";
import { startSchedules, stopSchedules } from "./scheduler.ts";
import { backfillMatches } from "./ingest.ts";
import { dbPurgeOrphans, dbBackfillDomains, dbSweepClosed, dbGetSettings, dbGetMeta, dbSetMeta } from "./db.ts";
import { setGateProfile } from "./sources/hcGate.ts";
import type { ClientConfig } from "./types.ts";

let clients: ClientConfig[] = [];

export function getClients(): ClientConfig[] {
  return clients;
}

// The full match reconcile (backfillMatches) walks every stored job × every client — cheap per call but
// O(jobs) overall, so on a big pool it's wasted work when nothing that affects matching has changed.
// Fingerprint ONLY the match-relevant config (name/active/kind/search — NOT delivery/cadence) so a plain
// restart, or a webhook/schedule-only edit, skips the reconcile entirely, while adding or editing a
// search/watchlist (which genuinely needs a backfill against historical jobs) still triggers it.
const FP_KEY = "matchBackfillFingerprint";
function matchFingerprint(cs: ClientConfig[]): string {
  const rel = cs
    .map((c) => ({ name: c.name, active: c.active !== false, kind: c.kind ?? "search", search: c.search ?? null }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash("sha1").update(JSON.stringify(rel)).digest("hex");
}

/** Reload config from the DB, restart all schedules, and (when the match config changed) backfill matches.
 *  `opts.force` runs the reconcile regardless of the fingerprint; `opts.backfill:false` skips it entirely. */
/** Reload configs and reconcile the DB to them. SYNCHRONOUS — every step blocks the event loop for
 *  its whole duration, and because node:sqlite is synchronous that is the whole server, not one
 *  route. Use it at boot (nothing is being served yet); everywhere else prefer reloadAsync. */
export function reload(opts: { backfill?: boolean; force?: boolean } = {}): ClientConfig[] {
  clients = loadClients();
  for (const step of reconcileSteps(opts)) step();
  return clients;
}

/** Same reconcile, yielding to the event loop between steps, so a config save does not freeze the
 *  dashboard for the whole sequence.
 *
 *  This SPLITS the freeze, it does not remove it. Measured on 24,563 jobs / 39,169 matches, one
 *  save produced spikes of 928 / 648 / 616 ms; the yields let health checks, page loads and SSE
 *  ticks through in between, but the longest single step is still a hard block. Removing that
 *  needs backfillMatches to commit in chunks, which means holding a write transaction across
 *  ticks — and with a synchronous driver another request CAN land mid-transaction, so it is a
 *  bigger change than it looks. Two of the three spikes are gone anyway: dbBackfillDomains now
 *  converges instead of rewriting 3,567 rows every time, and the match backfill is already gated
 *  on a config fingerprint. */
export async function reloadAsync(opts: { backfill?: boolean; force?: boolean } = {}): Promise<ClientConfig[]> {
  clients = loadClients();
  for (const step of reconcileSteps(opts)) {
    await new Promise((r) => setImmediate(r));
    const t = Date.now();
    step();
    const ms = Date.now() - t;
    if (ms > 250) console.log(`[engine] reconcile step blocked the loop for ${ms}ms`);
  }
  return clients;
}

/** The reconcile, as discrete steps so both entry points run exactly the same work in the same
 *  order — the async one just breathes between them. */
function reconcileSteps(opts: { backfill?: boolean; force?: boolean }): Array<() => void> {
  return [
    () => {
      const purged = dbPurgeOrphans(); // drop matches for clients that no longer exist
      if (purged) console.log(`[engine] purged ${purged} orphaned match(es) from deleted client(s)`);
    },
    () => {
      const filled = dbBackfillDomains(); // compute employer domain for any rows missing it
      if (filled) console.log(`[engine] backfilled domain on ${filled} job(s)`);
    },
    () => {
      const swept = dbSweepClosed(); // close expired / long-unseen jobs
      if (swept.expired || swept.stale) console.log(`[engine] closed ${swept.expired} expired + ${swept.stale} stale job(s)`);
    },
    () => { stopSchedules(); startSchedules(clients); },
    () => {
      if (opts.backfill === false) return;
      const fp = matchFingerprint(clients);
      if (opts.force || fp !== dbGetMeta(FP_KEY)) {
        backfillMatches(clients);
        dbSetMeta(FP_KEY, fp);
      } else {
        console.log("[engine] match config unchanged — skipping match backfill (nothing to reconcile)");
      }
    },
  ];
}

/** First boot: seed YAML → DB (for new clients), then reload. */
export function init(): ClientConfig[] {
  seedFromYaml();
  setGateProfile(dbGetSettings().fetchSpeed); // apply the saved speed dial before schedules start
  return reload();
}
