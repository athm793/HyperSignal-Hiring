import cron from "node-cron";
import { runClientSources } from "./ingest.ts";
import { deliver, deliverSignals, isRealtime } from "./delivery.ts";
import { runClientSignals } from "./signals/index.ts";
import { dbGetSettings, dbPurgeOldJobs, dbSweepClosed, dbPurgeRuns } from "./db.ts";
import type { ClientConfig } from "./types.ts";

let tasks: cron.ScheduledTask[] = [];

/** Daily 3am maintenance: close expired/disappeared jobs, then (if enabled) hard-purge old ones. */
function startMaintenance(): void {
  tasks.push(cron.schedule("0 3 * * *", () => {
    const swept = dbSweepClosed();
    if (swept.expired || swept.stale) console.log(`[retention] closed ${swept.expired} expired + ${swept.stale} stale job(s)`);
    const prunedRuns = dbPurgeRuns(30); // fetch-run history: keep 30 days
    if (prunedRuns) console.log(`[retention] pruned ${prunedRuns} old fetch-run record(s)`);
    const s = dbGetSettings();
    if (s.retentionMode !== "delete") return;
    const removed = dbPurgeOldJobs(s.retentionDays);
    if (removed) console.log(`[retention] purged ${removed} job(s) older than ${s.retentionDays} days`);
  }));
}

/**
 * One cron per client (client.refreshCron, default hourly) that runs ALL of its
 * materialized sources. Scheduled-delivery clients also get a digest cron.
 */
export function startSchedules(clients: ClientConfig[]): number {
  let n = 0;
  startMaintenance(); // daily retention purge (no-op unless retentionMode = delete)
  for (const client of clients) {
    if (!client.active) continue;
    const refresh = client.refreshCron && cron.validate(client.refreshCron) ? client.refreshCron : "0 * * * *";

    tasks.push(cron.schedule(refresh, async () => {
      // Never let a failed scheduled fetch escape as an unhandled rejection — log and let the next
      // cron fire try again. (The manual route has its own .catch; this is the cron equivalent.)
      try { await runClientSources(client, clients, undefined, { scheduled: true }); }
      catch (e) { console.error(`[scheduler] ${client.name} fetch failed: ${(e as Error).message}`); }
      // Non-hiring signals (velocity, tech changes, …) for clients that enabled them: run the
      // producers over the client's domains, then deliver new signals through the same webhook.
      if (client.signals?.length) {
        try {
          const fresh = await runClientSignals(client);
          if (fresh && isRealtime(client)) await deliverSignals(client);
        } catch (e) { console.error(`[scheduler] ${client.name} signals failed: ${(e as Error).message}`); }
      }
    }));
    n++;
    console.log(`[scheduler] ${client.name} refreshes "${refresh}"`);

    if (!isRealtime(client) && client.delivery?.schedule && cron.validate(client.delivery.schedule)) {
      tasks.push(cron.schedule(client.delivery.schedule, async () => {
        try {
          const sent = await deliver(client);
          const sentSig = client.signals?.length ? await deliverSignals(client) : 0;
          if (sent || sentSig) console.log(`[deliver] ${client.name}: ${sent} matches + ${sentSig} signals (scheduled digest)`);
        } catch (e) { console.error(`[deliver] ${client.name} digest failed: ${(e as Error).message}`); }
      }));
      n++;
      console.log(`[scheduler] delivery digest @${client.name} on "${client.delivery.schedule}"`);
    }
  }
  return n;
}

export function stopSchedules(): void {
  for (const t of tasks) t.stop();
  tasks = [];
}
