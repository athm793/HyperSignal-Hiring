// Maps the ONE standardized search onto each source's native params, so the user
// never hand-configures sources. Also derives the normalized matcher filters.
import type { ClientConfig, SourceConfig, ClientFilters } from "./types.ts";

const DUMMY_INTERVAL = "0 * * * *"; // per-client cron drives timing; adapters ignore this

const REMOTE_RSS = [
  "https://remoteok.com/rss",
  "https://weworkremotely.com/remote-jobs.rss",
  "https://jobicy.com/?feed=job_feed",
];
const DEFAULT_ATS = [
  { provider: "greenhouse", client: "stripe" }, { provider: "greenhouse", client: "airbnb" },
  { provider: "greenhouse", client: "gusto" }, { provider: "greenhouse", client: "gitlab" },
  { provider: "greenhouse", client: "instacart" }, { provider: "lever", client: "leverdemo" },
  { provider: "ashby", client: "ramp" }, { provider: "ashby", client: "linear" },
];
const DEFAULT_CL_CITIES = ["newyork", "losangeles", "chicago", "houston", "miami"];
const CITY_MAP: Record<string, string> = {
  "new york": "newyork", "los angeles": "losangeles", "san francisco": "sfbay", "bay area": "sfbay",
  chicago: "chicago", houston: "houston", miami: "miami", atlanta: "atlanta", dallas: "dallas",
  seattle: "seattle", boston: "boston", denver: "denver", phoenix: "phoenix", austin: "austin",
  philadelphia: "philadelphia", "san diego": "sandiego", portland: "portland", "washington": "washingtondc",
  "las vegas": "lasvegas", nashville: "nashville", charlotte: "charlotte", orlando: "orlando", detroit: "detroit",
};

// Canonical job function → native source params. Each source ignores it if no mapping.
const CATEGORY_MAP: Record<string, { cl?: string; muse?: string; remotive?: string }> = {
  customer_service: { cl: "csr", muse: "Customer Service", remotive: "customer-support" },
  admin:            { cl: "ofc", muse: "Operations" },
  data_entry:       { cl: "ofc", remotive: "data" },
  accounting:       { cl: "acc", muse: "Accounting", remotive: "finance-legal" },
  sales:            { cl: "sls", muse: "Sales", remotive: "sales" },
  marketing:        { cl: "mar", muse: "Marketing & PR", remotive: "marketing" },
  healthcare:       { cl: "hea", muse: "Healthcare" },
  software_it:      { cl: "sof", muse: "Software Engineering", remotive: "software-dev" },
  general_labor:    { cl: "lab" },
};
const SENIORITY_TO_MUSE: Record<string, string> = {
  entry: "Entry Level", mid: "Mid Level", senior: "Senior Level",
};
// Per-keyword page ceiling PER SOURCE. Every keyword gets its own full pagination — these are
// just upper bounds; each adapter stops early (break) the moment a page returns no new results,
// so a narrow query ends after a few pages while a broad one keeps going. "deep" (default) means
// "scrape everything"; standard/quick only exist to throttle for speed. Keys: simplyhired, hiringcafe,
// refereeai, himalayas pages, craigslist offset-pages, hnalgolia.
const DEPTH_PAGES: Record<string, { sh: number; hc: number; ra: number; hi: number; cl: number; hn: number }> = {
  quick:    { sh: 5,  hc: 8,  ra: 8,  hi: 4,  cl: 6,  hn: 3 },
  standard: { sh: 15, hc: 25, ra: 18, hi: 8,  cl: 12, hn: 5 },
  deep:     { sh: 40, hc: 90, ra: 40, hi: 20, cl: 25, hn: 8 },
};

function deriveCities(location?: string): string[] {
  if (!location) return DEFAULT_CL_CITIES;
  const low = location.toLowerCase();
  for (const [k, v] of Object.entries(CITY_MAP)) if (low.includes(k)) return [v];
  return DEFAULT_CL_CITIES;
}
export function remoteToWorkplace(remote?: string): string[] | undefined {
  return remote === "remote" ? ["Remote"] : remote === "hybrid" ? ["Hybrid"] : remote === "onsite" ? ["Onsite"] : undefined;
}
function jobTypesToEmployment(jt?: string[]): string[] | undefined {
  const m: Record<string, string> = { "Full Time": "1", "Part Time": "2", "Contract": "3" };
  const r = (jt ?? []).map((x) => m[x]).filter(Boolean) as string[];
  return r.length ? r : undefined;
}

