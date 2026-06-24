import { readdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import type { ClientConfig } from "./types.ts";
import { dbGetAllClientConfigs, dbGetClientConfig, dbClientExists, dbUpsertClientConfig, dbDeleteClient, dbRenameClient } from "./db.ts";

const SOURCE_TYPES = ["rss", "craigslist", "wp_job_manager", "ats", "muse", "remotive", "arbeitnow", "himalayas", "hnalgolia", "scrape", "hiringcafe", "refereeai", "simplyhired"] as const;

const clientSchema = z.object({
  name: z.string().min(1).regex(/^[a-z0-9][a-z0-9-_]*$/i, "name must be letters, numbers, dash, underscore"),
  active: z.boolean().default(true),
  search: z.object({
    keywords: z.array(z.string()).default([]),
    exclude: z.array(z.string()).optional(),
    excludeCompanies: z.array(z.string()).optional(),
    location: z.string().optional(),
    remote: z.enum(["any", "remote", "hybrid", "onsite"]).optional(),
    jobTypes: z.array(z.string()).optional(),
    datePostedDays: z.number().optional(),
    category: z.string().optional(),
    seniority: z.enum(["any", "entry", "mid", "senior"]).optional(),
    matchIn: z.enum(["title", "all"]).optional(),
    keywordMode: z.enum(["any", "all"]).optional(),
    searchDepth: z.enum(["quick", "standard", "deep"]).optional(),
  }).nullish().transform((v) => v ?? { keywords: [] }),
  sources: z.array(z.enum(SOURCE_TYPES)).min(1, "pick at least one source to search"),
  advanced: z.object({
    craigslistCities: z.array(z.string()).optional(),
    atsBoards: z.array(z.object({ provider: z.string(), client: z.string() })).optional(),
    rssUrls: z.array(z.string()).optional(),
  }).nullish(),
  refreshCron: z.string().optional(),
  company_signals: z.object({ min_open_roles: z.number().optional(), flag_repeat_postings: z.boolean().optional() }).nullish(),
  delivery: z.object({
    webhook_url: z.union([z.string().url(), z.literal("")]).optional(),
    mode: z.enum(["realtime", "scheduled"]).optional(),
    schedule: z.string().optional(),
  }).nullish(),
});

const CLIENTS_DIR = process.env.CLIENTS_DIR ?? "clients";

/** Convert a legacy config (sources: SourceConfig[] + filters) to the standardized shape. */
function migrateIfLegacy(raw: any): any {
  if (!raw || !Array.isArray(raw.sources) || typeof raw.sources[0] !== "object") return raw;
  const f = raw.filters ?? {};
  const byType = (t: string) => raw.sources.find((s: any) => s.type === t);
  const cl = byType("craigslist");
  return {
    name: raw.name, active: raw.active ?? true,
    search: {
      keywords: f.include_keywords ?? [],
      exclude: f.exclude_keywords ?? [],
      location: cl?.location ?? (f.geos?.cities?.[0]) ?? "",
      remote: f.remote_only ? "remote" : "any",
      jobTypes: [], datePostedDays: 0,
    },
    sources: [...new Set(raw.sources.map((s: any) => s.type))].filter((t) => t !== "scrape"),
    advanced: { craigslistCities: cl?.cities, atsBoards: byType("ats")?.boards, rssUrls: byType("rss")?.urls },
    refreshCron: "0 * * * *",
    company_signals: raw.company_signals, delivery: raw.delivery,
  };
}

/** Validate a raw config object (migrating legacy shapes). Throws on failure. */
export function validateClient(raw: unknown): ClientConfig {
  const parsed = clientSchema.safeParse(migrateIfLegacy(raw));
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; "));
  }
  return parsed.data as ClientConfig;
}

/** ${ENV_VAR} interpolation in string values (webhook secrets, unblocker URLs). */
function interpolateEnv<T>(obj: T): T {
  if (typeof obj === "string") return obj.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? "") as unknown as T;
  if (Array.isArray(obj)) return obj.map(interpolateEnv) as unknown as T;
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = interpolateEnv(v);
    return out as T;
  }
  return obj;
}

/** One-time seed: import clients/*.yaml into the DB for any client not already stored. */
export function seedFromYaml(): void {
  if (!existsSync(CLIENTS_DIR)) return;
  const files = readdirSync(CLIENTS_DIR).filter((f) => /\.ya?ml$/.test(f) && !f.startsWith("_"));
  for (const f of files) {
    try {
      const raw = yaml.load(readFileSync(join(CLIENTS_DIR, f), "utf8")) as { name?: string };
      if (!raw?.name || dbClientExists(raw.name)) continue;
      const valid = validateClient(raw);
      dbUpsertClientConfig(valid.name, JSON.stringify(valid));
      console.log(`[config] seeded client "${valid.name}" from ${f}`);
    } catch (e) {
      console.error(`[config] ${f} seed failed: ${(e as Error).message}`);
    }
  }
}

/** Load all clients from the DB, migrating legacy shapes + env-interpolated. */
export function loadClients(): ClientConfig[] {
  return dbGetAllClientConfigs().map((r) => interpolateEnv(migrateIfLegacy(JSON.parse(r.config)) as ClientConfig));
}

/** Read one client's config for editing in the UI (migrated to the standardized shape). */
export function getClientRaw(name: string): ClientConfig | null {
  const json = dbGetClientConfig(name);
  return json ? (migrateIfLegacy(JSON.parse(json)) as ClientConfig) : null;
}

/** Validate + persist a client to the DB and write a YAML backup. Returns the stored config. */
export function saveClient(raw: unknown): ClientConfig {
  const valid = validateClient(raw);
  dbUpsertClientConfig(valid.name, JSON.stringify(valid));
  try { writeFileSync(join(CLIENTS_DIR, `${valid.name}.yaml`), yaml.dump(valid, { lineWidth: 100 })); } catch { /* backup best-effort */ }
  return valid;
}

/** Rename a client, validating the new config and keeping its match history. */
export function renameClient(oldName: string, raw: unknown): ClientConfig {
  const valid = validateClient(raw);
  if (valid.name !== oldName && dbClientExists(valid.name)) throw new Error(`A client named "${valid.name}" already exists`);
  dbRenameClient(oldName, valid.name, JSON.stringify(valid));
  try {
    writeFileSync(join(CLIENTS_DIR, `${valid.name}.yaml`), yaml.dump(valid, { lineWidth: 100 }));
    const oldFile = join(CLIENTS_DIR, `${oldName}.yaml`);
    if (oldName !== valid.name && existsSync(oldFile)) rmSync(oldFile);
  } catch { /* best-effort */ }
  return valid;
}

/** Delete a client (DB rows + YAML file). */
export function deleteClient(name: string): void {
  dbDeleteClient(name);
  try { const f = join(CLIENTS_DIR, `${name}.yaml`); if (existsSync(f)) rmSync(f); } catch { /* best-effort */ }
}
