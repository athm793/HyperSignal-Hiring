// Maps the ONE hiring.cafe-modeled search onto concrete adapter configs.
//   Corporate           → hiring.cafe only (1:1 server-side filtering)
//   Corporate + Local   → hiring.cafe + Craigslist + SimplyHired (local-SMB reach; best-effort filters)
import type { ClientConfig, SourceConfig } from "./types.ts";
import { buildSearchState, locationLabel } from "./hiringcafeFilters.ts";
import { countryFromLocation } from "./geo.ts";

const DUMMY_INTERVAL = "0 * * * *"; // per-client cron drives timing; adapters ignore this

// Map a human location label → a Craigslist city subdomain (local mode only).
const CITY_MAP: Record<string, string> = {
  "new york": "newyork", "los angeles": "losangeles", "san francisco": "sfbay", "bay area": "sfbay",
  chicago: "chicago", houston: "houston", miami: "miami", atlanta: "atlanta", dallas: "dallas",
  seattle: "seattle", boston: "boston", denver: "denver", phoenix: "phoenix", austin: "austin",
  philadelphia: "philadelphia", "san diego": "sandiego", portland: "portland", "washington": "washingtondc",
  "las vegas": "lasvegas", nashville: "nashville", charlotte: "charlotte", orlando: "orlando", detroit: "detroit",
  // Craigslist runs city sites outside the US too — without these, a search for London or Berlin
  // silently fell back to scraping five US cities and returned irrelevant local ads.
  london: "london", manchester: "manchester", birmingham: "birmingham", glasgow: "glasgow", dublin: "dublin",
  berlin: "berlin", munich: "munich", hamburg: "hamburg", frankfurt: "frankfurt",
  paris: "paris", amsterdam: "amsterdam", brussels: "brussels", zurich: "zurich", geneva: "geneva",
  madrid: "madrid", barcelona: "barcelona", rome: "rome", milan: "milan", lisbon: "lisbon",
  stockholm: "stockholm", copenhagen: "copenhagen", oslo: "oslo", helsinki: "helsinki", warsaw: "warsaw", prague: "prague", vienna: "vienna",
  toronto: "toronto", vancouver: "vancouver", montreal: "montreal", calgary: "calgary", ottawa: "ottawa",
  sydney: "sydney", melbourne: "melbourne", brisbane: "brisbane", perth: "perth", auckland: "auckland",
  tokyo: "tokyo", singapore: "singapore", "hong kong": "hongkong", seoul: "seoul", bangkok: "bangkok",
  mumbai: "mumbai", delhi: "delhi", bangalore: "bangalore", chennai: "chennai", pune: "pune",
  "mexico city": "mexicocity", "sao paulo": "saopaulo", "são paulo": "saopaulo", "buenos aires": "buenosaires",
  "tel aviv": "telaviv", dubai: "dubai", "cape town": "capetown", johannesburg: "johannesburg",
};
const DEFAULT_CL_CITIES = ["newyork", "losangeles", "chicago", "houston", "miami"];

// Per-keyword page ceilings. "deep" (default) = scrape everything; adapters stop early when a query
// is exhausted. hc = hiring.cafe, cl = Craigslist, sh = SimplyHired.
const DEPTH_PAGES: Record<string, { hc: number; cl: number; sh: number }> = {
  quick:    { hc: 8,   cl: 6,  sh: 5 },
  standard: { hc: 25,  cl: 12, sh: 15 },
  // "deep" = the "All pages (most thorough)" setting: a ceiling high enough that it never cuts a query
  // off (adapters stop early when a query is exhausted). hc 250 ≈ 24.5k postings/keyword — beyond any
  // realistic single-keyword result set. Pick Fast/Balanced if you want to bound fetch time instead.
  deep:     { hc: 250, cl: 60, sh: 90 },
};

function deriveCities(label?: string): string[] {
  if (!label) return DEFAULT_CL_CITIES;
  const low = label.toLowerCase();
  for (const [k, v] of Object.entries(CITY_MAP)) if (low.includes(k)) return [v];
  // A location we KNOW is outside the US and can't map to a Craigslist city gets NO Craigslist
  // source. The US-cities fallback would otherwise scrape New York for a search about Lisbon and
  // present the results as local matches.
  const cc = countryFromLocation(label);
  if (cc && cc !== "US") {
    console.log(`[craigslist] no city site for "${label}" (${cc}) — skipping Craigslist for this search`);
    return [];
  }
  return DEFAULT_CL_CITIES;
}

