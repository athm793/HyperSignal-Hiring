import { getAdapter } from "./sources/index.ts";
import { db, upsertJob, upsertMatch, refreshCompanyRollup, markMatchDeliveredByJobClient, dbUpdateJobRaw } from "./db.ts";
import { evaluate } from "./matcher.ts";
import { materializeSources } from "./materialize.ts";
import { deliver, isRealtime } from "./delivery.ts";
import { scrapeJobDescription } from "./sources/hiringcafe.ts";
import { runPage, Semaphore } from "./sources/browser.ts";
import { hcRun } from "./sources/hcGate.ts";
import type { ClientConfig, RawJob, SourceConfig } from "./types.ts";

const FETCH_DESC_MAX = Math.max(0, Number(process.env.FETCH_DESC_MAX ?? 250));         // per source-run cap on JD scrapes
const FETCH_DESC_CONCURRENCY = Math.max(1, Number(process.env.FETCH_DESC_CONCURRENCY ?? 4));

/** Scrape the full hiring.cafe job description for newly-matched jobs that carry a detail URL
 *  (raw.hc_url), store it in raw.description, and persist it — so the dashboard and webhook carry the
 *  full JD, always. Routed through the adaptive gate, concurrency-limited, capped per call. Best-effort:
 *  a blocked/failed JD just leaves description null. Set FETCH_DESC_MAX=0 to disable. */
async function enrichJobDescriptions(jobs: RawJob[]): Promise<number> {
  if (FETCH_DESC_MAX <= 0) return 0;
  const targets: RawJob[] = [];
  for (const j of jobs) {
    const raw = (j.raw ?? {}) as Record<string, unknown>;
    if (raw.hc_url && !raw.description) targets.push(j);
    if (targets.length >= FETCH_DESC_MAX) break;
  }
  if (!targets.length) return 0;
  const sem = new Semaphore(FETCH_DESC_CONCURRENCY);
  let done = 0;
  await Promise.all(targets.map((j) => sem.run(async () => {
    const raw = j.raw as Record<string, unknown>;
    try {
      const text = await hcRun(() => runPage({ site: "hiringcafe", timeoutMs: 45000 }, (page) => scrapeJobDescription(page, raw.hc_url as string)));
      if (text) { raw.description = text; dbUpdateJobRaw(j.id, JSON.stringify(raw)); done++; }
    } catch { /* leave description null — best-effort */ }
  })));
  return done;
}

function rowToJob(r: Record<string, unknown>): RawJob {
  return {
    id: String(r.id), source: String(r.source), externalId: String(r.external_id),
    title: String(r.title), company: (r.company as string) ?? null, location: (r.location as string) ?? null,
    state: (r.state as string) ?? null, remote: !!r.remote, url: String(r.url),
    postedAt: (r.posted_at as string) ?? null, domain: (r.domain as string) ?? null, raw: null,
  };
}

/**
 * Re-sync matches between raw_jobs and every active client's CURRENT config. Runs on every reload
 * (startup + after a config create/edit/delete), so an edited filter takes effect against the
 * existing job pool immediately — in BOTH directions:
 *   • ADD    — jobs that now match but aren't recorded yet (a new client, a broadened filter).
 *   • PRUNE  — recorded matches that no longer satisfy the config (a removed keyword, a new exclude,
 *              includeOrgJobs turned off) — so tightening a filter actually clears stale matches
 *              instead of leaving them stuck on the dashboard. Idempotent.
 * (Matches for deleted clients are removed separately by dbPurgeOrphans.)
 */
export function backfillMatches(clients: ClientConfig[]): number {
  const rows = db.prepare("SELECT id, source, external_id, title, company, location, state, remote, url, posted_at, domain FROM raw_jobs").all() as Record<string, unknown>[];
  const jobById = new Map<string, RawJob>();
  for (const row of rows) jobById.set(String(row.id), rowToJob(row));
  const active = clients.filter((c) => c.active);
  let added = 0, removed = 0;
  const touched = new Set<string>();

  // ADD: any (job, client) that matches now but isn't recorded yet.
  for (const job of jobById.values()) {
    for (const client of active) {
      const m = evaluate(job, client);
      if (m && upsertMatch(m)) {
        added++; touched.add(client.name);
        markMatchDeliveredByJobClient(job.id, client.name); // historical → don't fire webhooks
      }
    }
  }

  // PRUNE: recorded matches that no longer satisfy the client's current config. Inactive/deleted
  // clients are skipped here (left to dbPurgeOrphans / their own delete path).
  const byName = new Map(active.map((c) => [c.name, c]));
  const existing = db.prepare("SELECT id, job_id, client FROM matches").all() as { id: number; job_id: string; client: string }[];
  const delMatch = db.prepare("DELETE FROM matches WHERE id = ?");
  for (const e of existing) {
    const client = byName.get(e.client);
    if (!client) continue;
    const job = jobById.get(e.job_id);
    if (!job || !evaluate(job, client)) { delMatch.run(e.id); removed++; touched.add(e.client); }
  }

  for (const name of touched) refreshCompanyRollup(name);
  if (added || removed) console.log(`[backfill] +${added} matched, -${removed} pruned across ${touched.size} client(s)`);
  return added;
}

