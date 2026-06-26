import type { ClientConfig, HcPlace, Match, RawJob } from "./types.ts";
import { getFilters } from "./materialize.ts";
import { normalizeOrgDomain } from "./normalize.ts";

const hay = (job: RawJob) => `${job.title} ${job.company ?? ""} ${job.location ?? ""}`.toLowerCase();

/** Best-effort local geo gate for /org/ results, which are NOT filtered server-side. A job passes if
 *  its location/state matches any selected place's country / state / city tokens. Remote jobs always
 *  pass (location-agnostic). With no locations selected, everything passes. */
function geoAllowed(job: RawJob, locations: HcPlace[] | undefined): boolean {
  if (!locations?.length) return true;
  if (job.remote) return true;
  const loc = (job.location ?? "").toLowerCase();
  const st = (job.state ?? "").toUpperCase();
  for (const p of locations) {
    const comps = p.address_components ?? [];
    for (const c of comps) {
      const long = (c.long_name ?? "").toLowerCase();
      const short = (c.short_name ?? "");
      if (c.types?.includes("country")) {
        if (short.toUpperCase() === "US") { if (st || /united states|usa|u\.s\./.test(loc)) return true; }
        else if (long && loc.includes(long)) return true;
        else if (short && new RegExp(`\\b${short}\\b`, "i").test(job.location ?? "")) return true;
      } else if (c.types?.includes("administrative_area_level_1")) { // state/region
        if (st && short.toUpperCase() === st) return true;
        if (long && loc.includes(long)) return true;
      } else if (long && loc.includes(long)) { // locality / county
        return true;
      }
    }
  }
  return false;
}

/**
 * Source-aware matcher.
 *  - hiring.cafe SEARCH results ("hiringcafe") are already filtered server-side by the exact
 *    searchState, so we only apply the local-only filters (exclude words / exclude companies).
 *  - /org/ results ("hcorg") and Craigslist / SimplyHired are NOT filtered server-side, so we apply a
 *    best-effort keyword (ANY) + date-posted refinement; "hcorg" additionally gets a local geo gate.
 */
export function evaluate(job: RawJob, client: ClientConfig, opts: { orgScoped?: boolean } = {}): Match | null {
  const f = getFilters(client);
  const text = hay(job);

  // exclude words / companies (all sources)
  if ((f.exclude_keywords ?? []).some((k) => k && text.includes(k.toLowerCase()))) return null;
  if (job.company) {
    const co = job.company.toLowerCase();
    if ((f.excludeCompanies ?? []).some((c) => c && co.includes(c.toLowerCase()))) return null;
  }

  const isHiringCafe = job.source === "hiringcafe"; // exact: org pages ("hcorg") are NOT pre-filtered
  const isOrg = job.source === "hcorg";
  const isWatchlist = client.kind === "watchlist";

  // A watchlist only ever matches jobs at the domains it explicitly watches — never a job another
  // client's source happened to ingest. (Multi-tenant matching evaluates every job against every
  // client, so without this a no-keyword watchlist would scoop up unrelated postings.)
  if (isWatchlist) {
    const watched = (client.search?.orgDomains ?? []).map(normalizeOrgDomain).filter(Boolean);
    if (!watched.includes(normalizeOrgDomain(job.domain))) return null;
  }

  // An "hcorg" row is a domain-scoped /org/<domain> fetch — it belongs to whoever asked for that
  // domain (a watchlist's targets, or a search's own orgDomains). In the multi-tenant pool every job
  // is evaluated against every client, so without this guard a keyword search (or another search)
  // would silently match org rows it never fetched — e.g. companies you only ran through Account
  // Check or watch elsewhere would leak into unrelated keyword results. A client only matches an org
  // row whose domain is in its OWN orgDomains. (opts.orgScoped=false for the account-check path,
  // whose ephemeral client is already fed only the single domain it fetched.) A SEARCH can opt back
  // into the old "surface everywhere" behavior via search.includeOrgJobs — then it ALSO matches org
  // rows fetched by other monitors/account-checks (still keyword/date/geo-filtered locally). Never for
  // watchlists, which are strictly domain-scoped by design.
  const includeOrgJobs = client.search?.includeOrgJobs === true && !isWatchlist;
  if (isOrg && opts.orgScoped !== false && !includeOrgJobs) {
    const watched = (client.search?.orgDomains ?? []).map(normalizeOrgDomain).filter(Boolean);
    if (!watched.includes(normalizeOrgDomain(job.domain))) return null;
  }

  // A watchlist is ALWAYS domain-scoped with local keyword filtering — even if it's evaluating a
  // hiringcafe-sourced row (which can happen after dedup collapses a posting onto one row), it must
  // apply its own role filter, never trust another source's server-side filtering.
  const localRefine = !isHiringCafe || isWatchlist;

  if (localRefine) {
    // not server-side filtered for THIS client: refine by keyword (ANY) + freshness
    const kws = (f.include_keywords ?? []).filter(Boolean);
    if (kws.length && !kws.some((k) => text.includes(k.toLowerCase()))) return null;
    if (f.datePostedDays && job.postedAt) {
      if (Date.now() - new Date(job.postedAt).getTime() > f.datePostedDays * 86400e3) return null;
    }
    if ((isOrg || isWatchlist) && !geoAllowed(job, client.search?.locations)) return null; // local country/state gate
  }

  const reason = [
    isHiringCafe ? "corporate" : isOrg ? "corporate · org" : "local",
    job.remote ? "remote" : job.state ? `geo:${job.state}` : null,
  ].filter(Boolean).join(" · ");
  return { jobId: job.id, client: client.name, matchReason: reason };
}
