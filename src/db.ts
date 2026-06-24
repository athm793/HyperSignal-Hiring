// SQLite via Node's built-in node:sqlite (no native build step).
// Isolated here so it can be swapped for Postgres/Neon if ever hosted.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RawJob, Match } from "./types.ts";

const DB_PATH = process.env.SIGNAL_DB ?? "data/signals.db";
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS raw_jobs (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    company TEXT,
    location TEXT,
    state TEXT,
    remote INTEGER DEFAULT 0,
    url TEXT,
    posted_at TEXT,
    seen_at TEXT DEFAULT (datetime('now')),
    raw TEXT,
    UNIQUE(source, external_id)
  );
  CREATE TABLE IF NOT EXISTS matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES raw_jobs(id),
    client TEXT NOT NULL,
    match_reason TEXT,
    delivered INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(job_id, client)
  );
  CREATE TABLE IF NOT EXISTS company_rollup (
    client TEXT NOT NULL,
    company TEXT NOT NULL,
    open_roles INTEGER DEFAULT 0,
    has_repeat INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (client, company)
  );
  CREATE TABLE IF NOT EXISTS clients (
    name TEXT PRIMARY KEY,
    config TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_seen ON raw_jobs(seen_at DESC);
  CREATE INDEX IF NOT EXISTS idx_matches_created ON matches(created_at DESC);
`);

// ---- Client config store (UI-editable; YAML seeds it once) ----
export function dbGetAllClientConfigs(): Array<{ name: string; config: string }> {
  return db.prepare("SELECT name, config FROM clients ORDER BY name").all() as Array<{ name: string; config: string }>;
}
export function dbGetClientConfig(name: string): string | null {
  const row = db.prepare("SELECT config FROM clients WHERE name = ?").get(name) as { config: string } | undefined;
  return row?.config ?? null;
}
export function dbClientExists(name: string): boolean {
  return !!db.prepare("SELECT 1 FROM clients WHERE name = ?").get(name);
}
const upsertClient = db.prepare(`
  INSERT INTO clients (name, config, updated_at) VALUES (?, ?, datetime('now'))
  ON CONFLICT(name) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at
`);
export function dbUpsertClientConfig(name: string, configJson: string): void {
  upsertClient.run(name, configJson);
}
export function dbDeleteClient(name: string): void {
  db.prepare("DELETE FROM clients WHERE name = ?").run(name);
  db.prepare("DELETE FROM matches WHERE client = ?").run(name);
  db.prepare("DELETE FROM company_rollup WHERE client = ?").run(name);
}
// ---- App settings (key/value) + job retention ----
export interface AppSettings {
  retentionMode: "off" | "hide" | "delete"; // off = keep+show all; hide = filter old from dashboard; delete = purge old
  retentionDays: number;                      // jobs older than this are hidden/deleted (by posted_at, else seen_at)
  webhookBatchSize: number;                   // max signals per webhook POST (0 = unlimited)
}
export const DEFAULT_SETTINGS: AppSettings = { retentionMode: "off", retentionDays: 30, webhookBatchSize: 100 };

export function dbGetSettings(): AppSettings {
  const rows = db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    retentionMode: (map.get("retentionMode") as AppSettings["retentionMode"]) || DEFAULT_SETTINGS.retentionMode,
    retentionDays: Number(map.get("retentionDays") ?? DEFAULT_SETTINGS.retentionDays),
    webhookBatchSize: Number(map.get("webhookBatchSize") ?? DEFAULT_SETTINGS.webhookBatchSize),
  };
}
const setSetting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
export function dbSaveSettings(s: AppSettings): void {
  setSetting.run("retentionMode", String(s.retentionMode));
  setSetting.run("retentionDays", String(s.retentionDays));
  setSetting.run("webhookBatchSize", String(s.webhookBatchSize));
}

/** How many jobs are older than `days` (by posted_at, falling back to seen_at). */
export function dbCountOldJobs(days: number): number {
  const row = db.prepare(
    "SELECT COUNT(*) c FROM raw_jobs WHERE COALESCE(posted_at, seen_at) < datetime('now', ?)",
  ).get(`-${days} days`) as { c: number };
  return row.c;
}
/** Hard-delete jobs older than `days` and their matches. Returns deleted job count. */
export function dbPurgeOldJobs(days: number): number {
  const cutoff = `-${days} days`;
  db.prepare(
    "DELETE FROM matches WHERE job_id IN (SELECT id FROM raw_jobs WHERE COALESCE(posted_at, seen_at) < datetime('now', ?))",
  ).run(cutoff);
  const res = db.prepare("DELETE FROM raw_jobs WHERE COALESCE(posted_at, seen_at) < datetime('now', ?)").run(cutoff);
  return Number(res.changes);
}

/** Purge matches + rollups whose client no longer exists (self-heal after deletes/races). */
export function dbPurgeOrphans(): number {
  const m = db.prepare("DELETE FROM matches WHERE client NOT IN (SELECT name FROM clients)").run();
  db.prepare("DELETE FROM company_rollup WHERE client NOT IN (SELECT name FROM clients)").run();
  return Number(m.changes);
}
/** Rename a client across config + matches + rollups (keeps its history). */
export function dbRenameClient(oldName: string, newName: string, configJson: string): void {
  db.prepare("INSERT INTO clients (name, config, updated_at) VALUES (?, ?, datetime('now'))").run(newName, configJson);
  db.prepare("DELETE FROM clients WHERE name = ?").run(oldName);
  db.prepare("UPDATE matches SET client = ? WHERE client = ?").run(newName, oldName);
  db.prepare("UPDATE company_rollup SET client = ? WHERE client = ?").run(newName, oldName);
}

const insertJob = db.prepare(`
  INSERT OR IGNORE INTO raw_jobs
    (id, source, external_id, title, company, location, state, remote, url, posted_at, raw)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

/** Insert a job if new. Returns true when it was newly inserted (not a dupe). */
export function upsertJob(j: RawJob): boolean {
  const res = insertJob.run(
    j.id, j.source, j.externalId, j.title, j.company, j.location, j.state,
    j.remote ? 1 : 0, j.url, j.postedAt, JSON.stringify(j.raw ?? null),
  );
  return res.changes > 0;
}

const insertMatch = db.prepare(`
  INSERT OR IGNORE INTO matches (job_id, client, match_reason) VALUES (?, ?, ?)
`);

/** Record a match. Returns true if newly inserted for this (job, client). */
export function upsertMatch(m: Match): boolean {
  const res = insertMatch.run(m.jobId, m.client, m.matchReason);
  return res.changes > 0;
}

const undelivered = db.prepare(`
  SELECT m.id as match_id, m.client, m.match_reason as matchReason, j.*
  FROM matches m JOIN raw_jobs j ON j.id = m.job_id
  WHERE m.client = ? AND m.delivered = 0
  ORDER BY m.created_at ASC
`);
const markDelivered = db.prepare(`UPDATE matches SET delivered = 1 WHERE id = ?`);

export function getUndelivered(client: string): Array<Record<string, unknown>> {
  return undelivered.all(client) as Array<Record<string, unknown>>;
}
export function markMatchDelivered(matchId: number): void {
  markDelivered.run(matchId);
}

const markByJobClient = db.prepare("UPDATE matches SET delivered = 1 WHERE job_id = ? AND client = ?");
/** Mark a match delivered without sending (used by backfill so historical matches don't flood a new webhook). */
export function markMatchDeliveredByJobClient(jobId: string, client: string): void {
  markByJobClient.run(jobId, client);
}

/** Count distinct open roles per company for a client (hiring velocity). */
const companyCounts = db.prepare(`
  SELECT j.company as company,
         COUNT(DISTINCT j.title) as open_roles,
         (COUNT(*) > COUNT(DISTINCT j.title)) as has_repeat
  FROM matches m JOIN raw_jobs j ON j.id = m.job_id
  WHERE m.client = ? AND j.company IS NOT NULL AND j.company <> ''
  GROUP BY j.company
`);
const upsertRollup = db.prepare(`
  INSERT INTO company_rollup (client, company, open_roles, has_repeat, updated_at)
  VALUES (?, ?, ?, ?, datetime('now'))
  ON CONFLICT(client, company) DO UPDATE SET
    open_roles = excluded.open_roles,
    has_repeat = excluded.has_repeat,
    updated_at = excluded.updated_at
`);

export function refreshCompanyRollup(client: string): void {
  const rows = companyCounts.all(client) as Array<{ company: string; open_roles: number; has_repeat: number }>;
  for (const r of rows) {
    upsertRollup.run(client, r.company, r.open_roles, r.has_repeat ? 1 : 0);
  }
}

export interface MatchFilter {
  client?: string; source?: string; state?: string; remote?: boolean;
  sinceHours?: number; postedWithinDays?: number; q?: string; limit?: number; offset?: number;
  hideOlderThanDays?: number; // retention "hide" mode: drop jobs older than this (posted_at, else seen_at)
}

function buildWhere(opts: MatchFilter): { clause: string; params: (string | number | bigint | null)[] } {
  const where: string[] = [];
  const params: (string | number | bigint | null)[] = [];
  if (opts.client) { where.push("m.client = ?"); params.push(opts.client); }
  if (opts.source) {
    const srcs = opts.source.split(",").map((s) => s.trim()).filter(Boolean);
    if (srcs.length) {
      where.push("(" + srcs.map(() => "j.source LIKE ?").join(" OR ") + ")");
      for (const s of srcs) params.push(s + "%");
    }
  }
  if (opts.state) { where.push("j.state = ?"); params.push(opts.state); }
  if (opts.remote !== undefined) { where.push("j.remote = ?"); params.push(opts.remote ? 1 : 0); }
  if (opts.sinceHours) { where.push("m.created_at >= datetime('now', ?)"); params.push(`-${opts.sinceHours} hours`); }
  if (opts.postedWithinDays) { where.push("(j.posted_at IS NULL OR j.posted_at >= datetime('now', ?))"); params.push(`-${opts.postedWithinDays} days`); }
  if (opts.hideOlderThanDays) { where.push("COALESCE(j.posted_at, j.seen_at) >= datetime('now', ?)"); params.push(`-${opts.hideOlderThanDays} days`); }
  if (opts.q) { where.push("(j.title LIKE ? OR j.company LIKE ?)"); params.push(`%${opts.q}%`, `%${opts.q}%`); }
  return { clause: where.length ? "WHERE " + where.join(" AND ") : "", params };
}

/** Total count of matches for a filter (for pagination). */
export function countMatches(opts: MatchFilter = {}): number {
  const { clause, params } = buildWhere(opts);
  const row = db.prepare(`SELECT COUNT(*) c FROM matches m JOIN raw_jobs j ON j.id = m.job_id ${clause}`).get(...params) as { c: number };
  return row.c;
}

/** Dashboard query: recent matches joined to job data, filterable + paginated. */
export function queryMatches(opts: MatchFilter = {}): Array<Record<string, unknown>> {
  const { clause, params } = buildWhere(opts);
  const limit = Math.min(opts.limit ?? 50, 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const sql = `
    SELECT m.client, m.match_reason as matchReason, m.created_at as matchedAt,
           j.id, j.source, j.title, j.company, j.location, j.state, j.remote, j.url, j.posted_at as postedAt
    FROM matches m JOIN raw_jobs j ON j.id = m.job_id
    ${clause}
    ORDER BY m.created_at DESC
    LIMIT ${limit} OFFSET ${offset}`;
  return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
}
