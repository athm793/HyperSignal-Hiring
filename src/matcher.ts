import type { ClientConfig, Match, RawJob } from "./types.ts";
import { getFilters } from "./materialize.ts";

const hay = (job: RawJob) => `${job.title} ${job.company ?? ""} ${job.location ?? ""}`.toLowerCase();

/**
 * Source-aware matcher.
 *  - hiring.cafe results are already filtered server-side by the exact searchState, so we only
 *    apply the local-only filters (exclude words / exclude companies) and accept the rest.
 *  - Craigslist / SimplyHired support only keyword+location natively, so for them we additionally
 *    apply a best-effort keyword (ANY) + date-posted refinement.
 */
export function evaluate(job: RawJob, client: ClientConfig): Match | null {
  const f = getFilters(client);
  const text = hay(job);

  // exclude words / companies (both sources)
  if ((f.exclude_keywords ?? []).some((k) => k && text.includes(k.toLowerCase()))) return null;
  if (job.company) {
    const co = job.company.toLowerCase();
    if ((f.excludeCompanies ?? []).some((c) => c && co.includes(c.toLowerCase()))) return null;
  }

  const isHiringCafe = job.source.startsWith("hiringcafe");

  if (!isHiringCafe) {
    // local sources: refine by keyword (ANY) + freshness, since they didn't filter server-side
    const kws = (f.include_keywords ?? []).filter(Boolean);
    if (kws.length && !kws.some((k) => text.includes(k.toLowerCase()))) return null;
    if (f.datePostedDays && job.postedAt) {
      if (Date.now() - new Date(job.postedAt).getTime() > f.datePostedDays * 86400e3) return null;
    }
  }

  const reason = [
    isHiringCafe ? "corporate" : "local",
    job.remote ? "remote" : job.state ? `geo:${job.state}` : null,
  ].filter(Boolean).join(" · ");
  return { jobId: job.id, client: client.name, matchReason: reason };
}
