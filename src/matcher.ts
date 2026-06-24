import type { ClientConfig, Match, RawJob } from "./types.ts";
import { getFilters } from "./materialize.ts";

// Seniority terms scanned in the job TITLE (where level lives) — used to honor the
// experience-level filter uniformly across every source, even ones with no native level param.
const SENIOR_TERMS = ["senior ", "sr.", "sr ", "lead ", "principal", "staff ", "director",
  "vp ", "vice president", "head of", "chief", "architect", " iii", " iv"];
const JUNIOR_TERMS = ["intern", "internship", "junior", "jr.", "jr ", "entry level",
  "entry-level", "trainee", "apprentice"];

function hay(job: RawJob, matchIn?: string): string {
  return matchIn === "title"
    ? job.title.toLowerCase()
    : `${job.title} ${job.company ?? ""} ${job.location ?? ""}`.toLowerCase();
}

/**
 * Standardized matcher — the SAME filters apply to every source's jobs:
 * exclude words/companies, include keywords (any/all), where-to-match, seniority,
 * remote/onsite, and date-posted freshness.
 */
export function evaluate(job: RawJob, client: ClientConfig): Match | null {
  const f = getFilters(client);
  const text = hay(job, f.matchIn);
  const title = job.title.toLowerCase();

  // exclude words win
  const excluded = (f.exclude_keywords ?? []).find((k) => k && text.includes(k.toLowerCase()));
  if (excluded) return null;

  // exclude companies (staffing agencies, etc.)
  if (job.company) {
    const co = job.company.toLowerCase();
    if ((f.excludeCompanies ?? []).find((c) => c && co.includes(c.toLowerCase()))) return null;
  }

  // include keywords — ANY (default) or require ALL
  const kws = (f.include_keywords ?? []).filter(Boolean);
  let includeHit: string | null = null;
  if (kws.length) {
    if (f.keywordMode === "all") {
      if (!kws.every((k) => text.includes(k.toLowerCase()))) return null;
      includeHit = kws.join(" + ");
    } else {
      includeHit = kws.find((k) => text.includes(k.toLowerCase())) ?? null;
      if (!includeHit) return null;
    }
  }

  // seniority — scanned in the title
  if (f.seniority === "entry" && SENIOR_TERMS.some((t) => title.includes(t))) return null;
  if (f.seniority === "senior" && JUNIOR_TERMS.some((t) => title.includes(t))) return null;
  if (f.seniority === "mid" && [...SENIOR_TERMS, ...JUNIOR_TERMS].some((t) => title.includes(t))) return null;

  // remote mode
  if (f.remoteMode === "remote" && !job.remote) return null;
  if (f.remoteMode === "onsite" && job.remote) return null;

  // date-posted freshness — applies wherever we have a posted date (we keep undated jobs)
  if (f.datePostedDays && job.postedAt) {
    const ageMs = Date.now() - new Date(job.postedAt).getTime();
    if (ageMs > f.datePostedDays * 86400e3) return null;
  }

  const reason = [
    includeHit ? `kw:"${includeHit}"` : "all-postings",
    job.remote ? "remote" : job.state ? `geo:${job.state}` : null,
    `src:${job.source.split(":")[0]}`,
  ].filter(Boolean).join(" · ");

  return { jobId: job.id, client: client.name, matchReason: reason };
}
