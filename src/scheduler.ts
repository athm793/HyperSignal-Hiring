import cron from "node-cron";
import { runClientSources } from "./ingest.ts";
import { deliver, isRealtime } from "./delivery.ts";
import { dbGetSettings, dbPurgeOldJobs } from "./db.ts";
import type { ClientConfig } from "./types.ts";

let tasks: cron.ScheduledTask[] = [];

/** Daily 3am maintenance: if retention is in "delete" mode, hard-purge jobs past the cutoff. */
function startMaintenance(): void {
  tasks.push(cron.schedule("0 3 * * *", () => {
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
      await runClientSources(client, clients);
    }));
    n++;
    console.log(`[scheduler] ${client.name} refreshes "${refresh}"`);

    if (!isRealtime(client) && client.delivery?.schedule && cron.validate(client.delivery.schedule)) {
      tasks.push(cron.schedule(client.delivery.schedule, async () => {
        const sent = await deliver(client);
        if (sent) console.log(`[deliver] ${client.name}: ${sent} signals (scheduled digest)`);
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