/** Build the concrete adapter configs for a client from its hiring.cafe-modeled search. */
export function materializeSources(client: ClientConfig): SourceConfig[] {
  const s = client.search ?? { keywords: [] };
  const kws = (s.keywords ?? []).filter(Boolean);
  const orgDomains = (s.orgDomains ?? []).map((x) => (x ?? "").trim()).filter(Boolean);
  const local = s.sourceMode === "corporate_local";
  const d = DEPTH_PAGES[s.searchDepth ?? "deep"] ?? DEPTH_PAGES.deep!;
  const label = locationLabel(s);
  const out: SourceConfig[] = [];

  // Account Monitoring (watchlist): strictly domain-scoped — ONE hcorg source carrying the whole
  // domain list (fetched in parallel by the adapter). Keywords are a LOCAL filter (applied by the
  // matcher), never a market-wide hiring.cafe query, so a watchlist never crawls the whole market.
  if (client.kind === "watchlist") {
    if (!orgDomains.length) return [];
    // Chunk the domain list into several hcorg sources (not one giant source). A large watchlist —
    // hundreds or thousands of domains — must fetch with VISIBLE progress and INCREMENTAL persistence:
    // each chunk is a source, so runClientSources writes matches + advances the progress bar after every
    // chunk instead of going dark (0/1, nothing saved) until all domains finish. The adapter fetches a
    // chunk's domains in parallel through the adaptive gate; runClientSources bounds how many chunks run
    // at once. Tunable via HCORG_CHUNK.
    const CHUNK = Math.max(1, Number(process.env.HCORG_CHUNK) || 25);
    const chunks: SourceConfig[] = [];
    for (let i = 0; i < orgDomains.length; i += CHUNK) {
      chunks.push({ type: "hcorg", interval: DUMMY_INTERVAL, domains: orgDomains.slice(i, i + CHUNK), maxPages: d.hc } as SourceConfig);
    }
    return chunks;
  }

  // hiring.cafe keyword search — one query per keyword (each carries the full server-side searchState).
  // An empty-keyword search browses by filters alone; but skip that broad scan when the search is
  // purely org-domain monitoring (no keywords) so we don't crawl all of hiring.cafe.
  const queryKws = kws.length ? kws : (orgDomains.length ? [] : [""]);
  for (const kw of queryKws) {
    out.push({ type: "hiringcafe", interval: DUMMY_INTERVAL, maxPages: d.hc,
      searchState: buildSearchState(s, kw ? { searchQuery: kw } : {}) } as SourceConfig);
  }

  // Org-domain monitoring — one deterministic /org/<domain> scan per domain (results filtered locally
  // by the matcher: keyword ANY + date + geo). Runs alongside any keyword searches above.
  for (const domain of orgDomains) {
    out.push({ type: "hcorg", interval: DUMMY_INTERVAL, domain, maxPages: d.hc } as SourceConfig);
  }

  // Opt-in free remote boards (RemoteOK + WeWorkRemotely) — search-only, unfiltered feeds refined
  // locally by the matcher's keyword filter. One source pulls the whole feed; the matcher keeps only
  // roles matching this search's keywords.
  // (watchlists already returned above, so this is a keyword search)
  const extraBoards = (s.extraBoards ?? []).filter(Boolean);
  if (extraBoards.length) {
    out.push({ type: "remoteboards", interval: DUMMY_INTERVAL, boards: extraBoards } as SourceConfig);
  }

  // Local tier — Craigslist + SimplyHired (keyword + location only; the matcher refines).
  if (local) {
    const clCities = deriveCities(label);
    if (clCities.length) {
      out.push({ type: "craigslist", interval: DUMMY_INTERVAL, cities: clCities,
        category: "jjj", queries: kws.length ? kws : ["jobs"], maxPages: d.cl } as SourceConfig);
    }
    for (const kw of queryKws) {
      out.push({ type: "simplyhired", interval: DUMMY_INTERVAL, query: kw, location: label ?? "",
        datePostedDays: s.datePostedDays || undefined, maxPages: d.sh } as SourceConfig);
    }
  }
  return out;
}

/** Filters the matcher applies. hiring.cafe results are already filtered server-side, so only the
 *  local-only filters (exclude words/companies) apply to them; the keyword/date refinement is used
 *  for Craigslist/SimplyHired results (see src/matcher.ts, which switches on the job source). */
/*  Cached by client identity (same pattern as watchedDomainSet in matcher.ts). The matcher calls this
 *  once per (job × client), and every call allocated four fresh arrays and ran three filters — pure
 *  garbage on a backfill of tens of thousands of jobs. A config reload builds new client objects, so
 *  entries can never go stale. */
const filtersCache = new WeakMap<object, ReturnType<typeof buildFilters>>();
function buildFilters(client: ClientConfig) {
  const s = client.search ?? { keywords: [] };
  return {
    include_keywords: (s.keywords ?? []).filter(Boolean),
    exclude_keywords: s.exclude ?? [],
    excludeCompanies: s.excludeCompanies ?? [],
    technologies: (s.technologies ?? []).filter(Boolean),
    datePostedDays: s.datePostedDays || 0,
  };
}
export function getFilters(client: ClientConfig): {
  include_keywords: string[]; exclude_keywords: string[]; excludeCompanies: string[]; technologies: string[]; datePostedDays: number;
} {
  let f = filtersCache.get(client);
  if (!f) { f = buildFilters(client); filtersCache.set(client, f); }
  return f;
}
