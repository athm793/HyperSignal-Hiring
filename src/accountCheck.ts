// Account check: "are these companies hiring for this role?" Input is a CSV of COMPANY NAMES.
// For each name we query hiring.cafe (its structured ssrHits give a clean company_name on every
// job), keep jobs whose company matches the target (variant-tolerant, deterministic on our side),
// then apply the user's role/location/etc. filters via the same matcher the dashboard uses.
//
// NOTE: a domain-first / ATS-board resolver is intentionally PARKED below (disabled) until we
// re-enable domain inputs — see resolveViaAtsDomain_DISABLED.
import { hiringCafeAdapter } from "./sources/hiringcafe.ts";
import { evaluate } from "./matcher.ts";
import { remoteToWorkplace } from "./materialize.ts";
import type { ClientConfig, RawJob, SearchSpec } from "./types.ts";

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

/** Build a throwaway ClientConfig so we can reuse evaluate() for role/location/seniority/date filters. */
function searchClient(search: SearchSpec): ClientConfig {
  return { name: "_accountcheck", active: true, sources: [], search };
}

/**
 * Run the check. For each company: query hiring.cafe (company name as searchQuery, plus the user's
 * workplace/commitment/location facets), keep this-company jobs that pass the filters.
 */
export async function runAccountCheck(
  companies: string[], search: SearchSpec, maxPagesPerCompany = 2,
  onProgress?: (p: { index: number; total: number; company: string; matched: number }) => void,
): Promise<CompanyResult[]> {
  const client = searchClient(search);
  const wp = remoteToWorkplace(search.remote);
  const ct = search.jobTypes?.length ? search.jobTypes : undefined;
  const out: CompanyResult[] = [];

  const locations = search.location ? [search.location] : undefined;
  const hc = (over: Record<string, unknown>): Promise<RawJob[]> =>
    hiringCafeAdapter({ type: "hiringcafe", interval: "", query: "", workplaceTypes: wp, commitmentTypes: ct, locations, maxPages: maxPagesPerCompany, ...over } as never)
      .catch(() => [] as RawJob[]);

  for (let i = 0; i < companies.length; i++) {
    const company = companies[i]!.trim();
    if (!company) { onProgress?.({ index: i, total: companies.length, company, matched: 0 }); continue; }

    // Pass 1: hiring.cafe's exact Company facet (deterministic, canonical entity).
    let jobs = (await hc({ searchState: { companyNames: [company] } })).filter((j) => companyMatches(company, j.company));
    // Pass 2 (fallback only if the exact name missed): full-text search, then keep real company matches —
    // catches CSV names that differ from hiring.cafe's canonical (e.g. "Yum Brands" vs "Yum! Brands").
    if (!jobs.length) jobs = (await hc({ query: company })).filter((j) => companyMatches(company, j.company));

    const hits: AccountHit[] = [];
    const names = new Set<string>();
    for (const j of jobs) {
      if (!companyMatches(company, j.company)) continue; // deterministic company-entity match
      const m = evaluate(j, client); // role keywords / location / remote / seniority / date / exclude
      if (!m) continue;
      if (j.company) names.add(j.company);
      const raw = (j.raw ?? {}) as Record<string, unknown>;
      hits.push({
        input_company: company, matched_company: j.company, title: j.title,
        location: j.location, state: j.state, remote: j.remote, posted_at: j.postedAt,
        status: j.status ?? "open", url: j.url, source: j.source,
        ats: (raw.ats as string) ?? null, industry: raw.industry ?? null, seniority: raw.seniority ?? null,
        reason: m.matchReason,
      });
    }
    out.push({ input: company, matched: hits.length, companyNames: [...names], hits });
    onProgress?.({ index: i, total: companies.length, company, matched: hits.length });
  }
  return out;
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
