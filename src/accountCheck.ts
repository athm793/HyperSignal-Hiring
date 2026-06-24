// Account check: "are these companies hiring for this role?" Input is a CSV of COMPANY NAMES.
//
// Fast path: hiring.cafe's `companyNames` facet accepts an ARRAY, so we query MANY companies per
// browser session (batched) instead of one-at-a-time, run those batches concurrently, and CACHE
// each company's jobs so repeat checks are near-instant. The matcher then applies the user's
// role/seniority/date/keyword filters per request (so changing keywords reuses the cache).
//
// NOTE: a domain-first / ATS-board resolver is intentionally PARKED below (disabled) until we
// re-enable domain inputs — see resolveViaAtsDomain_DISABLED.
import { runPage, Semaphore } from "./sources/browser.ts";
import { scrapeHiringCafe } from "./sources/hiringcafe.ts";
import { dbGetAccountCache, dbSetAccountCache } from "./db.ts";
import { evaluate } from "./matcher.ts";
import { remoteToWorkplace } from "./materialize.ts";
import type { ClientConfig, RawJob, SearchSpec } from "./types.ts";

const BATCH_SIZE = Math.max(1, Number(process.env.ACCOUNT_BATCH ?? 40));      // companies per browser query
const CONCURRENCY = Math.max(1, Number(process.env.ACCOUNT_CONCURRENCY ?? 8)); // parallel browser sessions (env-tunable)
const MAX_RETRIES = Math.max(0, Number(process.env.ACCOUNT_RETRIES ?? 3));     // retries for a Cloudflare-blocked batch

/** Fetch one batch's jobs, retrying a Cloudflare block with exponential backoff (so high
 *  concurrency can't turn a transient burst-block into a false "not hiring"). */
async function fetchBatchJobs(searchState: Record<string, unknown>, maxPages: number, shouldStop?: () => boolean): Promise<RawJob[]> {
  for (let attempt = 0; ; attempt++) {
    if (shouldStop?.()) return []; // cancelled before/between retries
    try {
      return await runPage({ site: "hiringcafe", timeoutMs: 45000 }, (page) => scrapeHiringCafe(page, searchState, maxPages, shouldStop));
    } catch (e) {
      const blocked = String((e as Error)?.message ?? e).includes("blocked");
      if (blocked && attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, (600 + Math.random() * 600) * 2 ** attempt)); // ~0.8s, 1.6s, 3.2s
        continue;
      }
      return []; // non-block error, or out of retries
    }
  }
}
const CACHE_TTL_HOURS = Math.max(1, Number(process.env.ACCOUNT_CACHE_HOURS ?? 12));

