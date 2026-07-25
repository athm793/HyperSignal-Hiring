// Direct ATS sources — free, public, unauthenticated job JSON that Greenhouse, Lever, and Ashby
// publish so companies can embed jobs on their own career sites. We read them straight from the
// source: fresher than hiring.cafe, FULL job descriptions for free, and coverage for companies
// hiring.cafe doesn't have. Everything normalizes through makeJob into the one standard job shape,
// tagged source "ats:<vendor>:<slug>", and the existing dedup (apply URL) collapses a posting seen via
// both hiring.cafe and its ATS onto one row — the richer ATS description wins via upgradeDesc.
//
// These hit the ATS hosts directly with a plain fetch (NOT the hiring.cafe gate — different hosts),
// at low volume (a watchlist refresh), which is exactly what these public boards are built for. No
// proxies, no keys, no cost — ever.
import { load } from "cheerio";
import { makeJob, normalizeOrgDomain } from "../normalize.ts";
import { dbGetAtsBoards, dbSaveAtsProbe } from "../db.ts";
import type { RawJob, SourceConfig } from "../types.ts";

// Vendors are probed in two waves (see discoverAtsBoards): the three US-centric ones first, and the
// four with heavy non-US usage only when those find nothing — so an existing US-only watchlist pays
// no extra requests for the wider coverage.
//
// Every endpoint below was probed against a live board with real jobs before its parser was written.
// A trap worth remembering: an empty board and a wrong slug look identical (Workable answers 200 with
// `jobs: []` for both), so "the endpoint returned nothing" proves nothing — find a tenant that is
// actually hiring before concluding an API is dead.
//
// Still NOT included: Teamtailor, Keka, Darwinbox and Workday all require an API key or per-tenant
// auth, so there is no keyless board to read.
export type AtsVendor = "greenhouse" | "lever" | "ashby" | "smartrecruiters" | "personio" | "workable" | "recruitee";
const US_WAVE: AtsVendor[] = ["greenhouse", "lever", "ashby"];
const EU_WAVE: AtsVendor[] = ["smartrecruiters", "personio", "workable", "recruitee"];
const UA = "Mozilla/5.0 (compatible; HyperSignal/1.0; +local hiring-signal tool)";
const TIMEOUT_MS = Math.max(3000, Number(process.env.ATS_TIMEOUT_MS ?? 15000));

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`ats-http-${r.status}`);
  return r.json();
}
/** HTML (or entity-encoded HTML) → readable plain text. */
function htmlToText(html: unknown): string | null {
  if (typeof html !== "string" || !html.trim()) return null;
  const t = load(html).text().replace(/\s+\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return t || null;
}
const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

// ───────────────────────── per-vendor fetchers ─────────────────────────

/** Greenhouse: boards-api.greenhouse.io/v1/boards/<slug>/jobs?content=true (content = full HTML JD). */
export async function fetchGreenhouse(slug: string, domain: string | null): Promise<RawJob[]> {
  const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  return jobs.map((j: any): RawJob | null => {
    const url = String(j.absolute_url ?? "");
    if (!url || !j.title) return null;
    const description = htmlToText(j.content); // Greenhouse content is entity-encoded HTML
    const raw: Record<string, unknown> = {
      ats: "greenhouse",
      department: j.departments?.[0]?.name ?? null,
      industry: null,
      offices: (j.offices ?? []).map((o: any) => o?.name).filter(Boolean),
      hc_url: null, // ATS jobs already carry the full description; no hiring.cafe detail scrape needed
    };
    if (description) raw.description = description;
    return makeJob({
      source: `ats:greenhouse:${slug}`, externalId: `gh:${j.id}`, title: String(j.title),
      company: j.company_name ?? null, location: j.location?.name ?? null, url,
      postedAt: j.first_published ?? j.updated_at ?? null,
      domain: domain ?? undefined, raw,
    });
  }).filter((j: RawJob | null): j is RawJob => !!j);
}

/** Lever: api.lever.co/v0/postings/<slug>?mode=json (descriptionPlain + salary in categories/salaryRange). */
export async function fetchLever(slug: string, domain: string | null): Promise<RawJob[]> {
  const data = await getJson(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
  const jobs = Array.isArray(data) ? data : [];
  return jobs.map((j: any): RawJob | null => {
    const url = String(j.hostedUrl ?? j.applyUrl ?? "");
    if (!url || !j.text) return null;
    const cat = j.categories ?? {};
    const descParts = [j.descriptionPlain, j.additionalPlain].filter((s: unknown) => typeof s === "string" && s.trim());
    const raw: Record<string, unknown> = {
      ats: "lever", department: cat.department ?? null, commitment: cat.commitment ?? null,
      workplaceType: j.workplaceType ?? null, hc_url: null,
    };
    if (descParts.length) raw.description = descParts.join("\n\n");
    const sr = j.salaryRange ?? cat.salaryRange;
    if (sr) { const lo = num(sr.min), hi = num(sr.max); if (lo) raw.comp_min = lo; if (hi) raw.comp_max = hi; if (sr.currency) raw.currency = sr.currency; }
    const workplace = String(j.workplaceType ?? "").toLowerCase();
    return makeJob({
      source: `ats:lever:${slug}`, externalId: `lv:${j.id}`, title: String(j.text),
      company: null, location: cat.location ?? (Array.isArray(cat.allLocations) ? cat.allLocations[0] : null) ?? null, url,
      postedAt: j.createdAt ? new Date(Number(j.createdAt)).toISOString() : null,
      remote: workplace === "remote" ? true : undefined,
      domain: domain ?? undefined, raw,
    });
  }).filter((j: RawJob | null): j is RawJob => !!j);
}

/** Ashby: api.ashbyhq.com/posting-api/job-board/<slug>?includeCompensation=true. */
export async function fetchAshby(slug: string, domain: string | null): Promise<RawJob[]> {
  const data = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  return jobs.map((j: any): RawJob | null => {
    const url = String(j.jobUrl ?? j.applyUrl ?? "");
    if (!url || !j.title) return null;
    const description = (typeof j.descriptionPlain === "string" && j.descriptionPlain.trim())
      ? j.descriptionPlain.trim() : htmlToText(j.descriptionHtml);
    const raw: Record<string, unknown> = {
      ats: "ashby", department: j.department ?? null, team: j.team ?? null,
      employmentType: j.employmentType ?? null, hc_url: null,
    };
    if (description) raw.description = description;
    // Ashby compensation: compensationTiers[].components or a top-level range; extract a best-effort band.
    const comp = j.compensation;
    const tier = comp?.compensationTiers?.[0] ?? comp;
    const lo = num(tier?.minValue ?? tier?.compensationRange?.minValue);
    const hi = num(tier?.maxValue ?? tier?.compensationRange?.maxValue);
    if (lo) raw.comp_min = lo; if (hi) raw.comp_max = hi;
    const cur = tier?.currencyCode ?? tier?.compensationRange?.currencyCode; if (cur) raw.currency = cur;
    return makeJob({
      source: `ats:ashby:${slug}`, externalId: `ab:${j.id}`, title: String(j.title),
      company: null, location: j.location ?? null, url,
      postedAt: j.publishedAt ?? null, remote: j.isRemote === true ? true : undefined,
      domain: domain ?? undefined, raw,
    });
  }).filter((j: RawJob | null): j is RawJob => !!j);
}

/** SmartRecruiters: api.smartrecruiters.com/v1/companies/<slug>/postings — the public posting list.
 *  Heavily used across Europe (Bosch, Visa, Ubisoft…), keyless, and it returns a real country per job.
 *  Descriptions live behind a per-posting call, so we don't fetch them: 1 request per board beats 200. */
export async function fetchSmartRecruiters(slug: string, domain: string | null, opts?: AtsFetchOpts): Promise<RawJob[]> {
  const out: RawJob[] = [];
  const LIMIT = 100, MAX_PAGES = 5; // 500 postings/board is far past any watchlist company's real board
  // Discovery only asks "does this board exist?", which one posting answers. Walking all five pages
  // for that meant up to 5 SERIAL round trips at ATS_TIMEOUT_MS each (75s) and 500 RawJob objects
  // built via makeJob and then thrown away — and the EU wave's whole wall time is this walk.
  const pages = opts?.existenceOnly ? 1 : MAX_PAGES;
  for (let page = 0; page < pages; page++) {
    const data = await getJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=${LIMIT}&offset=${page * LIMIT}`);
    const items = Array.isArray(data?.content) ? data.content : [];
    for (const j of items) {
      if (!j?.id || !j?.name) continue;
      const loc = j.location ?? {};
      const company = j.company?.name ?? j.company?.identifier ?? null;
      const raw: Record<string, unknown> = {
        ats: "smartrecruiters", department: j.department?.label ?? null,
        industry: j.industry?.label ?? null, job_category: j.function?.label ?? null,
        commitment: j.typeOfEmployment?.label ?? null, experience_level: j.experienceLevel?.label ?? null,
        hc_url: null,
      };
      out.push(makeJob({
        source: `ats:smartrecruiters:${slug}`, externalId: `sr:${j.id}`, title: String(j.name),
        company, location: loc.fullLocation ?? ([loc.city, loc.region, loc.country].filter(Boolean).join(", ") || null),
        url: `https://jobs.smartrecruiters.com/${encodeURIComponent(j.company?.identifier ?? slug)}/${j.id}`,
        postedAt: j.releasedDate ?? null, remote: loc.remote === true ? true : undefined,
        domain: domain ?? undefined, raw,
      }));
    }
    if (items.length < LIMIT) break;
  }
  return out;
}

