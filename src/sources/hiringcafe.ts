// hiring.cafe — a Next.js (Pages Router) app that server-renders every search result into
// window.__NEXT_DATA__.props.pageProps.ssrHits[]. We read that structured payload instead of
// scraping card text, which gives us the REAL apply_url, the ATS source+board_token, is_expired
// (exact open/closed), an accurate publish date, the company name, the company's real homepage
// (enriched_company_data.homepage_uri — note the card's company_website is obfuscated), and a
// deep facet set (industry, size, funding, seniority, YOE, visa, clearance, compensation).
import { runPage, jitter, looksBlocked } from "./browser.ts";
import { hcRun, hcCooldownWait } from "./hcGate.ts";
import { makeJob, extractDomain, normalizeOrgDomain } from "../normalize.ts";
import type { Page } from "playwright";
import type { RawJob, SourceConfig } from "../types.ts";

const BASE = "https://hiring.cafe";
const HCORG_RETRIES = Math.max(0, Number(process.env.HCORG_RETRIES ?? 2)); // block-retries per domain

/** type: hiringcafe — { searchState, maxPages?, enabled? }. searchState is built by buildSearchState()
 *  (src/hiringcafeFilters.ts) so hiring.cafe filters server-side. Legacy { query } still works. */
export async function hiringCafeAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const maxPages = Number(cfg.maxPages ?? 25);
  const searchState = ((cfg.searchState as Record<string, unknown>) ?? { searchQuery: String(cfg.query ?? "").trim() });

  // Through the adaptive gate (hcRun → runPage), so concurrent fetches (e.g. a manual fetch while a
  // scheduled refresh runs) execute in parallel up to the gate's ceiling instead of queueing serially.
  const jobs = await hcRun(() => runPage({ site: "hiringcafe", timeoutMs: 45000 }, (page) => scrapeHiringCafe(page, searchState, maxPages)));
  console.log(`[hiringcafe] ${JSON.stringify(searchState).slice(0, 60)} → ${jobs.length} jobs (structured)`);
  return jobs;
}

/** Scrape hiring.cafe's structured ssrHits for a given searchState, on an already-open page.
 *  Shared by the search adapter and the account-check — both run through the adaptive gate (hcRun),
 *  which manages concurrency. shouldStop lets a caller (e.g. a cancelled account-check) wind down. */
export async function scrapeHiringCafe(page: Page, searchState: Record<string, unknown>, maxPages: number, shouldStop?: () => boolean): Promise<RawJob[]> {
  const enc = encodeURIComponent(JSON.stringify(searchState));
  const hits: Hit[] = [];
  const seen = new Set<string>();
  for (let n = 0; n < maxPages; n++) {
    if (n > 0 && shouldStop?.()) break; // cancelled mid-pagination → keep what we have
    const resp = await page.goto(`${BASE}/?searchState=${enc}${n > 0 ? `&page=${n}` : ""}`, { waitUntil: "domcontentloaded", timeout: 45000 });
    // Distinguish a Cloudflare block (retryable) from a genuinely-empty result (not retryable).
    if (n === 0 && looksBlocked(await page.content(), resp?.status())) throw new Error("hiringcafe-blocked");
    try { await page.waitForSelector('a[href^="/job/"]', { timeout: 15000 }); }
    catch { break; } // page loaded but no job cards → genuine empty result
    await page.waitForTimeout(400);
    // NOTE: no detail-href capture here. The search list is virtualized (only ~40 of N cards in the DOM)
    // and its /job/ anchors use a hiring.cafe token absent from the ssrHit, so full-JD scraping isn't
    // reliable for keyword searches — only the /org/ path (scrapeHiringCafeOrg) captures hc_url.
    const batch = (await page.evaluate(() => {
      const nd = (window as unknown as { __NEXT_DATA__?: any }).__NEXT_DATA__;
      return (nd?.props?.pageProps?.ssrHits ?? []) as unknown[];
    })) as Hit[];
    if (!batch.length) break;
    let fresh = 0;
    for (const h of batch) { const id = h?.id; if (id && !seen.has(id)) { seen.add(id); hits.push(h); fresh++; } }
    if (fresh === 0) break; // only dupes → end of results
    await jitter(800, 1600);
  }
  return hits.map((h) => mapHit(h)).filter((j): j is RawJob => !!j && !!j.title && j.title !== "(untitled)");
}

