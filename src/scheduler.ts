import cron from "node-cron";
import { runClientSources } from "./ingest.ts";
import { deliver, isRealtime } from "./delivery.ts";
import type { ClientConfig } from "./types.ts";

let tasks: cron.ScheduledTask[] = [];

/**
 * One cron per client (client.refreshCron, default hourly) that runs ALL of its
 * materialized sources. Scheduled-delivery clients also get a digest cron.
 */
export function startSchedules(clients: ClientConfig[]): number {
  let n = 0;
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
