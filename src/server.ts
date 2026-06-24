import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { db, queryMatches, countMatches, dbGetSettings, dbSaveSettings, dbCountOldJobs, dbPurgeOldJobs, DEFAULT_SETTINGS, type MatchFilter, type AppSettings } from "./db.ts";
import { getClientRaw, saveClient, deleteClient, renameClient } from "./config.ts";
import { getClients, reload } from "./engine.ts";
import { runClientSources } from "./ingest.ts";
import { materializeSources } from "./materialize.ts";

const FETCH_COOLDOWN_MS = 5 * 60 * 1000; // 5 min between manual fetches
const lastManualFetch = new Map<string, number>();
const fetchInProgress = new Set<string>();
const cooldownRemaining = (name: string) => Math.max(0, FETCH_COOLDOWN_MS - (Date.now() - (lastManualFetch.get(name) ?? 0)));

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, "..", "web");

export function startServer(port: number): void {
  const app = express();
  app.use(express.json());
  app.use(express.static(WEB_DIR));

  app.get("/api/matches", (req, res) => {
    const q = req.query;
    const limit = q.limit ? Math.min(Number(q.limit), 200) : 25;
    const offset = q.offset ? Math.max(Number(q.offset), 0) : 0;
    const settings = dbGetSettings();
    const filter: MatchFilter = {
      client: q.client ? String(q.client) : undefined,
      source: q.source ? String(q.source) : undefined,
      state: q.state ? String(q.state) : undefined,
      remote: q.remote === "1" ? true : q.remote === "0" ? false : undefined,
      sinceHours: q.sinceHours ? Number(q.sinceHours) : undefined,
      postedWithinDays: q.postedWithinDays ? Number(q.postedWithinDays) : undefined,
      // retention "hide" mode quietly drops jobs older than the cutoff from the dashboard
      hideOlderThanDays: settings.retentionMode === "hide" ? settings.retentionDays : undefined,
      q: q.q ? String(q.q) : undefined,
    };
    res.json({ total: countMatches(filter), limit, offset, items: queryMatches({ ...filter, limit, offset }) });
  });

  app.get("/api/stats", (req, res) => {
    const client = req.query.client ? String(req.query.client) : null;
    const cp = client ? [client] : [];
    const mWhere = client ? "WHERE m.client = ?" : "";
    const totalJobs = (db.prepare("SELECT COUNT(*) c FROM raw_jobs").get() as any).c;
    const totalMatches = (db.prepare(`SELECT COUNT(*) c FROM matches m ${mWhere}`).get(...cp) as any).c;
    const bySource = db.prepare(
      `SELECT substr(j.source,1,instr(j.source||':',':')-1) src, COUNT(*) c
       FROM matches m JOIN raw_jobs j ON j.id=m.job_id ${mWhere} GROUP BY src ORDER BY c DESC`).all(...cp);
    const byClient = db.prepare("SELECT client, COUNT(*) c FROM matches GROUP BY client ORDER BY c DESC").all();
    const byState = db.prepare(
      `SELECT j.state, COUNT(*) c FROM matches m JOIN raw_jobs j ON j.id=m.job_id
       WHERE j.state IS NOT NULL ${client ? "AND m.client = ?" : ""} GROUP BY j.state ORDER BY c DESC LIMIT 15`).all(...cp);
    const topCompanies = db.prepare(
      `SELECT client, company, open_roles, has_repeat FROM company_rollup
       WHERE open_roles >= 2 ${client ? "AND client = ?" : ""} ORDER BY open_roles DESC LIMIT 25`).all(...cp);
    res.json({ client, totalJobs, totalMatches, bySource, byClient, byState, topCompanies });
  });

  // Configured clients + setup summary + live match counts (drives the view tabs).
  app.get("/api/config", (_req, res) => {
    const counts = db.prepare("SELECT client, COUNT(*) c FROM matches GROUP BY client").all() as { client: string; c: number }[];
    const cmap = new Map(counts.map((r) => [r.client, r.c]));
    res.json(getClients().map((c) => ({
      name: c.name, active: c.active,
      sources: c.sources, sourceCount: c.sources.length,
      keywords: c.search?.keywords?.length ?? 0,
      location: c.search?.location ?? null,
      remote: c.search?.remote ?? "any",
      jobTypes: c.search?.jobTypes ?? [],
      datePostedDays: c.search?.datePostedDays ?? 0,
      category: c.search?.category ?? null,
      seniority: c.search?.seniority ?? "any",
      searchDepth: c.search?.searchDepth ?? "deep",
      hasWebhook: !!c.delivery?.webhook_url, deliveryMode: c.delivery?.mode ?? "realtime",
      deliverySchedule: c.delivery?.schedule ?? null,
      matches: cmap.get(c.name) ?? 0,
    })));
  });

  // ---- App settings (job retention + webhook batching) ----
  app.get("/api/settings", (_req, res) => {
    const s = dbGetSettings();
    res.json({ ...s, oldJobCount: dbCountOldJobs(s.retentionDays) });
  });
  app.put("/api/settings", (req, res) => {
    const b = req.body ?? {};
    const mode = ["off", "hide", "delete"].includes(b.retentionMode) ? b.retentionMode : DEFAULT_SETTINGS.retentionMode;
    const days = Math.max(1, Math.min(3650, Number(b.retentionDays) || DEFAULT_SETTINGS.retentionDays));
    const batch = Math.max(0, Math.min(10000, Number(b.webhookBatchSize) ?? DEFAULT_SETTINGS.webhookBatchSize));
    const next: AppSettings = { retentionMode: mode, retentionDays: days, webhookBatchSize: batch };
    dbSaveSettings(next);
    res.json({ ok: true, ...next, oldJobCount: dbCountOldJobs(days) });
  });
  // Live count of jobs older than ?days (for the settings preview, before saving).
  app.get("/api/jobs/old-count", (req, res) => {
    const days = Math.max(1, Number(req.query.days) || dbGetSettings().retentionDays);
    res.json({ days, count: dbCountOldJobs(days) });
  });
  // Manual one-off purge of jobs older than ?days (defaults to the configured retentionDays).
  app.post("/api/jobs/purge-old", (req, res) => {
    const s = dbGetSettings();
    const days = Math.max(1, Number(req.query.days) || s.retentionDays);
    const removed = dbPurgeOldJobs(days);
    reload({ backfill: false });
    res.json({ ok: true, removed, days });
  });

  // Full editable config for one client (stored form, pre env-interpolation).
  app.get("/api/clients/:name", (req, res) => {
    const cfg = getClientRaw(req.params.name);
    if (!cfg) return res.status(404).json({ error: "not found" });
    res.json(cfg);
  });

  // Create or update a client. Validates, persists, hot-reloads schedules + backfills.
  app.put("/api/clients/:name", (req, res) => {
    try {
      const oldName = req.params.name;
      const body = req.body ?? {};
      const saved = body.name && body.name !== oldName
        ? renameClient(oldName, body)            // rename (keeps match history)
        : saveClient({ ...body, name: oldName });
      reload();
      res.json({ ok: true, name: saved.name });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post("/api/clients", (req, res) => {
    try {
      const saved = saveClient(req.body);
      reload();
      res.json({ ok: true, name: saved.name });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.delete("/api/clients/:name", (req, res) => {
    deleteClient(req.params.name);
    reload({ backfill: false });
    res.json({ ok: true });
  });

  // Manual "Fetch New Jobs": current button state (cooldown / running).
  app.get("/api/clients/:name/fetch-status", (req, res) => {
    const name = req.params.name;
    res.json({ inProgress: fetchInProgress.has(name), cooldownMs: cooldownRemaining(name), cooldownTotalMs: FETCH_COOLDOWN_MS });
  });

  // Manual fetch with live progress over Server-Sent Events. ?override=1 skips cooldown.
  app.get("/api/clients/:name/fetch-stream", async (req, res) => {
    const name = req.params.name;
    const override = req.query.override === "1";
    const client = getClients().find((c) => c.name === name);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    if (!client) { send("error", { message: "Client not found" }); return res.end(); }
    if (fetchInProgress.has(name)) { send("error", { message: "A fetch is already running for this client." }); return res.end(); }
    const rem = cooldownRemaining(name);
    if (rem > 0 && !override) { send("cooldown", { remainingMs: rem }); return res.end(); }

    fetchInProgress.add(name);
    send("start", { client: name, total: materializeSources(client).length });
    try {
      const totals = await runClientSources(client, getClients(), (p) => send("progress", p));
      lastManualFetch.set(name, Date.now());
      send("done", { ...totals, cooldownMs: FETCH_COOLDOWN_MS });
    } catch (e) {
      send("error", { message: (e as Error).message });
    } finally {
      fetchInProgress.delete(name);
      res.end();
    }
  });

  // Send a sample payload to a webhook URL to verify it works.
  app.post("/api/test-webhook", async (req, res) => {
    const url = String(req.body?.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: "Provide a valid http(s) URL" });
    try {
      const client = req.body?.client ?? "test";
      const r = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "HyperSignal-Hiring/1.0",
          "X-HyperSignal-Event": "matches.new",
          "X-HyperSignal-Client": String(client),
          "X-HyperSignal-Delivery": "test-delivery",
          "X-HyperSignal-Batch": "1/1",
          "X-HyperSignal-Count": "1",
        },
        body: JSON.stringify({
          event: "matches.new", client, delivery_id: "test-delivery", test: true,
          batch: { index: 1, total: 1, size: 1 }, count: 1, total_count: 1,
          signals: [{
            id: "test", company: "Acme Co", title: "Customer Support Specialist", location: "Austin, TX",
            state: "TX", remote: false, source: "test", url: "https://example.com/job",
            posted_at: new Date(Date.now() - 86400e3).toISOString(), first_seen_at: new Date().toISOString(),
            match_reason: "test payload",
          }],
        }),
      });
      res.json({ ok: r.ok, status: r.status });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.listen(port, () => console.log(`[server] dashboard on http://localhost:${port}`));
}