/** Personio: <slug>.jobs.personio.de/xml — the public board feed of the dominant German-speaking HR
 *  suite, so it reaches DACH companies none of the US ATS vendors carry. XML, keyless, one request. */
export async function fetchPersonio(slug: string, domain: string | null): Promise<RawJob[]> {
  const r = await fetch(`https://${encodeURIComponent(slug)}.jobs.personio.de/xml`, {
    headers: { "User-Agent": UA, Accept: "application/xml, text/xml" }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`ats-http-${r.status}`);
  const $ = load(await r.text(), { xmlMode: true });
  const out: RawJob[] = [];
  $("position").each((_i, el) => {
    const p = $(el);
    const id = p.find("> id").first().text().trim();
    const title = p.find("> name").first().text().trim();
    if (!id || !title) return;
    // Offices are separate elements — the main one plus any additional; join so the geo layer sees them all.
    const offices = [p.find("> office").first().text().trim(), ...p.find("additionalOffices > office").map((_j, o) => $(o).text().trim()).get()]
      .filter(Boolean);
    const desc = p.find("jobDescriptions jobDescription").map((_j, d) => {
      const name = $(d).find("name").first().text().trim(), value = htmlToText($(d).find("value").first().text());
      return [name, value].filter(Boolean).join("\n");
    }).get().filter(Boolean).join("\n\n");
    const raw: Record<string, unknown> = {
      ats: "personio", department: p.find("> department").first().text().trim() || null,
      job_category: p.find("> recruitingCategory").first().text().trim() || null,
      seniority: p.find("> seniority").first().text().trim() || null,
      commitment: p.find("> schedule").first().text().trim() || null,
      employmentType: p.find("> employmentType").first().text().trim() || null,
      hc_url: null,
    };
    if (desc) raw.description = desc;
    out.push(makeJob({
      source: `ats:personio:${slug}`, externalId: `pe:${id}`, title,
      company: p.find("> subcompany").first().text().trim() || null,
      location: offices.join(", ") || null,
      url: `https://${slug}.jobs.personio.de/job/${id}`,
      postedAt: p.find("> createdAt").first().text().trim() || null,
      domain: domain ?? undefined, raw,
    }));
  });
  return out;
}

/** Workable: apply.workable.com/api/v1/widget/accounts/<slug>?details=true — the same JSON the public
 *  board renders from. Keyless, one request, and it carries the FULL HTML description plus a
 *  structured locations[] with ISO country codes. Heavy usage across Europe and the Middle East. */
export async function fetchWorkable(slug: string, domain: string | null): Promise<RawJob[]> {
  const data = await getJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`);
  const company = typeof data?.name === "string" ? data.name : null;
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  return jobs.map((j: any): RawJob | null => {
    const url = String(j.url ?? j.shortlink ?? j.application_url ?? "");
    if (!url || !j.title || !j.shortcode) return null;
    const loc0 = Array.isArray(j.locations) ? j.locations[0] : null;
    // City/state/country are separate fields and often blank — join what exists so the geo layer
    // sees a real location string rather than ", , Portugal".
    const location = [j.city || loc0?.city, j.state || loc0?.region, j.country || loc0?.country]
      .map((s: unknown) => (typeof s === "string" ? s.trim() : "")).filter(Boolean).join(", ") || null;
    const raw: Record<string, unknown> = {
      ats: "workable", department: j.department ?? null, industry: j.industry ?? null,
      job_category: j.function ?? null, commitment: j.employment_type ?? null,
      seniority: j.experience ?? null, degrees: j.education ?? null, hc_url: null,
    };
    const description = htmlToText(j.description);
    if (description) raw.description = description;
    return makeJob({
      source: `ats:workable:${slug}`, externalId: `wk:${j.shortcode}`, title: String(j.title),
      company, location, url,
      postedAt: j.published_on ?? j.created_at ?? null,
      remote: j.telecommuting === true ? true : undefined,
      domain: domain ?? undefined, raw,
    });
  }).filter((j: RawJob | null): j is RawJob => !!j);
}

/** Recruitee: <slug>.recruitee.com/api/offers — the documented unauthenticated careers-site API.
 *  Strong in the Benelux/DACH/Nordics. Returns description AND requirements as separate HTML, plus
 *  a real currency on the salary band (which is exactly why we stopped defaulting currency to USD). */
export async function fetchRecruitee(slug: string, domain: string | null): Promise<RawJob[]> {
  const data = await getJson(`https://${encodeURIComponent(slug)}.recruitee.com/api/offers`);
  const offers = Array.isArray(data?.offers) ? data.offers : [];
  return offers.map((o: any): RawJob | null => {
    const url = String(o.careers_url ?? o.careers_apply_url ?? "");
    if (!url || !o.title || o.id == null) return null;
    if (o.status && o.status !== "published") return null; // the feed is published-only, but don't assume
    const location = [o.city, o.state_name, o.country].map((s: unknown) => (typeof s === "string" ? s.trim() : ""))
      .filter(Boolean).join(", ") || null;
    const raw: Record<string, unknown> = {
      ats: "recruitee", department: o.department ?? null, job_category: o.category_code ?? null,
      commitment: o.employment_type_code ?? null, seniority: o.experience_code ?? null,
      degrees: o.education_code ?? null, workplaceType: o.remote ? "Remote" : o.hybrid ? "Hybrid" : o.on_site ? "Onsite" : null,
      hc_url: null,
    };
    const description = [htmlToText(o.description), htmlToText(o.requirements)].filter(Boolean).join("\n\n");
    if (description) raw.description = description;
    // Only a real currency is recorded — Recruitee often has the band empty with just a currency set.
    const lo = num(o.salary?.min), hi = num(o.salary?.max);
    if (lo) raw.comp_min = lo; if (hi) raw.comp_max = hi;
    if ((lo || hi) && typeof o.salary?.currency === "string" && o.salary.currency.trim()) raw.currency = o.salary.currency.trim();
    return makeJob({
      source: `ats:recruitee:${slug}`, externalId: `rc:${o.id}`, title: String(o.title),
      company: o.company_name ?? null, location, url,
      // "2026-06-11 12:23:24 UTC" is not ISO — normalise so postedAt parses everywhere.
      postedAt: typeof o.published_at === "string" ? o.published_at.replace(" UTC", "Z").replace(" ", "T") : null,
      remote: o.remote === true ? true : undefined,
      domain: domain ?? undefined, raw,
    });
  }).filter((j: RawJob | null): j is RawJob => !!j);
}

/** `existenceOnly` = the caller just needs to know whether the board has ANY posting (discovery),
 *  so a paginated fetcher may stop after the first page. Fetchers that make one request ignore it. */
export interface AtsFetchOpts { existenceOnly?: boolean }
const FETCHERS: Record<AtsVendor, (slug: string, domain: string | null, opts?: AtsFetchOpts) => Promise<RawJob[]>> = {
  greenhouse: fetchGreenhouse, lever: fetchLever, ashby: fetchAshby,
  smartrecruiters: fetchSmartRecruiters, personio: fetchPersonio,
  workable: fetchWorkable, recruitee: fetchRecruitee,
};

// ───────────────────────── discovery ─────────────────────────

/** Candidate board slugs for a domain: `stripe.com` → ["stripe"], `acme-corp.io` → ["acme-corp","acmecorp"]. */
export function candidateSlugs(domain: string): string[] {
  const dom = normalizeOrgDomain(domain);
  if (!dom) return [];
  const base = dom.split(".")[0] ?? dom; // registrable name before the TLD
  const slugs = new Set<string>([base]);
  if (base.includes("-")) slugs.add(base.replace(/-/g, "")); // hyphen and no-hyphen variants
  return [...slugs].filter(Boolean);
}

/** Probe one (vendor, slug) — resolves to the slug when the board exists AND lists jobs, else null. */
async function probe(vendor: AtsVendor, slug: string, domain: string): Promise<{ vendor: AtsVendor; slug: string } | null> {
  try {
    const jobs = await FETCHERS[vendor](slug, domain, { existenceOnly: true });
    return jobs.length ? { vendor, slug } : null; // an empty board is indistinguishable from a wrong slug → treat as miss
  } catch { return null; }
}

/** Discover which ATS boards a domain publishes. Probes each vendor × candidate-slug in parallel and
 *  returns every hit (a company can post on more than one ATS). Caller caches positives + negatives. */
export async function discoverAtsBoards(domain: string): Promise<Array<{ vendor: AtsVendor; slug: string }>> {
  const slugs = candidateSlugs(domain);
  if (!slugs.length) return [];
  const byVendor = new Map<AtsVendor, { vendor: AtsVendor; slug: string }>();
  const runWave = async (vendors: AtsVendor[]) => {
    const results = await Promise.all(vendors.flatMap((v) => slugs.map((s) => probe(v, s, domain))));
    // First hit per vendor (don't double-count hyphen/no-hyphen variants of the same board).
    for (const r of results) if (r && !byVendor.has(r.vendor)) byVendor.set(r.vendor, r);
  };
  await runWave(US_WAVE);
  // Second wave only when the first found nothing: a company already on Greenhouse isn't also on
  // Personio, so existing (mostly US) watchlists pay zero extra requests for the wider coverage.
  if (!byVendor.size) await runWave(EU_WAVE);
  return [...byVendor.values()];
}

/** Cache-first discovery: returns the domain's live boards, probing (and caching pos+neg) on a miss. */
export async function discoverAndCacheAts(domain: string): Promise<Array<{ vendor: AtsVendor; slug: string }>> {
  const dom = normalizeOrgDomain(domain);
  if (!dom) return [];
  const cached = dbGetAtsBoards(dom); // rows within TTL (positive 24h, negative 7d)
  if (cached.length) return cached.filter((r) => r.found && r.slug).map((r) => ({ vendor: r.vendor as AtsVendor, slug: r.slug! }));
  const found = await discoverAtsBoards(dom);
  dbSaveAtsProbe(dom, found);
  return found;
}

/** Build `ats` source configs for a set of domains (cache-first discovery). Used by watchlists +
 *  account checks to pull each company's ATS board directly alongside the hiring.cafe /org/ scan. */
export async function atsSourcesForDomains(domains: string[], maxPages: number, interval: string): Promise<SourceConfig[]> {
  const uniq = [...new Set(domains.map((d) => normalizeOrgDomain(d)).filter(Boolean))];
  // Discovery runs BEFORE the ingest source-pool, so a plain Promise.all here would fan out every domain
  // at once — each doing up to 6 probe fetches on a cold cache. A large watchlist would fire thousands of
  // concurrent requests at the ATS hosts. Bound it with a small worker pool (each domain's cached result
  // returns instantly, so only cold-cache domains actually hit the network).
  const POOL = Math.max(1, Number(process.env.ATS_DISCOVERY_CONCURRENCY) || 6);
  const out: SourceConfig[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < uniq.length; i = next++) {
      const dom = uniq[i]!;
      try {
        const boards = await discoverAndCacheAts(dom);
        for (const b of boards) out.push({ type: "ats", interval, vendor: b.vendor, slug: b.slug, domain: dom, maxPages } as SourceConfig);
      } catch { /* one domain's discovery failing never blocks the rest */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL, uniq.length) }, worker));
  return out;
}

// ───────────────────────── adapter ─────────────────────────

/** type: ats — { vendor, slug, domain?, enabled? }. Pulls one company's live jobs from one ATS board. */
export async function atsAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const vendor = String(cfg.vendor ?? "") as AtsVendor;
  const slug = String(cfg.slug ?? "");
  const fetcher = FETCHERS[vendor];
  if (!fetcher || !slug) return [];
  const domain = cfg.domain != null ? normalizeOrgDomain(String(cfg.domain)) : null;
  try {
    const jobs = await fetcher(slug, domain);
    console.log(`[ats] ${vendor}:${slug} → ${jobs.length} jobs`);
    return jobs;
  } catch (e) {
    console.warn(`[ats] ${vendor}:${slug} failed: ${(e as Error).message}`);
    return [];
  }
}
