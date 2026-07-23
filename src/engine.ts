// Central controller: holds the active client set and re-applies schedules when
// config changes (so UI edits take effect without a restart).
import { loadClients, seedFromYaml } from "./config.ts";
import { startSchedules, stopSchedules } from "./scheduler.ts";
import { backfillMatches } from "./ingest.ts";
import { dbPurgeOrphans, dbBackfillDomains, dbSweepClosed, dbGetSettings } from "./db.ts";
import { setGateProfile } from "./sources/hcGate.ts";
import type { ClientConfig } from "./types.ts";

let clients: ClientConfig[] = [];

export function getClients(): ClientConfig[] {
  return clients;
}

/** Reload config from the DB, restart all schedules, and backfill matches. */
export function reload(opts: { backfill?: boolean } = {}): ClientConfig[] {
  clients = loadClients();
  const purged = dbPurgeOrphans(); // drop matches/rollups for clients that no longer exist
  if (purged) console.log(`[engine] purged ${purged} orphaned match(es) from deleted client(s)`);
  const filled = dbBackfillDomains(); // compute employer domain for any rows missing it
  if (filled) console.log(`[engine] backfilled domain on ${filled} job(s)`);
  const swept = dbSweepClosed(); // close expired / long-unseen jobs
  if (swept.expired || swept.stale) console.log(`[engine] closed ${swept.expired} expired + ${swept.stale} stale job(s)`);
  stopSchedules();
  startSchedules(clients);
  if (opts.backfill !== false) backfillMatches(clients);
  return clients;
}

/** First boot: seed YAML → DB (for new clients), then reload. */
export function init(): ClientConfig[] {
  seedFromYaml();
  setGateProfile(dbGetSettings().fetchSpeed); // apply the saved speed dial before schedules start
  return reload();
}
