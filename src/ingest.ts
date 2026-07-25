import { getAdapter } from "./sources/index.ts";
import { db, upsertJob, upsertMatch, markMatchDeliveredByJobClient, dbUpdateJobRaw, rawDescription, dbStartRun, dbFinishRun } from "./db.ts";
import { evaluate } from "./matcher.ts";
import { materializeSources } from "./materialize.ts";
import { deliver, isRealtime } from "./delivery.ts";
import { scrapeJobDescription } from "./sources/hiringcafe.ts";
import { gateDescConcurrency } from "./sources/hcGate.ts";
import { atsSourcesForDomains } from "./sources/ats.ts";
import { Semaphore } from "./sources/browser.ts";
import { fetchStarted, fetchSetTotal, fetchProgress, fetchDone, isFetching, clientKey } from "./fetchBus.ts";
import type { ClientConfig, RawJob, SourceConfig } from "./types.ts";

// JD scrapes per source-run. DEFAULT UNLIMITED — scrape a full description for EVERY newly-matched
// job that carries a detail URL (the adaptive hiring.cafe gate bounds real load). Set FETCH_DESC_MAX=<n>
// to cap, or FETCH_DESC_MAX=0 to disable JD scraping entirely.
const _fdm = process.env.FETCH_DESC_MAX;
const FETCH_DESC_MAX = (_fdm == null || _fdm === "") ? Infinity : Math.max(0, Number(_fdm));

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
  const sem = new Semaphore(gateDescConcurrency()); // scales with the Settings speed dial
  let done = 0;
  await Promise.all(targets.map((j) => sem.run(async () => {
    const raw = j.raw as Record<string, unknown>;
    try {
      const text = await scrapeJobDescription(raw.hc_url as string);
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
    description: (r.description as string) ?? null, // stored column → keyword refinement sees the JD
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
  const rows = db.prepare("SELECT id, source, external_id, title, company, location, state, remote, url, posted_at, domain, description FROM raw_jobs").all() as Record<string, unknown>[];
  const jobById = new Map<string, RawJob>();
  for (const row of rows) jobById.set(String(row.id), rowToJob(row));
  const active = clients.filter((c) => c.active);
  let added = 0, removed = 0;
  const touched = new Set<string>();

  const byName = new Map(active.map((c) => [c.name, c]));
  const existing = db.prepare("SELECT id, job_id, client FROM matches").all() as { id: number; job_id: string; client: string }[];
  const delMatch = db.prepare("DELETE FROM matches WHERE id = ?");

  // ALL the match writes below go in ONE transaction. Without it, node:sqlite autocommits every
  // INSERT/UPDATE/DELETE individually (an fsync each) — so a first backfill of tens of thousands of
  // matches takes MINUTES of disk syncs before the server can even start listening. One commit →
  // seconds. (dbBackfillDomains / dbDedupeJobs / bulk admin ops already batch the same way.)
  db.exec("BEGIN");
  try {
    // ADD: any (job, client) that matches now but isn't recorded yet. serverFiltered is NOT set here:
    // a hiringcafe row must pass the client's own keyword refinement to gain a NEW match — the
    // server-side filtering only vouched for whichever client originally fetched the row.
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
    // clients are skipped here (left to dbPurgeOrphans / their own delete path). serverFiltered IS
    // set: an EXISTING hiringcafe match was either created by this client's own server-filtered fetch
    // or already passed keyword refinement when added — re-running the (phrase-based, best-effort)
    // local keyword check here would wrongly prune legitimate server-semantic matches. Excludes,
    // domain scoping, and watchlist rules still apply in full.
    for (const e of existing) {
      const client = byName.get(e.client);
      if (!client) continue;
      const job = jobById.get(e.job_id);
      if (!job || !evaluate(job, client, { serverFiltered: true })) { delMatch.run(e.id); removed++; touched.add(e.client); }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  if (added || removed) console.log(`[backfill] +${added} matched, -${removed} pruned across ${touched.size} client(s)`);
  return added;
}

export interface SourceStats { type: string; owner: string; fetched: number; fresh: number; matched: number; error?: string; }

/**
 * Run one source once. New jobs are matched against EVERY active client
 * (multi-tenant: a single posting can match several clients).
 */
export async function runSource(owner: string, source: SourceConfig, clients: ClientConfig[], scheduled = false): Promise<SourceStats> {
  const label = `${source.type}@${owner}`;
  if (source.enabled === false) return { type: source.type, owner, fetched: 0, fresh: 0, matched: 0, error: "disabled" };
  const adapter = getAdapter(source.type);
  if (!adapter) return { type: source.type, owner, fetched: 0, fresh: 0, matched: 0, error: "no adapter" };

  let fetched = 0, fresh = 0, matched = 0;
  try {
    // Scheduled runs fetch incrementally (newest-first + stop at the first fully-stored page);
    // manual fetches keep full depth.
    const jobs = await adapter(scheduled ? { ...source, incremental: true } : source);
    fetched = jobs.length;
    const matchedNew: RawJob[] = [];
    // Process in CHUNKS: each chunk runs inside one transaction (one fsync instead of one per job —
    // upsertJob does tech-tagging + FTS sync, so a 4k-job source used to autocommit 4k times), and we
    // YIELD the event loop between chunks so queued HTTP requests (the dashboard) get served instead of
    // starving behind a long synchronous burst — the "every page shows an infinite skeleton while a
    // fetch runs" bug. node:sqlite is synchronous; this is the only way to share the single thread.
    // 50 keeps commits ~50× rarer than per-job autocommit while yielding often enough that even
    // 8 parallel source workers can't stack multi-second synchronous stretches between yields.
    const CHUNK = 50;
    for (let c = 0; c < jobs.length; c += CHUNK) {
      const slice = jobs.slice(c, c + CHUNK);
      db.exec("BEGIN");
      try {
        for (const job of slice) {
          if (!upsertJob(job)) continue; // dupe
          fresh++;
          // Give the matcher the same description text upsertJob just stored, so OTHER clients' keyword
          // refinement can see the posting body (title-only phrase matching is too brittle).
          if (job.description == null) job.description = rawDescription(JSON.stringify(job.raw ?? null));
          let matchedAny = false;
          for (const client of clients) {
            if (!client.active) continue;
            // Only the client whose search fetched this source may trust hiring.cafe's server-side
            // filtering; every other client applies its own keyword/geo refinement (no cross-client leaks).
            const m = evaluate(job, client, { serverFiltered: client.name === owner });
            if (m && upsertMatch(m)) { matched++; matchedAny = true; }
          }
          if (matchedAny) matchedNew.push(job);
        }
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      if (c + CHUNK < jobs.length) await new Promise((r) => setImmediate(r)); // let the dashboard breathe
    }
    await enrichJobDescriptions(matchedNew); // full JDs for new matches → dashboard + webhook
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
  opts: { scheduled?: boolean } = {},
): Promise<{ fetched: number; fresh: number; matched: number; sources: SourceStats[]; skipped?: boolean }> {
  // Never overlap two runs of the SAME client (e.g. a manual fetch while its scheduled one is mid-flight).
  const key = clientKey(client.name);
  if (isFetching(key)) return { fetched: 0, fresh: 0, matched: 0, sources: [], skipped: true };
  // Claim the key in the SAME synchronous step as the check above — this used to happen ~20 lines
  // later, after an awaited ATS-discovery step that runs six concurrent probes at 15s each. A manual
  // "Fetch New Jobs" landing inside that window ran the whole watchlist twice, and once run 1's
  // fetchDone() removed the key, isFetching() reported false while run 2 was still in flight, so the
  // guard stayed defeated for further starts. The real unit total is set once discovery is done.
  fetchStarted(key, { client: client.name, kind: client.kind ?? "search", total: 0 });
  let enabled: SourceConfig[];
  try {
    enabled = materializeSources(client); // standardized search → concrete adapter configs
    // Direct ATS boards (Greenhouse/Lever/Ashby) for the client's watched domains — discovered once and
    // cached. These pull each company's live jobs straight from the source (full descriptions, free) and
    // dedup against the hiring.cafe /org/ rows. Opt out per client with search.useAts === false.
    const orgDomains = (client.search?.orgDomains ?? []).map((x) => String(x ?? "").trim()).filter(Boolean);
    if (orgDomains.length && client.search?.useAts !== false) {
      try {
        const maxPages = Number((enabled.find((s) => s.type === "hcorg")?.maxPages) ?? 25);
        const ats = await atsSourcesForDomains(orgDomains, maxPages, "0 * * * *");
        if (ats.length) { enabled.push(...ats); console.log(`[ats] +${ats.length} board(s) for ${client.name}`); }
      } catch (e) { console.warn(`[ats] discovery failed for ${client.name}: ${(e as Error).message}`); }
    }
  } catch (e) {
    fetchDone(key, { fetched: 0, fresh: 0, matched: 0 }, (e as Error).message); // release the claim
    throw e;
  }
  const total = enabled.length;
  const sources: SourceStats[] = new Array(total);
  // Progress is reported in "units" so the bar is meaningful per client type: a keyword source is 1 unit,
  // but a chunked watchlist source counts each of its domains — so the feed shows "1247/4575 accounts"
  // rather than an opaque "12/183 chunks". Searches are unaffected (every source weighs 1).
  const unitsOf = (src: SourceConfig) => Array.isArray(src.domains) ? Math.max(1, src.domains.length) : 1;
  const totalUnits = enabled.reduce((s, src) => s + unitsOf(src), 0);
  let fetched = 0, fresh = 0, matched = 0, completed = 0, doneUnits = 0;
  fetchSetTotal(key, totalUnits); // real unit count now that discovery is done (claim was taken above)
  const runId = dbStartRun(key, client.name, client.kind ?? "search"); // run-history row (System panel)
  try {
    // Sources run through a bounded worker pool, not an unbounded Promise.all. A keyword search has a
    // handful of sources (runs them all at once, as before), but a chunked watchlist has hundreds — and
    // firing every chunk simultaneously floods the adaptive gate into cascading cooldowns and makes the
    // progress bar jump only at the very end. The pool keeps a steady few chunks in flight, so progress
    // advances smoothly and matches persist incrementally. Tunable via FETCH_SOURCE_CONCURRENCY.
    const POOL = Math.max(1, Number(process.env.FETCH_SOURCE_CONCURRENCY) || 8);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < total; i = next++) {
        const source = enabled[i]!;
        onProgress?.({ index: i, total, source: source.type, phase: "start" });
        const st = await runSource(client.name, source, allClients, opts.scheduled === true);
        sources[i] = st; // keep input order; completion order is nondeterministic
        fetched += st.fetched; fresh += st.fresh; matched += st.matched; completed++; doneUnits += unitsOf(source);
        onProgress?.({ index: i, total, completed, source: source.type, phase: "done", fetched: st.fetched, fresh: st.fresh, matched: st.matched, error: st.error });
        fetchProgress(key, { completed: doneUnits, fetched, fresh, matched });
      }
    };
    await Promise.all(Array.from({ length: Math.min(POOL, total) }, () => worker()));
    // Delivery is best-effort and must not fail the fetch: the scraping succeeded and every match is
    // already persisted — a webhook hiccup just leaves them queued (delivered = 0) for the next run.
    // Letting it throw here marked the whole fetch "error" in the feed AND escaped as an unhandled
    // rejection on the scheduled (cron) path, which has no catch of its own.
    if (isRealtime(client)) {
      try { await deliver(client); }
      catch (e) { console.error(`[deliver] ${client.name}: ${(e as Error).message} (matches saved; webhook will retry next run)`); }
    }
    fetchDone(key, { fetched, fresh, matched });
    dbFinishRun(runId, { fetched, fresh, matched });
    return { fetched, fresh, matched, sources };
  } catch (e) {
    fetchDone(key, { fetched, fresh, matched }, (e as Error).message);
    dbFinishRun(runId, { fetched, fresh, matched, error: (e as Error).message });
    throw e;
  }
}

/** Run every active client's materialized sources once. One client failing must not abort the rest. */
export async function runAllOnce(clients: ClientConfig[]): Promise<SourceStats[]> {
  const stats: SourceStats[] = [];
  for (const client of clients) {
    if (!client.active) continue;
    try {
      const r = await runClientSources(client, clients, undefined, { scheduled: true });
      stats.push(...r.sources);
    } catch (e) { console.error(`[ingest] ${client.name} run failed: ${(e as Error).message}`); }
  }
  return stats;
}
