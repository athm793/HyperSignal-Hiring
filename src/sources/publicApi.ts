// Public, keyless JSON job APIs. All endpoints live-probed June 2026.
import { getJson } from "./fetchUtil.ts";
import { makeJob } from "../normalize.ts";
import type { RawJob, SourceConfig } from "../types.ts";

function s(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// ---- ATS boards (per company; company = board client name) ----

async function greenhouse(client: string): Promise<RawJob[]> {
  const d = await getJson<{ jobs?: any[] }>(`https://boards-api.greenhouse.io/v1/boards/${client}/jobs?content=false`);
  return (d.jobs ?? []).map((j) => makeJob({
    source: `ats:greenhouse:${client}`, externalId: String(j.id),
    title: j.title, company: client, location: s(j.location?.name),
    url: j.absolute_url, postedAt: s(j.updated_at), expiresAt: s(j.application_deadline), raw: j,
  }));
}

async function lever(client: string): Promise<RawJob[]> {
  const d = await getJson<any[]>(`https://api.lever.co/v0/postings/${client}?mode=json`);
  return (d ?? []).map((j) => makeJob({
    source: `ats:lever:${client}`, externalId: String(j.id),
    title: j.text, company: client, location: s(j.categories?.location),
    url: j.hostedUrl, postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : null,
    remote: /remote/i.test(j.categories?.location ?? "") || /remote/i.test(j.categories?.commitment ?? ""),
    raw: j,
  }));
}

async function ashby(client: string): Promise<RawJob[]> {
  const d = await getJson<{ jobs?: any[] }>(`https://api.ashbyhq.com/posting-api/job-board/${client}`);
  return (d.jobs ?? []).map((j) => makeJob({
    source: `ats:ashby:${client}`, externalId: String(j.id),
    title: j.title, company: client, location: s(j.location),
    url: j.jobUrl, postedAt: s(j.publishedAt), remote: !!j.isRemote, raw: j,
  }));
}

const ATS: Record<string, (client: string) => Promise<RawJob[]>> = { greenhouse, lever, ashby };

async function atsAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  const boards = (cfg.boards as { provider: string; client: string }[]) ?? [];
  const out: RawJob[] = [];
  for (const b of boards) {
    const fn = ATS[b.provider];
    if (!fn) { console.warn(`[ats] unknown provider ${b.provider}`); continue; }
    try { out.push(...await fn(b.client)); }
    catch (e) { console.warn(`[ats:${b.provider}:${b.client}] ${(e as Error).message}`); }
  }
  return out;
}

// ---- Aggregators ----

async function muse(cfg: SourceConfig): Promise<RawJob[]> {
  const locations = (cfg.location as string[]) ?? [];
  const categories = (cfg.category as string[]) ?? [];
  const levels = (cfg.level as string[]) ?? [];
  const companies = (cfg.company as string[]) ?? [];
  const maxPages = Number(cfg.maxPages ?? 30); // safety cap; loop stops earlier when exhausted
  const out: RawJob[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= maxPages; page++) {
    const params = new URLSearchParams({ page: String(page) });
    for (const l of locations) params.append("location", l);
    for (const c of categories) params.append("category", c);
    for (const lv of levels) params.append("level", lv);
    for (const co of companies) params.append("company", co);
    const d = await getJson<{ results?: any[]; page_count?: number }>(`https://www.themuse.com/api/public/jobs?${params}`).catch(() => ({ results: [], page_count: 0 }));
    const results = d.results ?? [];
    if (!results.length) break;
    for (const j of results) {
      if (seen.has(String(j.id))) continue;
      seen.add(String(j.id));
      out.push(makeJob({
        source: "muse", externalId: String(j.id),
        title: j.name, company: s(j.company?.name),
        location: s(j.locations?.map((x: any) => x.name).join(", ")),
        url: j.refs?.landing_page, postedAt: s(j.publication_date),
        remote: (j.locations ?? []).some((x: any) => /remote|flexible/i.test(x.name ?? "")), raw: j,
      }));
    }
    if (d.page_count && page >= d.page_count) break;
  }
  return out;
}

async function remotive(cfg: SourceConfig): Promise<RawJob[]> {
  // This endpoint exposes a capped recent set (~30) regardless of limit — no pagination available.
  const limit = (cfg.limit as number) ?? 200;
  const qs = new URLSearchParams({ limit: String(limit) });
  if (cfg.category) qs.set("category", String(cfg.category)); // e.g. customer-support, data, design
  if (cfg.query) qs.set("search", String(cfg.query));
  const d = await getJson<{ jobs?: any[] }>(`https://remotive.com/api/remote-jobs?${qs}`);
  return (d.jobs ?? []).map((j) => makeJob({
    source: "remotive", externalId: String(j.id),
    title: j.title, company: s(j.company_name), location: s(j.candidate_required_location),
    url: j.url, postedAt: s(j.publication_date), remote: true, raw: j,
  }));
}