export interface SourceStats { type: string; owner: string; fetched: number; fresh: number; matched: number; error?: string; }

/**
 * Run one source once. New jobs are matched against EVERY active client
 * (multi-tenant: a single posting can match several clients).
 */
export async function runSource(owner: string, source: SourceConfig, clients: ClientConfig[]): Promise<SourceStats> {
  const label = `${source.type}@${owner}`;
  if (source.enabled === false) return { type: source.type, owner, fetched: 0, fresh: 0, matched: 0, error: "disabled" };
  const adapter = getAdapter(source.type);
  if (!adapter) return { type: source.type, owner, fetched: 0, fresh: 0, matched: 0, error: "no adapter" };

  let fetched = 0, fresh = 0, matched = 0;
  const touched = new Set<string>();
  try {
    const jobs = await adapter(source);
    fetched = jobs.length;
    const matchedNew: RawJob[] = [];
    for (const job of jobs) {
      if (!upsertJob(job)) continue; // dupe
      fresh++;
      let matchedAny = false;
      for (const client of clients) {
        if (!client.active) continue;
        const m = evaluate(job, client);
        if (m && upsertMatch(m)) { matched++; touched.add(client.name); matchedAny = true; }
      }
      if (matchedAny) matchedNew.push(job);
    }
    await enrichJobDescriptions(matchedNew); // full JDs for new matches → dashboard + webhook
    for (const name of touched) refreshCompanyRollup(name);
  } catch (e) {
    return { type: source.type, owner, fetched, fresh, matched, error: (e as Error).message };
  }
  console.log(`[ingest] ${label.padEnd(24)} fetched=${fetched} new=${fresh} matched=${matched}`);
  return { type: source.type, owner, fetched, fresh, matched };
}

export interface FetchProgress {
  index: number; total: number; source: string; phase: "start" | "done";
  completed?: number; // sources finished so far (sources run in parallel, so completion order ≠ index)
  fetched?: number; fresh?: number; matched?: number; error?: string;
}

/**
 * Run all of ONE client's sources (for the manual "Fetch New Jobs" button), reporting progress per
 * source. New jobs still match against every client.
 *
 * Sources run CONCURRENTLY: a 15-keyword search fetches several keywords at once instead of
 * one-at-a-time. Real hiring.cafe concurrency is bounded by the adaptive gate (src/sources/hcGate),
 * which ramps up when healthy and backs off on a block — so this goes fast without hammering. Safe
 * because JS is single-threaded and the DB writes inside runSource are synchronous: only the network
 * scraping overlaps, never the per-source matching/upserts. Progress is reported by completion count.
 */
export async function runClientSources(
  client: ClientConfig, allClients: ClientConfig[], onProgress?: (p: FetchProgress) => void,
): Promise<{ fetched: number; fresh: number; matched: number; sources: SourceStats[] }> {
  const enabled = materializeSources(client); // standardized search → concrete adapter configs
  const total = enabled.length;
  const sources: SourceStats[] = new Array(total);
  let fetched = 0, fresh = 0, matched = 0, completed = 0;
  await Promise.all(enabled.map((source, i) => (async () => {
    onProgress?.({ index: i, total, source: source.type, phase: "start" });
    const st = await runSource(client.name, source, allClients);
    sources[i] = st; // keep input order; completion order is nondeterministic
    fetched += st.fetched; fresh += st.fresh; matched += st.matched; completed++;
    onProgress?.({ index: i, total, completed, source: source.type, phase: "done", fetched: st.fetched, fresh: st.fresh, matched: st.matched, error: st.error });
  })()));
  if (isRealtime(client)) await deliver(client);
  return { fetched, fresh, matched, sources };
}

/** Run every active client's materialized sources once. */
export async function runAllOnce(clients: ClientConfig[]): Promise<SourceStats[]> {
  const stats: SourceStats[] = [];
  for (const client of clients) {
    if (!client.active) continue;
    const r = await runClientSources(client, clients);
    stats.push(...r.sources);
  }
  return stats;
}
