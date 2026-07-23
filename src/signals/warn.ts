// WARN layoff notices — US states publish advance layoff filings as public records. There is no
// free federal aggregate, so this ships with a per-state source framework, starting with the states
// whose listings are cleanly parseable HTML tables (NY today; add states by appending a source).
// The listing is fetched ONCE per process-half-day and shared across every domain in a run.
// A name-match against a watched company → warn-layoff (velocity-style: the listing IS recent
// events, so no baseline suppression — dedup_key alone prevents refires). The matched listing
// name is always in the signal so a fuzzy-name false positive is visible, never silent.
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const UA = "Mozilla/5.0 (compatible; HyperSignal/1.0)";
const CACHE_MS = 12 * 3600e3;

export interface WarnRow { company: string; region: string; datePosted: string; state: string }
interface WarnSource { state: string; url: string; parse(html: string): WarnRow[] }

const SOURCES: WarnSource[] = [
  {
    state: "NY",
    url: "https://dol.ny.gov/warn-notices",
    // Clean 4-column table: Company Name | Region | Date Posted | Notice Dated
    parse(html) {
      const rows: WarnRow[] = [];
      for (const tr of html.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
        const cells = [...tr[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
        if (cells.length >= 3 && cells[0]) rows.push({ company: cells[0]!, region: cells[1] ?? "", datePosted: cells[2] ?? "", state: "NY" });
      }
      return rows;
    },
  },
];

let cache: { at: number; rows: WarnRow[] } | null = null;
let inflight: Promise<WarnRow[]> | null = null;
async function warnRows(): Promise<WarnRow[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  if (inflight) return inflight;
  inflight = (async () => {
    const all: WarnRow[] = [];
    for (const src of SOURCES) {
      try {
        const res = await fetch(src.url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
        if (res.ok) all.push(...src.parse(await res.text()));
      } catch { /* one state down — keep the rest */ }
    }
    if (all.length) cache = { at: Date.now(), rows: all }; // an all-fail never caches emptiness
    inflight = null;
    return all;
  })();
  return inflight;
}

const squash = (s: string) => s.toLowerCase().replace(/\b(inc|llc|llp|ltd|corp|co|dba|d\/b\/a)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export const warnProducer: SignalProducer = {
  key: "warn",
  label: "WARN layoff notices",
  description: "State-published advance layoff filings matched by company name (NY today; more states pluggable).",
  needsCompany: true,
  async check(_domain, ctx): Promise<ProducerResult> {
    const company = (ctx.company ?? "").trim();
    if (!company) return { facts: { WARN: "no company name resolved" }, signals: [] };
    const rows = await warnRows();
    if (!rows.length) return { facts: { WARN: "state lists unavailable — will retry next scan" }, signals: [] };
    const cq = squash(company);
    if (cq.length < 3) return { facts: { WARN: "name too short to match safely" }, signals: [] };
    const hits = rows.filter((r) => { const rn = squash(r.company); return rn.includes(cq) || cq.includes(rn); });
    const facts: Record<string, string> = {
      [`WARN (${SOURCES.map((s) => s.state).join("/")})`]: hits.length
        ? hits.slice(0, 2).map((h) => `${h.company} — ${h.datePosted} (${h.state})`).join(" · ")
        : "no notices on the current lists",
    };
    const signals: SignalDraft[] = hits.slice(0, 3).map((h) => ({
      dedupKey: `warn-layoff:${_domain}:${h.state}:${squash(h.company)}:${h.datePosted}`, type: "warn-layoff",
      title: `WARN layoff notice: ${h.company} (${h.state}, posted ${h.datePosted})`,
      company, detail: { listedAs: h.company, region: h.region, state: h.state, datePosted: h.datePosted },
    }));
    return { facts, signals };
  },
};