async function arbeitnow(cfg: SourceConfig): Promise<RawJob[]> {
  const maxPages = Number(cfg?.maxPages ?? 20);
  const out: RawJob[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= maxPages; page++) {
    const d = await getJson<{ data?: any[] }>(`https://www.arbeitnow.com/api/job-board-api?page=${page}`).catch(() => ({ data: [] }));
    const data = d.data ?? [];
    if (!data.length) break;
    for (const j of data) {
      if (seen.has(String(j.slug))) continue;
      seen.add(String(j.slug));
      out.push(makeJob({
        source: "arbeitnow", externalId: String(j.slug),
        title: j.title, company: s(j.company_name), location: s(j.location),
        url: j.url, postedAt: j.created_at ? new Date(j.created_at * 1000).toISOString() : null,
        remote: !!j.remote, raw: j,
      }));
    }
  }
  return out;
}

async function himalayas(cfg: SourceConfig): Promise<RawJob[]> {
  const limit = (cfg.limit as number) ?? 50;
  const pages = Math.max(1, (cfg.pages as number) ?? (cfg.maxPages as number) ?? 20); // offset works; exhaust by default
  const extra: string[] = [];
  if (cfg.query) extra.push(`search=${encodeURIComponent(String(cfg.query))}`);
  if (cfg.category) extra.push(`category=${encodeURIComponent(String(cfg.category))}`);
  const tail = extra.length ? "&" + extra.join("&") : "";

  const out: RawJob[] = [];
  const seen = new Set<string>();
  for (let p = 0; p < pages; p++) {
    const d = await getJson<{ jobs?: any[]; data?: any[] }>(`https://himalayas.app/jobs/api?limit=${limit}&offset=${p * limit}${tail}`);
    const jobs = d.jobs ?? d.data ?? [];
    if (!jobs.length) break; // no more pages
    for (const j of jobs) {
      const id = String(j.guid ?? j.id ?? j.applicationLink);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(makeJob({
        source: "himalayas", externalId: id,
        title: j.title, company: s(j.companyName ?? j.company),
        location: s(Array.isArray(j.locationRestrictions) ? j.locationRestrictions.join(", ") : j.locationRestrictions),
        url: j.applicationLink ?? j.guid, postedAt: j.pubDate ? new Date(j.pubDate * 1000 || j.pubDate).toISOString() : null,
        expiresAt: j.expiryDate ? new Date(j.expiryDate * 1000 || j.expiryDate).toISOString() : null,
        remote: true, raw: j,
      }));
    }
  }
  return out;
}

async function hnalgolia(cfg: SourceConfig): Promise<RawJob[]> {
  const query = (cfg.query as string) ?? "hiring";
  const hitsPerPage = (cfg.limit as number) ?? 50;
  const maxPages = Number(cfg.maxPages ?? 10); // Algolia hard-caps at 20 pages
  const out: RawJob[] = [];
  for (let page = 0; page < maxPages; page++) {
    const d = await getJson<{ hits?: any[]; nbPages?: number }>(
      `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=comment&hitsPerPage=${hitsPerPage}&page=${page}`,
    ).catch(() => ({ hits: [], nbPages: 0 }));
    const hits = d.hits ?? [];
    if (!hits.length) break;
    for (const h of hits) {
      const text = String(h.comment_text ?? "").replace(/<[^>]+>/g, " ").replace(/&#x2F;/g, "/").replace(/&amp;/g, "&").trim();
      const firstLine = text.split(/\n|\.\s/)[0]?.slice(0, 140) ?? "(HN comment)";
      out.push(makeJob({
        source: "hnalgolia", externalId: String(h.objectID),
        title: firstLine, company: null, location: null,
        url: `https://news.ycombinator.com/item?id=${h.objectID}`,
        postedAt: s(h.created_at), raw: h,
      }));
    }
    if (d.nbPages && page + 1 >= d.nbPages) break;
  }
  return out;
}

export const publicApiAdapters: Record<string, (cfg: SourceConfig) => Promise<RawJob[]>> = {
  ats: atsAdapter,
  muse,
  remotive,
  arbeitnow,
  himalayas,
  hnalgolia,
};
