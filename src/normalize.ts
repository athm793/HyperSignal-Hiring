import { createHash } from "node:crypto";
import { countryFromLocation, usStateFromLocation } from "./geo.ts";
import type { RawJob } from "./types.ts";

export function jobId(source: string, externalId: string): string {
  return createHash("sha1").update(`${source}:${externalId}`).digest("hex");
}


/** Best-effort 2-letter US state from a free-text location — US ONLY.
 *  A location we are confident is outside the US returns null instead of a state, because the raw
 *  2-letter scan below cannot tell "Wilmington, DE" (Delaware) from "Berlin, DE" (Germany), and used
 *  to file Berlin under Delaware and Mumbai under Indiana. countryFromLocation only answers when it
 *  is sure, so every location that used to yield a state still yields the same one. */
export function deriveState(location: string | null): string | null {
  if (!location) return null;
  // countryFromLocation already returns null for a multi-region string that carries an independent
  // US state, so a surviving non-US answer here means the location really is foreign.
  const cc = countryFromLocation(location);
  if (cc && cc !== "US") return null;
  return usStateFromLocation(location);
}

/** Country for a location: what geo is sure of, else "US" when a US state survived deriveState
 *  (a state only survives when the location is not confidently foreign), else null = unknown. */
/** `state` lets a caller supply a US state the source already gave structurally, which the free-text
 *  location may not repeat. The country backfill applied that rule ("a US state implies US") but the
 *  live insert path did not, so 375 rows ended up with a state and a NULL country — dropped by a
 *  Country=US filter while the State facet still showed them in NY/CA/TX. Same rule on both paths. */
export function deriveCountry(location: string | null, state?: string | null): string | null {
  return countryFromLocation(location) ?? ((state || deriveState(location)) ? "US" : null);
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
/** Mojibake signature: a lead byte from the UTF-8 range immediately followed by a continuation byte,
 *  both sitting in the page as separate Latin-1 characters. */
const MOJIBAKE = /[Â-ô][-¿]/;

/**
 * Repair text that arrived as UTF-8 bytes reinterpreted as Latin-1 — "Universia Perú" delivered as
 * "Universia PerÃº", "شُعلة" as "Ø´ÙØ¹ÙØ©".
 *
 * This is NOT our decode bug: Response.text() is always UTF-8 per spec. RemoteOK's public API serves
 * the double-encoded bytes itself (verified live: 5 of 100 current items), and 19% of everything we
 * had ingested from it was garbled in company/title/location. Any feed can do this, so the repair
 * lives here, at the one point every source funnels through, rather than in one adapter.
 *
 * Deliberately conservative — mis-"fixing" good text is worse than leaving bad text alone:
 *   • the string must match the mojibake byte-pair signature;
 *   • the Latin-1 round-trip must produce no U+FFFD, i.e. the bytes really were valid UTF-8;
 *   • re-encoding the result must reproduce the input exactly, so the transform is provably lossless.
 * Genuine Latin-1 text like "Café" fails the first two tests and is returned untouched.
 */
export function fixMojibake(s: string | null | undefined): string | null {
  if (!s) return s ?? null;
  if (!MOJIBAKE.test(s)) return s;
  const decoded = Buffer.from(s, "latin1").toString("utf8");
  if (decoded.includes("�")) return s;
  if (Buffer.from(decoded, "utf8").toString("latin1") !== s) return s;
  return decoded;
}

export function makeJob(input: {
  source: string; externalId: string; title: string;
  company?: string | null; location?: string | null;
  url: string; postedAt?: string | null; remote?: boolean;
  domain?: string | null; dedupKey?: string | null; expiresAt?: string | null; status?: "open" | "closed"; raw?: unknown;
}): RawJob {
  const location = fixMojibake(input.location ?? null);
  // Canonical identity of the posting: the source's own collapse key (same role across ATS boards) if
  // given, else the apply URL (same posting via different sources/scans), else the source-scoped id.
  const dedupKey = ((input.dedupKey && input.dedupKey.trim())
    || (input.url && input.url.trim())
    || `${input.source}:${input.externalId}`).toLowerCase();
  return {
    id: jobId(input.source, input.externalId),
    source: input.source,
    externalId: input.externalId,
    title: fixMojibake((input.title ?? "").trim()) ?? "",
    company: fixMojibake(input.company?.trim() || null),
    location,
    state: deriveState(location),
    country: deriveCountry(location), // no structured state on this input — deriveCountry derives it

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
