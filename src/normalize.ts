import { createHash } from "node:crypto";
import { countryFromLocation } from "./geo.ts";
import type { RawJob } from "./types.ts";

export function jobId(source: string, externalId: string): string {
  return createHash("sha1").update(`${source}:${externalId}`).digest("hex");
}

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS",
  kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA",
  michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT",
  nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX",
  utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV",
  wisconsin: "WI", wyoming: "WY",
};
const ABBRS = new Set(Object.values(US_STATES));

/** Best-effort 2-letter US state from a free-text location — US ONLY.
 *  A location we are confident is outside the US returns null instead of a state, because the raw
 *  2-letter scan below cannot tell "Wilmington, DE" (Delaware) from "Berlin, DE" (Germany), and used
 *  to file Berlin under Delaware and Mumbai under Indiana. countryFromLocation only answers when it
 *  is sure, so every location that used to yield a state still yields the same one. */
export function deriveState(location: string | null): string | null {
  if (!location) return null;
  const cc = countryFromLocation(location);
  if (cc && cc !== "US") return null;
  const m = location.match(/\b([A-Z]{2})\b/);
  if (m && ABBRS.has(m[1]!)) return m[1]!;
  const low = location.toLowerCase();
  for (const [name, abbr] of Object.entries(US_STATES)) {
    if (low.includes(name)) return abbr;
  }
  return null;
}

/** Country for a location: what geo is sure of, else "US" when a US state survived deriveState
 *  (a state only survives when the location is not confidently foreign), else null = unknown. */
export function deriveCountry(location: string | null): string | null {
  return countryFromLocation(location) ?? (deriveState(location) ? "US" : null);
}

export function looksRemote(...fields: (string | null | undefined)[]): boolean {
  return fields.some((f) => f && /\bremote\b|work from home|wfh|anywhere/i.test(f));
}

// Job-board / ATS / aggregator hosts whose URL is NOT the company's own site. For these we
// can't read a company domain from the URL (only a name). Everything else: the URL host IS
// the employer's domain (true for Greenhouse "absolute_url" → stripe.com, RefereeAI, etc.).
const PLATFORM_HOSTS = new Set([
  // our own sources / aggregators
  "hiring.cafe", "simplyhired.com", "themuse.com", "craigslist.org", "weworkremotely.com",
  "remoteok.com", "remoteok.io", "jobicy.com", "arbeitnow.com", "remotive.com", "himalayas.app",
  "ycombinator.com", "indeed.com", "ziprecruiter.com", "glassdoor.com", "linkedin.com", "refereeai.us",
  "monster.com", "dice.com", "builtin.com", "wellfound.com", "angel.co", "google.com",
  // ATS / recruiting platforms (URL host is the ATS, not the employer)
  "greenhouse.io", "lever.co", "ashbyhq.com", "workable.com", "recruitee.com", "personio.com",
  "myworkdayjobs.com", "workday.com", "icims.com", "smartrecruiters.com", "jobvite.com",
  "bamboohr.com", "breezy.hr", "applytojob.com", "jazzhr.com", "taleo.net", "brassring.com",
  "successfactors.com", "oraclecloud.com", "paylocity.com", "paycomonline.net", "ultipro.com",
  "dayforcehcm.com", "adp.com", "eightfold.ai", "teamtailor.com", "rippling.com", "gusto.com",
  "paycor.com", "jobscore.com", "avature.net", "phenompeople.com", "hiringthing.com",
  "clearcompany.com", "trakstar.com", "pinpointhq.com", "ripplingats.com", "rec.co",
  "gem.com", "ashby.hq", "myworkdaysite.com", "wd1.myworkdayjobs.com", "oraclecloud.com",
  "censuswide.com", "applicantpro.com", "paycomonline.com", "isolvedhire.com", "hrmdirect.com",
  "zohorecruit.com", "zohorecruit.in", "zohorecruit.ca", "zohorecruit.eu", "zohorecruit.com.au", "zoho.com",
  "freshteam.com", "csod.com", "ukgpro.com", "ukg.com", "recruiterbox.com", "hireology.com", "jobylon.com",
  "keka.com", "kekahire.com", "darwinbox.com", "darwinbox.in", "zwayam.com", "peoplehum.com", "sapsf.com",
  "factorialhr.com", "jobdiva.com", "bullhorn.com", "crelate.com", "manatal.com", "workforcenow.com",
  "applytojobs.com", "snaphunt.com", "turbohire.co", "skillate.com", "ceipal.com", "jobvite.com",
  "jibeapply.com", "jobs.jibe.com", "myworkday.com", "successfactors.com", "brassring.com", "kenexa.com",
]);
/** Registrable domain (naive last-two-labels) of a hostname. */
function registrable(host: string): string {
  const parts = host.split(".");
  return parts.length <= 2 ? host : parts.slice(-2).join(".");
}
/** The employer's domain from a job URL, or null for aggregator/ATS-hosted URLs. */
export function extractDomain(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
    const reg = registrable(host);
    if (PLATFORM_HOSTS.has(reg) || PLATFORM_HOSTS.has(host)) return null;
    return reg;
  } catch { return null; }
}