/** Build the concrete adapter configs for a client from its standardized search. */
export function materializeSources(client: ClientConfig): SourceConfig[] {
  const s = client.search ?? { keywords: [] };
  const kws = (s.keywords ?? []).filter(Boolean);
  const enabled = new Set(client.sources ?? []);
  const adv = client.advanced ?? {};
  const dpd = s.datePostedDays || undefined;
  const wp = remoteToWorkplace(s.remote);
  const ct = s.jobTypes?.length ? s.jobTypes : undefined;
  const out: SourceConfig[] = [];
  const queryKws = kws.length ? kws : [""];
  const cat = s.category ? CATEGORY_MAP[s.category] : undefined;
  // Run EVERY keyword on EVERY enabled source, each with full per-keyword pagination. No shared
  // budget and no keyword cap — adapters stop early when a query is exhausted, so 15+ keywords are
  // fine. searchDepth only sets the per-keyword page ceiling (deep = scrape all). Matcher filters all.
  const d = DEPTH_PAGES[s.searchDepth ?? "deep"] ?? DEPTH_PAGES.deep!;

  for (const kw of queryKws) {
    if (enabled.has("simplyhired")) out.push({ type: "simplyhired", interval: DUMMY_INTERVAL, query: kw, location: s.location ?? "", datePostedDays: dpd, maxPages: d.sh } as SourceConfig);
    if (enabled.has("hiringcafe")) out.push({ type: "hiringcafe", interval: DUMMY_INTERVAL, query: [kw, s.location].filter(Boolean).join(" "), workplaceTypes: wp, commitmentTypes: ct, maxPages: d.hc } as SourceConfig);
    if (enabled.has("refereeai")) out.push({ type: "refereeai", interval: DUMMY_INTERVAL, query: kw, maxPages: d.ra } as SourceConfig);
    if (enabled.has("himalayas")) out.push({ type: "himalayas", interval: DUMMY_INTERVAL, query: kw, limit: 50, pages: d.hi } as SourceConfig);
    if (enabled.has("hnalgolia")) out.push({ type: "hnalgolia", interval: DUMMY_INTERVAL, query: kw, maxPages: d.hn } as SourceConfig);
  }
  // craigslist takes many queries in one config; cities derived from location; category narrows
  if (enabled.has("craigslist")) out.push({ type: "craigslist", interval: DUMMY_INTERVAL, cities: adv.craigslistCities ?? deriveCities(s.location), category: cat?.cl ?? "jjj", queries: kws.length ? kws : ["jobs"], employment_type: jobTypesToEmployment(ct), maxPages: d.cl } as SourceConfig);
  // muse: location + category + seniority level (Muse has no keyword search param; matcher filters)
  if (enabled.has("muse")) out.push({ type: "muse", interval: DUMMY_INTERVAL, location: s.location ? [s.location] : [], category: cat?.muse ? [cat.muse] : undefined, level: s.seniority && SENIORITY_TO_MUSE[s.seniority] ? [SENIORITY_TO_MUSE[s.seniority]] : undefined, maxPages: 15 } as SourceConfig);
  // ats: curated popular boards (company-named jobs)
  if (enabled.has("ats")) out.push({ type: "ats", interval: DUMMY_INTERVAL, boards: adv.atsBoards ?? DEFAULT_ATS } as SourceConfig);
  // remote boards (RSS)
  if (enabled.has("rss")) out.push({ type: "rss", interval: DUMMY_INTERVAL, urls: adv.rssUrls ?? REMOTE_RSS } as SourceConfig);
  return out;
}

/** Normalized filters for the matcher (works identically across every source). */
export function getFilters(client: ClientConfig): ClientFilters & {
  datePostedDays?: number; remoteMode?: string;
  excludeCompanies?: string[]; seniority?: string; matchIn?: string; keywordMode?: string;
} {
  const s = client.search ?? { keywords: [] };
  return {
    include_keywords: s.keywords ?? [],
    exclude_keywords: s.exclude ?? [],
    excludeCompanies: s.excludeCompanies ?? [],
    remote_only: s.remote === "remote",
    remoteMode: s.remote ?? "any",
    datePostedDays: s.datePostedDays || 0,
    seniority: s.seniority ?? "any",
    matchIn: s.matchIn ?? "all",
    keywordMode: s.keywordMode ?? "any",
  };
}

/** The user-facing roster of searchable sources (drives the editor toggles). */
export const SOURCE_ROSTER: { type: string; label: string; note: string }[] = [
  { type: "simplyhired", label: "SimplyHired", note: "local jobs, company names" },
  { type: "craigslist", label: "Craigslist", note: "local / small business" },
  { type: "hiringcafe", label: "hiring.cafe", note: "aggregator, 40+ ATS" },
  { type: "refereeai", label: "RefereeAI", note: "direct from company pages" },
  { type: "ats", label: "Company career pages", note: "Greenhouse/Lever/Ashby" },
  { type: "muse", label: "The Muse", note: "curated employers" },
  { type: "himalayas", label: "Himalayas", note: "remote jobs" },
  { type: "rss", label: "Remote boards", note: "RemoteOK, We Work Remotely…" },
  { type: "hnalgolia", label: "Hacker News", note: "Who's Hiring" },
];