/** type: hcorg — { domain? | domains?, maxPages?, enabled? }. Pulls companies' openings via
 *  hiring.cafe's deterministic /org/<domain> route (no fuzzy name matching). Org results are
 *  UNFILTERED (every role at the company) and tagged source "hcorg" so the matcher applies local
 *  keyword/date/geo refinement. Both the single-`domain` (Client Monitoring) and the `domains` array
 *  (Account Monitoring watchlists) run through the adaptive gate (hcRun) — concurrency-managed, backs
 *  off on blocks — so a single-domain scan no longer waits behind other scrapes in a serial queue. */
export async function hiringCafeOrgAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const maxPages = Number(cfg.maxPages ?? 25);
  const raw = Array.isArray(cfg.domains) ? (cfg.domains as unknown[]).map(String)
    : (cfg.domain != null ? [String(cfg.domain)] : []);
  const domains = [...new Set(raw.map((d) => normalizeOrgDomain(d)).filter(Boolean))];
  if (!domains.length) return [];

  if (domains.length === 1) { // single domain (Client Monitoring) — gate-managed like every other scrape
    const jobs = await hcRun(() => runPage({ site: "hiringcafe", timeoutMs: 45000 }, (page) => scrapeHiringCafeOrg(page, domains[0]!, maxPages)));
    console.log(`[hcorg] ${domains[0]} → ${jobs.length} jobs`);
    return jobs;
  }

  // Many domains (watchlist) — fetched through the adaptive gate (hcRun), which sets the real
  // concurrency and globally cools down on a block. One blocked/unknown domain can't sink the batch.
  const all: RawJob[] = [];
  await Promise.all(domains.map((domain) => (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const jobs = await hcRun(() => runPage({ site: "hiringcafe", timeoutMs: 45000 }, (page) => scrapeHiringCafeOrg(page, domain, maxPages)));
        all.push(...jobs);
        return;
      } catch (e) {
        const blocked = String((e as Error)?.message ?? e).includes("blocked");
        if (blocked && attempt < HCORG_RETRIES) { await hcCooldownWait(); continue; } // wait out the gate cooldown, then retry
        console.warn(`[hcorg] ${domain} failed: ${(e as Error).message}`);
        return;
      }
    }
  })()));
  console.log(`[hcorg] ${domains.length} domains → ${all.length} jobs (adaptive gate)`);
  return all;
}

/** Scrape one company's openings from hiring.cafe's /org/<domain> route, on an already-open page.
 *  Org pages embed jobs at pageProps.initialJobs (same shape as search ssrHits), 25/page, paginated
 *  by ?page=N, with pageProps.notInDatabase=true when the domain is unknown. Captures each job's
 *  hiring.cafe detail href (for optional description scraping) by pairing the page's /job/ anchors
 *  with initialJobs by index (only when the counts match). */
export async function scrapeHiringCafeOrg(page: Page, domain: string, maxPages: number, shouldStop?: () => boolean): Promise<RawJob[]> {
  const dom = normalizeOrgDomain(domain);
  if (!dom) return [];
  const collected: Array<{ hit: Hit; href: string | null }> = [];
  const seen = new Set<string>();
  for (let n = 0; n < maxPages; n++) {
    if (n > 0 && shouldStop?.()) break;
    const resp = await page.goto(`${BASE}/org/${encodeURIComponent(dom)}${n > 0 ? `?page=${n}` : ""}`, { waitUntil: "domcontentloaded", timeout: 45000 });
    if (n === 0 && looksBlocked(await page.content(), resp?.status())) throw new Error("hiringcafe-blocked");
    await page.waitForTimeout(400);
    const pd = (await page.evaluate(() => {
      const pp = (window as unknown as { __NEXT_DATA__?: any }).__NEXT_DATA__?.props?.pageProps ?? {};
      const jobs = (pp.initialJobs ?? []) as unknown[];
      const anchors = Array.from(document.querySelectorAll('a[href^="/job/"]')).map((a) => (a as HTMLAnchorElement).getAttribute("href"));
      return { jobs, anchors, notInDatabase: !!pp.notInDatabase, total: Number(pp.totalJobs ?? 0) };
    })) as { jobs: Hit[]; anchors: (string | null)[]; notInDatabase: boolean; total: number };
    if (pd.notInDatabase) break;       // domain unknown to hiring.cafe → no openings, not an error
    if (!pd.jobs.length) break;
    const pair = pd.anchors.length === pd.jobs.length; // 1:1 → trust index pairing for detail hrefs
    let fresh = 0;
    for (let i = 0; i < pd.jobs.length; i++) {
      const h = pd.jobs[i]; const id = h?.id;
      if (id && !seen.has(id)) { seen.add(id); collected.push({ hit: h, href: pair ? (pd.anchors[i] ?? null) : null }); fresh++; }
    }
    if (fresh === 0) break;                          // only dupes → end of results
    if (pd.total && collected.length >= pd.total) break; // collected the whole company
    await jitter(800, 1600);
  }
  return collected
    .map(({ hit, href }) => mapHit(hit, { source: "hcorg", domain: dom, hcUrl: href ? `${BASE}${href}` : null }))
    .filter((j): j is RawJob => !!j && !!j.title && j.title !== "(untitled)");
}