/** Strip punctuation + legal/suffix noise so "Domino's Pizza LLC" ≈ "Dominos". */
export function normalizeCompany(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[.,'’"()\-/]/g, " ")
    .replace(/\b(inc|llc|l\.l\.c|ltd|limited|corp|corporation|co|company|gmbh|sa|sas|ag|nv|bv|plc|pvt|private|group|holdings?|technologies|technology|labs?|software|solutions|services|global|international|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
/** Variant-tolerant company equality (containment both ways on the normalized forms). */
export function companyMatches(target: string, jobCompany: string | null): boolean {
  const a = normalizeCompany(target), b = normalizeCompany(jobCompany);
  if (!a || !b) return false;
  return a === b || b.includes(a) || a.includes(b);
}

export interface AccountHit {
  input_company: string; matched_company: string | null; title: string;
  location: string | null; state: string | null; remote: boolean;
  posted_at: string | null; status: string; url: string; source: string;
  ats: string | null; industry: unknown; seniority: unknown; reason: string;
}
export interface CompanyResult { input: string; matched: number; companyNames: string[]; hits: AccountHit[] }

/** A progress snapshot: cumulative counters + the hits discovered since the last event (newHits). */
export interface AccountProgress { checked: number; total: number; found: number; totalHits: number; newHits: AccountHit[] }
export interface RunOptions {
  maxPages?: number;
  control?: { stopped: boolean };               // flip .stopped to cancel remaining batches
  onProgress?: (p: AccountProgress) => void;
}

/** Build a throwaway ClientConfig so we can reuse evaluate() for role/seniority/date filters. */
function searchClient(search: SearchSpec): ClientConfig {
  return { name: "_accountcheck", active: true, sources: [], search };
}

/**
 * Run the check. Batches uncached companies into hiring.cafe `companyNames` queries, runs those
 * batches concurrently, caches per-company results, then filters everything with the matcher.
 * Cooperatively cancellable via opts.control.stopped (in-flight batches finish; queued ones skip).
 */
export async function runAccountCheck(
  companies: string[], search: SearchSpec, opts: RunOptions = {},
): Promise<CompanyResult[]> {
  const maxPages = opts.maxPages ?? 8;
  const control = opts.control;
  const onProgress = opts.onProgress;
  const client = searchClient(search);
  const wp = remoteToWorkplace(search.remote);
  const ct = search.jobTypes?.length ? search.jobTypes : undefined;
  const locations = search.location ? [search.location] : undefined;
  // The cache key includes the facets that change hiring.cafe's results (remote / job type /
  // location), so the cached jobs are correct for those. Keywords/seniority/date are applied by
  // the matcher per request, so tweaking them reuses the cache.
  const facetKey = `${search.remote ?? "any"}|${(search.jobTypes ?? []).join(",")}|${search.location ?? ""}`;

  // de-dupe input companies (case-insensitive) → cache keys
  const seenKey = new Set<string>();
  const items: { name: string; key: string }[] = [];
  for (const raw of companies) {
    const name = (raw ?? "").trim(); if (!name) continue;
    const norm = normalizeCompany(name); if (!norm) continue;
    const key = `${norm}|${facetKey}`;
    if (!seenKey.has(key)) { seenKey.add(key); items.push({ name, key }); }
  }
  const total = items.length;

  const cached = dbGetAccountCache(items.map((i) => i.key), CACHE_TTL_HOURS);
  const results = new Map<string, CompanyResult>();
  let found = 0, done = 0, totalHits = 0;

  // Turn a company's jobs into its result (matcher applies role/seniority/date/keyword filters).
  // Returns the AccountHits so the caller can stream them into the live-building results table.
  const record = (it: { name: string; key: string }, jobs: RawJob[]): AccountHit[] => {
    const hits: AccountHit[] = [];
    const names = new Set<string>();
    const seen = new Set<string>(); // collapse the same posting listed twice (e.g. two ATS boards)
    for (const j of jobs) {
      const m = evaluate(j, client);
      if (!m) continue;
      const dedupKey = (j.url || j.externalId || `${j.company}|${j.title}|${j.location}`).toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      if (j.company) names.add(j.company);
      const raw = (j.raw ?? {}) as Record<string, unknown>;
      hits.push({
        input_company: it.name, matched_company: j.company, title: j.title,
        location: j.location, state: j.state, remote: j.remote, posted_at: j.postedAt,
        status: j.status ?? "open", url: j.url, source: j.source,
        ats: (raw.ats as string) ?? null, industry: raw.industry ?? null, seniority: raw.seniority ?? null,
        reason: m.matchReason,
      });
    }
    results.set(it.key, { input: it.name, matched: hits.length, companyNames: [...names], hits });
    if (hits.length) { found++; totalHits += hits.length; }
    return hits;
  };

  // cache hits → record immediately (instant); the rest go to the fetch queue
  const toFetch: { name: string; key: string }[] = [];
  const cachedHits: AccountHit[] = [];
  for (const it of items) {
    if (cached.has(it.key)) { cachedHits.push(...record(it, cached.get(it.key) as RawJob[])); done++; }
    else toFetch.push(it);
  }
  if (done) onProgress?.({ checked: done, total, found, totalHits, newHits: cachedHits });

  // batch the cache misses and run the batches concurrently
  const batches: { name: string; key: string }[][] = [];
  for (let i = 0; i < toFetch.length; i += BATCH_SIZE) batches.push(toFetch.slice(i, i + BATCH_SIZE));
  const sem = new Semaphore(CONCURRENCY);
  await Promise.all(batches.map((batch) => sem.run(async () => {
    if (control?.stopped) return; // cancelled before this batch started → skip it
    const searchState: Record<string, unknown> = { companyNames: batch.map((b) => b.name) };
    if (wp) searchState.workplaceTypes = wp;
    if (ct) searchState.commitmentTypes = ct;
    if (locations) searchState.locations = locations;
    const jobs = await fetchBatchJobs(searchState, maxPages, () => !!control?.stopped); // retries on block; winds down on stop
    const batchHits: AccountHit[] = [];
    for (const b of batch) {
      const cj = jobs.filter((j) => companyMatches(b.name, j.company)); // group this batch's jobs by company
      // Only cache when the batch returned data — an all-empty batch is likely a transient block,
      // and we must not poison the cache with false "not hiring" results.
      if (jobs.length > 0) dbSetAccountCache(b.key, cj);
      batchHits.push(...record(b, cj));
    }
    done += batch.length;
    onProgress?.({ checked: done, total, found, totalHits, newHits: batchHits });
  })));

  // assemble results in the original input order
  return items.map((it) => results.get(it.key) ?? { input: it.name, matched: 0, companyNames: [], hits: [] });
}

/* ───────────────────────────────────────────────────────────────────────────
 * PARKED (disabled): domain-first resolver. Re-enable when CSV supports domains.
 * For an uploaded domain we'd (a) derive the ATS board token (greenhouse/lever/ashby)
 * and query it directly, and (b) resolve domain→company-name via the homepage og:site_name
 * to feed the hiring.cafe path above. Kept here intentionally — do not delete.
 *
 * async function resolveViaAtsDomain_DISABLED(domain: string): Promise<RawJob[]> {
 *   // 1) map domain → ATS board token (from our hiring.cafe `source:board_token` index or a guess)
 *   // 2) call the greenhouse/lever/ashby adapter for that token
 *   // 3) and/or fetch https://<domain> → parse og:site_name → run the hiring.cafe name query
 *   return [];
 * }
 * ─────────────────────────────────────────────────────────────────────────── */
