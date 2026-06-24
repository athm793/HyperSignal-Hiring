// Boot: seed+load config, schedule, run one cycle, serve dashboard.
import { init, getClients } from "./engine.ts";
import { runAllOnce } from "./ingest.ts";
import { startServer } from "./server.ts";

const clients = init(); // seed YAML → DB, load, schedule, backfill
if (!clients.length) {
  console.error("No client configs found. Add one via the dashboard or in clients/*.yaml.");
}
console.log(`Loaded ${clients.length} client(s): ${clients.map((c) => c.name).join(", ") || "(none)"}`);

const port = Number(process.env.PORT ?? 4000);
startServer(port);

console.log("\nRunning initial ingest cycle...");
await runAllOnce(getClients());

console.log(`\nScheduler live. Dashboard: http://localhost:${port}\nPress Ctrl+C to stop.`);