/** Fetch one job's full description (plain text) from its hiring.cafe detail page. The raw /job/<id>
 *  form 404s, so `hcUrl` must be the DOM anchor href captured by scrapeHiringCafeOrg. */
export async function scrapeJobDescription(page: Page, hcUrl: string): Promise<string | null> {
  const resp = await page.goto(hcUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  if (looksBlocked(await page.content(), resp?.status())) throw new Error("hiringcafe-blocked");
  if ((resp?.status() ?? 0) >= 400) return null;
  await page.waitForTimeout(250);
  const html = (await page.evaluate(() => {
    const job = (window as unknown as { __NEXT_DATA__?: any }).__NEXT_DATA__?.props?.pageProps?.job;
    return (job?.job_information?.description as string) ?? null;
  })) as string | null;
  if (!html) return null;
  const { load } = await import("cheerio");
  return load(html).text().replace(/\s+\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim() || null;
}

interface Hit {
  id?: string; apply_url?: string; source?: string; board_token?: string; is_expired?: boolean;
  collapse_key?: string; // hiring.cafe's own key for the SAME role across multiple ATS boards
  job_information?: { title?: string };
  v5_processed_job_data?: Record<string, any>;
  enriched_company_data?: Record<string, any>;
}

/** Highest degree hiring.cafe flagged as actually required/preferred (skips "Not Mentioned"), with
 *  fields of study if given — for the composed description of keyword-search jobs (no full JD prose). */
function composeDegrees(v5: Record<string, any>): string | null {
  const levels: Array<[string, string, string]> = [
    ["doctorate_degree_requirement", "doctorate_degree_fields_of_study", "Doctorate"],
    ["masters_degree_requirement", "masters_degree_fields_of_study", "Master's degree"],
    ["bachelors_degree_requirement", "bachelors_degree_fields_of_study", "Bachelor's degree"],
    ["associates_degree_requirement", "associates_degree_fields_of_study", "Associate's degree"],
  ];
  for (const [reqK, fieldK, label] of levels) {
    const req = v5[reqK];
    if (typeof req === "string" && req.trim() && !/not mentioned|not required|none/i.test(req)) {
      const fields = Array.isArray(v5[fieldK]) ? v5[fieldK].filter((x: unknown) => typeof x === "string") : [];
      return label + (fields.length ? ` in ${fields.join(", ")}` : "") + (/preferred/i.test(req) ? " (preferred)" : "");
    }
  }
  return null;
}
/** The perks hiring.cafe flagged true → labels, for the composed description. */
function composeBenefits(v5: Record<string, any>): string[] | null {
  const map: Array<[string, string]> = [
    ["401k_matching", "401(k) matching"], ["retirement_plan", "Retirement plan"],
    ["generous_paid_time_off", "Generous PTO"], ["generous_parental_leave", "Parental leave"],
    ["tuition_reimbursement", "Tuition reimbursement"], ["relocation_assistance", "Relocation assistance"],
    ["four_day_work_week", "4-day work week"],
  ];
  const out = map.filter(([k]) => v5[k] === true).map(([, label]) => label);
  return out.length ? out : null;
}

/** Map one ssrHit/initialJobs entry → normalized RawJob, keeping a curated facet blob in `raw`.
 *  opts.source tags the job (default "hiringcafe"; "hcorg" for /org/ results so the matcher refines
 *  them locally). opts.domain overrides the derived company domain (deterministic for /org/ scans).
 *  opts.hcUrl is the hiring.cafe detail href, stashed in raw.hc_url for optional description scraping. */
function mapHit(h: Hit, opts: { source?: string; domain?: string | null; hcUrl?: string | null } = {}): RawJob | null {
  if (!h?.id) return null;
  const v5 = h.v5_processed_job_data ?? {};
  const ec = h.enriched_company_data ?? {};
  const company = (ec.name as string) || (v5.company_name as string) || null;
  const title = (v5.core_job_title as string) || h.job_information?.title || "(untitled)";
  const url = h.apply_url || `${BASE}/job/${h.id}`;
  // Company domain: the enriched homepage first (real, not the obfuscated company_website), else the
  // apply_url host — extractDomain() returns null for known ATS hosts (gem/workday/icims/ashby/avature/
  // breezy…), so this only yields a real domain when the employer hosts its own careers page (jobs.yum.com).
  const homepage = typeof ec.homepage_uri === "string" && /^https?:\/\//.test(ec.homepage_uri) ? ec.homepage_uri : null;
  const domain = opts.domain !== undefined ? opts.domain : ((homepage && extractDomain(homepage)) || extractDomain(url));
  const location = (v5.formatted_workplace_location as string)
    || (Array.isArray(v5.workplace_cities) ? v5.workplace_cities[0] : null) || null;
  const workplace = String(v5.workplace_type ?? "");
  const postedAt = (v5.estimated_publish_date as string) || null;
  const expired = h.is_expired === true;

  return makeJob({
    source: opts.source ?? "hiringcafe",
    externalId: h.id,
    title,
    company,
    location,
    url,
    domain,
    // NOTE: hiring.cafe's collapse_key is COMPANY-level (every role at a company shares the same value),
    // so using it as the dedup identity collapsed all of a company's roles onto one row — a watchlist
    // kept ~1 job per company, and keyword searches dropped distinct roles too. Dedup on the apply URL
    // instead (unique per role; identical-destination cross-posts still collapse) via makeJob's fallback.
    dedupKey: null,
    remote: /remote|worldwide/i.test(workplace),
    postedAt,
    status: expired ? "closed" : "open",
    expiresAt: expired ? new Date(Date.now() - 86400e3).toISOString() : null, // keep it closed across re-sights
    raw: {
      ats: h.source && h.board_token ? `${h.source}:${h.board_token}` : null,
      apply_url: h.apply_url, homepage, hc_url: opts.hcUrl ?? null,
      requirements_summary: v5.requirements_summary ?? null, role_activities: v5.role_activities ?? null,
      tools: v5.technical_tools ?? null, certifications: v5.licenses_or_certifications ?? null,
      languages: v5.language_requirements ?? null, degrees: composeDegrees(v5), benefits: composeBenefits(v5),
      industry: ec.industries ?? v5.company_sector_and_industry ?? null,
      activities: ec.activities ?? v5.company_activities ?? null,
      tagline: ec.tagline ?? v5.company_tagline ?? null,
      employees: ec.nb_employees ?? null, founded: ec.year_founded ?? null,
      org_type: ec.organization_type ?? null, stock: ec.stock_symbol ?? null,
      funding_type: ec.latest_funding_type ?? null, funding_year: ec.latest_funding_year ?? null,
      seniority: v5.seniority_level ?? null, yoe: v5.min_industry_and_role_yoe ?? null,
      job_category: v5.job_category ?? null, commitment: v5.commitment ?? null, workplace_type: v5.workplace_type ?? null,
      comp_min: v5.yearly_min_compensation ?? null, comp_max: v5.yearly_max_compensation ?? null,
      currency: v5.listed_compensation_currency ?? null,
      visa_sponsorship: v5.visa_sponsorship ?? null, security_clearance: v5.security_clearance ?? null,
      is_expired: expired,
    },
  });
}
