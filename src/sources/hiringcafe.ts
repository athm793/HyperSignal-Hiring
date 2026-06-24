// hiring.cafe — a Next.js (Pages Router) app that server-renders every search result into
// window.__NEXT_DATA__.props.pageProps.ssrHits[]. We read that structured payload instead of
// scraping card text, which gives us the REAL apply_url, the ATS source+board_token, is_expired
// (exact open/closed), an accurate publish date, the company name, the company's real homepage
// (enriched_company_data.homepage_uri — note the card's company_website is obfuscated), and a
// deep facet set (industry, size, funding, seniority, YOE, visa, clearance, compensation).
import { withPage, jitter, looksBlocked } from "./browser.ts";
import { makeJob, extractDomain } from "../normalize.ts";
import type { Page } from "playwright";
import type { RawJob, SourceConfig } from "../types.ts";

const BASE = "https://hiring.cafe";

/** type: hiringcafe — { query, workplaceTypes?, commitmentTypes?, locations?, maxPages?, searchState?, enabled? } */
export async function hiringCafeAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const query = String(cfg.query ?? "").trim();
  const maxPages = Number(cfg.maxPages ?? 25);
  const searchState: Record<string, unknown> = { searchQuery: query };
  if (Array.isArray(cfg.workplaceTypes) && cfg.workplaceTypes.length) searchState.workplaceTypes = cfg.workplaceTypes;
  if (Array.isArray(cfg.commitmentTypes) && cfg.commitmentTypes.length) searchState.commitmentTypes = cfg.commitmentTypes;
  if (Array.isArray(cfg.locations) && cfg.locations.length) searchState.locations = cfg.locations;
  Object.assign(searchState, (cfg.searchState as object) ?? {});

  const jobs = await withPage({ site: "hiringcafe", timeoutMs: 45000 }, (page) => scrapeHiringCafe(page, searchState, maxPages));
  console.log(`[hiringcafe] "${query || JSON.stringify(searchState).slice(0, 40)}" → ${jobs.length} jobs (structured)`);
  return jobs;
}

/** Scrape hiring.cafe's structured ssrHits for a given searchState, on an already-open page.
 *  Shared by the adapter (serial) and the account-check (its own concurrency pool).
 *  shouldStop lets a caller (e.g. a cancelled account-check) wind down between pages. */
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

interface Hit {
  id?: string; apply_url?: string; source?: string; board_token?: string; is_expired?: boolean;
  job_information?: { title?: string };
  v5_processed_job_data?: Record<string, any>;
  enriched_company_data?: Record<string, any>;
}

/** Map one ssrHit → normalized RawJob, keeping a curated facet blob in `raw`. */
function mapHit(h: Hit): RawJob | null {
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
  const domain = (homepage && extractDomain(homepage)) || extractDomain(url);
  const location = (v5.formatted_workplace_location as string)
    || (Array.isArray(v5.workplace_cities) ? v5.workplace_cities[0] : null) || null;
  const workplace = String(v5.workplace_type ?? "");
  const postedAt = (v5.estimated_publish_date as string) || null;
  const expired = h.is_expired === true;

  return makeJob({
    source: "hiringcafe",
    externalId: h.id,
    title,
    company,
    location,
    url,
    domain,
    remote: /remote|worldwide/i.test(workplace),
    postedAt,
    status: expired ? "closed" : "open",
    expiresAt: expired ? new Date(Date.now() - 86400e3).toISOString() : null, // keep it closed across re-sights
    raw: {
      ats: h.source && h.board_token ? `${h.source}:${h.board_token}` : null,
      apply_url: h.apply_url, homepage,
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
