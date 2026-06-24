// Central controller: holds the active client set and re-applies schedules when
// config changes (so UI edits take effect without a restart).
import { loadClients, seedFromYaml } from "./config.ts";
import { startSchedules, stopSchedules } from "./scheduler.ts";
import { backfillMatches } from "./ingest.ts";
import type { ClientConfig } from "./types.ts";

let clients: ClientConfig[] = [];

export function getClients(): ClientConfig[] {
  return clients;
}

/** Reload config from the DB, restart all schedules, and backfill matches. */
export function reload(opts: { backfill?: boolean } = {}): ClientConfig[] {
  clients = loadClients();
  stopSchedules();
  startSchedules(clients);
  if (opts.backfill !== false) backfillMatches(clients);
  return clients;
}

/** First boot: seed YAML → DB (for new clients), then reload. */
export function init(): ClientConfig[] {
  seedFromYaml();
  return reload();
}
