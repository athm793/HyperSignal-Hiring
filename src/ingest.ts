import { getAdapter } from "./sources/index.ts";
import { db, upsertJob, upsertMatch, refreshCompanyRollup, markMatchDeliveredByJobClient } from "./db.ts";
import { evaluate } from "./matcher.ts";
import { materializeSources } from "./materialize.ts";
import { deliver, isRealtime } from "./delivery.ts";
import type { ClientConfig, RawJob, SourceConfig } from "./types.ts";

function rowToJob(r: Record<string, unknown>): RawJob {
  return {
    id: String(r.id), source: String(r.source), externalId: String(r.external_id),
    title: String(r.title), company: (r.company as string) ?? null, location: (r.location as string) ?? null,
    state: (r.state as string) ?? null, remote: !!r.remote, url: String(r.url),
    postedAt: (r.posted_at as string) ?? null, domain: (r.domain as string) ?? null, raw: null,
  };
}

/**
 * Re-evaluate every job already in raw_jobs against every active client.
 * Lets a newly-added client (or edited filter) pick up matches from the existing
 * pool immediately, instead of only matching future ingests. Idempotent.
 */
export function backfillMatches(clients: ClientConfig[]): number {
  const rows = db.prepare("SELECT id, source, external_id, title, company, location, state, remote, url, posted_at, domain FROM raw_jobs").all() as Record<string, unknown>[];
  let added = 0;
  const touched = new Set<string>();
  for (const row of rows) {
    const job = rowToJob(row);
    for (const client of clients) {
      if (!client.active) continue;
      const m = evaluate(job, client);
      if (m && upsertMatch(m)) {
        added++; touched.add(client.name);
        markMatchDeliveredByJobClient(job.id, client.name); // historical → don't fire webhooks
      }
    }
  }
  for (const name of touched) refreshCompanyRollup(name);
  if (added) console.log(`[backfill] matched ${added} existing job(s) across ${touched.size} client(s)`);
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
    for (const job of jobs) {
      if (!upsertJob(job)) continue; // dupe
      fresh++;
      for (const client of clients) {
        if (!client.active) continue;
        const m = evaluate(job, client);
        if (m && upsertMatch(m)) { matched++; touched.add(client.name); }
      }
    }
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
