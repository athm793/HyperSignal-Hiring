// Boot: seed+load config, schedule, serve dashboard. Fetching happens on the per-client
// schedules (and the manual "Fetch New Jobs" button) — NOT synchronously on boot, so a
// scraper error can never take down the dashboard.
import { init, getClients } from "./engine.ts";
import { runAllOnce } from "./ingest.ts";
import { startServer } from "./server.ts";

// A stray scraper/browser error must never crash the server.
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e));

const clients = init(); // seed YAML → DB, load, schedule, backfill
if (!clients.length) {
  console.error("No client configs found. Add one via the dashboard or in clients/*.yaml.");
}
console.log(`Loaded ${clients.length} client(s): ${clients.map((c) => c.name).join(", ") || "(none)"}`);

const port = Number(process.env.PORT ?? 4000);
startServer(port);
console.log(`Scheduler live. Dashboard: http://localhost:${port}`);

// Optional immediate fetch — OFF by default (the schedules handle ongoing fetching, and an
// immediate deep scrape would block the browser queue + slow interactive actions). Opt in with
// INITIAL_FETCH=1. Runs in the background and swallows errors so it can't crash the process.
if (process.env.INITIAL_FETCH === "1") {
  console.log("Running initial ingest cycle in background…");
  runAllOnce(getClients())
    .then(() => console.log("Initial ingest done."))
    .catch((e) => console.error("Initial ingest failed:", (e as Error).message));
}
