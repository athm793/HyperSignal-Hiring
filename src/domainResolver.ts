// Best-guess company → domain resolver. HyperSignal only stores a domain on a job when it can be
// trusted (own homepage or own-site apply link); companies that post only through a third-party ATS
// end up with no domain. This fills that gap on demand: generate candidate domains from the company
// NAME, fetch each candidate's homepage, and accept ONLY when the page identifies itself as that
// company (title / og:site_name matches the name). Verification is the whole point — an unverified
// guess would silently attach a wrong domain and mis-target every signal check, so we never accept a
// candidate that doesn't prove itself. Fetches go through safeFetch (SSRF-guarded).
import { safeFetch } from "./safeFetch.ts";
import { companyNameMatches } from "./signals/company.ts";
import { normalizeOrgDomain } from "./normalize.ts";
import { dbCompaniesMissingDomain, dbSetCompanyDomain, dbGetCompanyDomain, dbMarkResolveFailed } from "./db.ts";

const UA = "Mozilla/5.0 (compatible; HyperSignal/1.0)";
const TLDS = ["com", "io", "co", "ai", "net", "org"]; // most common first — we stop at the first verified hit

/** Candidate bare domains for a company name, best-guess first. e.g. "Everhope Oncology" →
 *  everhopeoncology.com, everhope.com, everhopeoncology.io … Capped so one call can't fan out forever. */
export function domainCandidates(company: string): string[] {
  const clean = company.toLowerCase().replace(/[®™,.]/g, " ")
    .replace(/\b(inc|llc|l\.l\.c|ltd|corp|corporation|co|company|the|group|holdings|technologies|technology|labs|software|solutions|systems|global|worldwide)\b/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ").trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const stems = new Set<string>();
  stems.add(words.join(""));            // fullname → "everhopeoncology"
  if (words.length > 1) stems.add(words[0]!); // first word → "everhope"
  if (words.length > 2) stems.add(words.slice(0, 2).join("")); // first two → "everhopeoncology" dup-safe
  const out: string[] = [];
  for (const stem of stems) {
    if (stem.length < 2 || stem.length > 40) continue;
    for (const tld of TLDS) out.push(`${stem}.${tld}`);
  }
  return out.slice(0, 12);
}

/** Extract the site's self-declared name from its HTML <title> / og:site_name. */
function siteNames(html: string): string[] {
  const out: string[] = [];
  const title = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(html)?.[1];
  const og = /<meta[^>]+(?:property|name)=["']og:site_name["'][^>]+content=["']([^"']{1,120})["']/i.exec(html)?.[1]
    || /<meta[^>]+content=["']([^"']{1,120})["'][^>]+(?:property|name)=["']og:site_name["']/i.exec(html)?.[1];
  if (title) out.push(title.replace(/\s+/g, " ").trim());
  if (og) out.push(og.replace(/\s+/g, " ").trim());
  return out;
}

/** Resolve a batch of specific company names (bounded concurrency). Skips manual overrides; records a
 *  negative-cache entry for failures so they aren't retried for a week. Shared by the API route. */
export async function resolveCompanyBatch(names: string[]): Promise<{ resolved: Array<{ company: string; domain: string }>; failed: string[] }> {
  const resolved: Array<{ company: string; domain: string }> = [];
  const failed: string[] = [];
  let idx = 0;
  const worker = async () => {
    while (idx < names.length) {
      const company = names[idx++]!;
      if (dbGetCompanyDomain(company)?.source === "manual") continue; // never override a user-set domain
      try {
        const domain = await resolveCompanyDomain(company);
        if (domain) { dbSetCompanyDomain(company, domain, "auto"); resolved.push({ company, domain }); }
        else { dbMarkResolveFailed(company); failed.push(company); }
      } catch { dbMarkResolveFailed(company); failed.push(company); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, names.length) }, worker));
  return { resolved, failed };
}

/** Work through the WHOLE missing-domain backlog one bounded batch at a time. Returns what happened
 *  plus how many remain, so callers (UI loop / post-fetch hook) can continue or report honestly. */
export async function resolveMissingDomains(max: number): Promise<{ resolved: Array<{ company: string; domain: string }>; failed: string[]; remaining: number }> {
  const { items } = dbCompaniesMissingDomain(Math.max(1, Math.min(max, 60)));
  if (!items.length) return { resolved: [], failed: [], remaining: 0 };
  const { resolved, failed } = await resolveCompanyBatch(items);
  return { resolved, failed, remaining: dbCompaniesMissingDomain(1).total };
}

// Post-fetch auto-resolve: at most one run at a time (fetches can overlap), bounded batch per fetch.
let autoResolveBusy = false;
export async function autoResolveAfterFetch(batch = 15): Promise<void> {
  if (autoResolveBusy) return;
  autoResolveBusy = true;
  try {
    const r = await resolveMissingDomains(batch);
    if (r.resolved.length || r.failed.length) {
      console.log(`[resolver] post-fetch: +${r.resolved.length} domain(s), ${r.failed.length} not found, ${r.remaining} still missing`);
    }
  } catch (e) { console.warn(`[resolver] post-fetch failed: ${(e as Error).message}`); }
  finally { autoResolveBusy = false; }
}

/** Resolve one company name → a VERIFIED bare domain, or null if none of the candidates prove out.
 *  Tries candidates in order, stopping at the first whose homepage identifies as the company. */
export async function resolveCompanyDomain(company: string): Promise<string | null> {
  const name = (company ?? "").trim();
  if (name.length < 2) return null;
  for (const cand of domainCandidates(name)) {
    const domain = normalizeOrgDomain(cand);
    if (!domain) continue;
    try {
      const res = await safeFetch(`https://${domain}`, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: AbortSignal.timeout(6000) });
      if (!res.ok) continue;
      const html = (await res.text()).slice(0, 40000);
      // Accept only on a whole-word/phrase name match either direction (handles "Stripe" vs "Stripe | Payments…").
      if (siteNames(html).some((n) => n && (companyNameMatches(name, n) || companyNameMatches(n, name)))) return domain;
    } catch { /* candidate unreachable / blocked / timeout → try the next */ }
  }
  return null;
}
