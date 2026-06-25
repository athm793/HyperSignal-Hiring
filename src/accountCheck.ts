// Account check: "are these companies hiring for this role?" Input is a CSV of COMPANY NAMES.
//
// Fast path: hiring.cafe's `companyNames` facet accepts an ARRAY, so we query MANY companies per
// browser session (batched) instead of one-at-a-time, run those batches concurrently, and CACHE
// each company's jobs so repeat checks are near-instant. The matcher then applies the user's
// role/seniority/date/keyword filters per request (so changing keywords reuses the cache).
//
// NOTE: a domain-first / ATS-board resolver is intentionally PARKED below (disabled) until we
// re-enable domain inputs — see resolveViaAtsDomain_DISABLED.
import { createHash } from "node:crypto";
import { runPage, Semaphore } from "./sources/browser.ts";
import { scrapeHiringCafe } from "./sources/hiringcafe.ts";
import { simplyHiredAdapter } from "./sources/simplyhired.ts";
import { dbGetAccountCache, dbSetAccountCache } from "./db.ts";
import { evaluate } from "./matcher.ts";
import { buildSearchState, locationLabel } from "./hiringcafeFilters.ts";
import type { ClientConfig, RawJob, SearchSpec, SourceConfig } from "./types.ts";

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

/** Build a throwaway ClientConfig so we can reuse evaluate() for exclude words/companies. */
function searchClient(search: SearchSpec): ClientConfig {
  return { name: "_accountcheck", active: true, search };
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
  // hiring.cafe now applies ALL filters server-side, so the cache key is a hash of the full
  // searchState (minus companyNames). Any filter change → different key → fresh fetch; identical
  // filters → cache hit. Exclude-words/companies stay local (matcher), so they don't affect the key.
  const facetState = buildSearchState(search, {});
  const facetKey = createHash("sha1").update(JSON.stringify(facetState)).digest("hex").slice(0, 16);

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
    // Full server-side searchState (all filters) + the companyNames facet for this batch. location,
    // seniority, salary, etc. are honored by hiring.cafe — no local post-filtering of foreign jobs.
    const searchState = buildSearchState(search, { companyNames: batch.map((b) => b.name) });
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

  // Local mode (best-effort): add SimplyHired hits per company. Craigslist is excluded — it has no
  // company concept. SimplyHired is keyword+location only and frequently DataDome-blocked, so this
  // is supplementary and uncached; it simply appends any extra openings it can find.
  if (search.sourceMode === "corporate_local" && !control?.stopped) {
    const label = locationLabel(search) ?? "";
    const shSem = new Semaphore(CONCURRENCY);
    await Promise.all(items.map((it) => shSem.run(async () => {
      if (control?.stopped) return;
      const res = results.get(it.key);
      if (!res) return;
      let shJobs: RawJob[] = [];
      try {
        shJobs = await simplyHiredAdapter({ type: "simplyhired", interval: "", query: it.name, location: label, maxPages: 2 } as SourceConfig);
      } catch { return; }
      const seen = new Set(res.hits.map((h) => (h.url || "").toLowerCase()));
      const add: AccountHit[] = [];
      for (const j of shJobs) {
        if (!companyMatches(it.name, j.company)) continue;
        const m = evaluate(j, client); if (!m) continue;
        const key = (j.url || `${j.company}|${j.title}`).toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        add.push({
          input_company: it.name, matched_company: j.company, title: j.title, location: j.location,
          state: j.state, remote: j.remote, posted_at: j.postedAt, status: j.status ?? "open",
          url: j.url, source: j.source, ats: null, industry: null, seniority: null, reason: m.matchReason,
        });
      }
      if (add.length) {
        if (res.hits.length === 0) found++;
        res.hits.push(...add); res.matched = res.hits.length; totalHits += add.length;
        onProgress?.({ checked: total, total, found, totalHits, newHits: add });
      }
    })));
  }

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