// Common non-org leading subdomains. Stripped so an uploaded careers/host URL still resolves to the
// company's registrable domain — which is how hiring.cafe keys its /org/<domain> pages.
const STRIP_SUBDOMAINS = new Set([
  "www", "jobs", "job", "careers", "career", "apply", "applications", "work", "working",
  "join", "boards", "board", "go", "get", "hire", "hiring", "talent", "recruiting", "recruit", "people", "app",
]);
/** Reduce any URL/host input to hiring.cafe's org key: the registrable host, lowercased, with the
 *  scheme, path/query, port, and common non-org leading subdomains (www, jobs, careers, …) stripped.
 *  Never reduces below 2 labels, so country-code TLDs survive (`careers.acme.co.uk` → `acme.co.uk`,
 *  but `go.com` stays `go.com`). hiring.cafe keys orgs by the full registrable domain incl. TLD. */
export function normalizeOrgDomain(input: string | null | undefined): string {
  let s = (input ?? "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^https?:\/\//, "").replace(/^\/+/, "");      // strip scheme + leading slashes
  s = s.split(/[/?#]/)[0]!.replace(/:\d+$/, "").trim();       // host only — drop path/query/fragment/port
  const parts = s.split(".").filter(Boolean);
  while (parts.length > 2 && STRIP_SUBDOMAINS.has(parts[0]!)) parts.shift();
  return parts.join(".");
}

/** Build a normalized RawJob, filling id/state/remote consistently. */
export function makeJob(input: {
  source: string; externalId: string; title: string;
  company?: string | null; location?: string | null;
  url: string; postedAt?: string | null; remote?: boolean;
  domain?: string | null; dedupKey?: string | null; expiresAt?: string | null; status?: "open" | "closed"; raw?: unknown;
}): RawJob {
  const location = input.location ?? null;
  // Canonical identity of the posting: the source's own collapse key (same role across ATS boards) if
  // given, else the apply URL (same posting via different sources/scans), else the source-scoped id.
  const dedupKey = ((input.dedupKey && input.dedupKey.trim())
    || (input.url && input.url.trim())
    || `${input.source}:${input.externalId}`).toLowerCase();
  return {
    id: jobId(input.source, input.externalId),
    source: input.source,
    externalId: input.externalId,
    title: (input.title ?? "").trim(),
    company: input.company?.trim() || null,
    location,
    state: deriveState(location),
    country: deriveCountry(location),
    remote: input.remote ?? looksRemote(location, input.title),
    url: input.url,
    postedAt: input.postedAt ?? null,
    domain: input.domain !== undefined ? input.domain : extractDomain(input.url),
    dedupKey,
    expiresAt: input.expiresAt ?? null,
    status: input.status,
    raw: input.raw ?? null,
  };
}
