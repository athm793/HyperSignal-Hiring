// RSS/Atom feeds (RemoteOK, WeWorkRemotely, Remotive, Jobicy, WP Job Manager).
import Parser from "rss-parser";
import { BROWSER_UA } from "./fetchUtil.ts";
import { makeJob } from "../normalize.ts";
import type { RawJob, SourceConfig } from "../types.ts";

const parser = new Parser({
  timeout: 15000,
  headers: { "User-Agent": BROWSER_UA, Accept: "application/rss+xml, application/xml, text/xml, */*" },
});

async function parseFeed(url: string, sourceLabel: string): Promise<RawJob[]> {
  const feed = await parser.parseURL(url);
  return (feed.items ?? []).map((it) => {
    const company =
      (it as any).creator ??
      (it as any)["dc:creator"] ??
      (typeof it.title === "string" && it.title.includes(":") ? it.title.split(":")[0] : null);
    return makeJob({
      source: sourceLabel,
      externalId: it.guid ?? it.link ?? it.title ?? Math.random().toString(36),
      title: it.title ?? "(untitled)",
      company: company ?? null,
      location: (it as any).location ?? null,
      url: it.link ?? url,
      postedAt: it.isoDate ?? (it.pubDate ? new Date(it.pubDate).toISOString() : null),
      raw: it,
    });
  });
}

function hostLabel(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "").split(".")[0] ?? "feed"; }
  catch { return "feed"; }
}

/** type: rss — { urls: string[] } */
export async function rssAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  const urls = (cfg.urls as string[]) ?? [];
  const out: RawJob[] = [];
  for (const url of urls) {
    try { out.push(...await parseFeed(url, `rss:${hostLabel(url)}`)); }
    catch (e) { console.warn(`[rss] ${url}: ${(e as Error).message}`); }
  }
  return out;
}

/** type: wp_job_manager — { sites: string[] } → each site/?feed=job_feed */
export async function wpJobManagerAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  const sites = (cfg.sites as string[]) ?? [];
  const out: RawJob[] = [];
  for (const site of sites) {
    const url = site.replace(/\/$/, "") + "/?feed=job_feed";
    try { out.push(...await parseFeed(url, `wpjm:${hostLabel(site)}`)); }
    catch (e) { console.warn(`[wpjm] ${url}: ${(e as Error).message}`); }
  }
  return out;
}
