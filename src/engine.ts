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
export function reload(opts: { backfill?: boolean; force?: boolean } = {}): ClientConfig[] {
  clients = loadClients();
  const purged = dbPurgeOrphans(); // drop matches/rollups for clients that no longer exist
  if (purged) console.log(`[engine] purged ${purged} orphaned match(es) from deleted client(s)`);
  const filled = dbBackfillDomains(); // compute employer domain for any rows missing it
  if (filled) console.log(`[engine] backfilled domain on ${filled} job(s)`);
  const swept = dbSweepClosed(); // close expired / long-unseen jobs
  if (swept.expired || swept.stale) console.log(`[engine] closed ${swept.expired} expired + ${swept.stale} stale job(s)`);
  stopSchedules();
  startSchedules(clients);
  if (opts.backfill !== false) {
    const fp = matchFingerprint(clients);
    if (opts.force || fp !== dbGetMeta(FP_KEY)) {
      backfillMatches(clients);
      dbSetMeta(FP_KEY, fp);
    } else {
      console.log("[engine] match config unchanged — skipping match backfill (nothing to reconcile)");
    }
  }
  return clients;
}

/** First boot: seed YAML → DB (for new clients), then reload. */
export function init(): ClientConfig[] {
  seedFromYaml();
  setGateProfile(dbGetSettings().fetchSpeed); // apply the saved speed dial before schedules start
  return reload();
}
